import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import cookieParser from 'cookie-parser';
import geoip from 'geoip-lite';
import UAParser from 'ua-parser-js';
import { config } from './config.js';
import { db, tx } from './db.js';
import { makeToken, readToken, uaHash } from './tokens.js';
import { getVideo, getVideoBySlug, topPlaylist, variantPlaylist, keyFor, segmentPath, resumePending } from './videos.js';
import { bus } from './bus.js';
import { startTelegram } from './telegram.js';
import { adminRouter } from './admin.js';

fs.mkdirSync(config.videosDir, { recursive: true });
resumePending();
if (config.demo) await (await import('./demo.js')).startDemo();
startTelegram();

const app = express();
app.set('trust proxy', config.trustProxy);
app.disable('x-powered-by');
app.use(cookieParser());
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

const TOKEN_TTL = 300; // seconds; the player refreshes it every 2 minutes
const secureCookie = (req) => ({ httpOnly: true, sameSite: 'lax', secure: req.secure, path: '/' });
const clientIp = (req) => (req.ip || '').replace(/^::ffff:/, '');
const now = () => Date.now();

// ---------------------------------------------------------------- viewer API

// A video is watchable through its share link only while the link is on and encoding is done.
const publicVideo = (slug) => {
  const v = getVideoBySlug(slug);
  return v && v.published && v.status === 'ready' ? v : null;
};

app.get('/api/config', (req, res) => {
  const v = publicVideo(req.query.slug);
  if (!v) return res.status(404).json({ error: 'This video is not available. The link may have been turned off or replaced.' });
  res.json({ title: v.title, description: v.description, pauseOnBlur: config.pauseOnBlur, watermark: config.watermark, duration: v.duration });
});

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() {
  for (;;) {
    const code = Array.from(crypto.randomBytes(4), (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
    if (!db.prepare('SELECT 1 FROM visitors WHERE code = ?').get(code)) return code;
  }
}

const str = (v, max = 300) => (typeof v === 'string' ? v.slice(0, max) : null);

app.post('/api/session', express.json({ limit: '16kb' }), (req, res) => {
  const b = req.body || {};
  const video = publicVideo(b.slug);
  if (!video) return res.status(404).json({ error: 'This video is not available.' });
  const t = now();
  const ua = req.get('user-agent') || '';

  // Identify the visitor: server cookie first, then the id the browser kept in localStorage.
  const known = (id) => (id && db.prepare('SELECT id, code FROM visitors WHERE id = ?').get(id)) || null;
  let visitor = known(req.cookies.vt_vid) || known(str(b.lsid, 64));
  if (!visitor) {
    visitor = { id: crypto.randomUUID(), code: newCode() };
    db.prepare('INSERT INTO visitors (id, code, first_seen, last_seen) VALUES (?, ?, ?, ?)').run(visitor.id, visitor.code, t, t);
  }
  res.cookie('vt_vid', visitor.id, { ...secureCookie(req), maxAge: 400 * 24 * 3600 * 1000 });

  const ip = clientIp(req);
  const geo = geoip.lookup(ip);
  const u = new UAParser(ua).getResult();
  const sid = crypto.randomUUID();
  const mode = b.mse ? 'mse' : 'native';
  const openIndex = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE visitor_id = ? AND video_id = ?').get(visitor.id, video.id).n + 1;

  tx(() => {
    db.prepare(`INSERT INTO sessions (id, visitor_id, video_id, open_index, started_at, last_seen_at, ip, country, region, city, ll,
      user_agent, browser, browser_version, os, os_version, device_type, device_vendor, device_model,
      screen, viewport, language, timezone, referrer, fingerprint, playback_mode)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      sid, visitor.id, video.id, openIndex, t, t, ip, geo?.country || null, geo?.region || null, geo?.city || null,
      geo?.ll ? geo.ll.join(',') : null, ua.slice(0, 500), u.browser.name || null, u.browser.version || null,
      u.os.name || null, u.os.version || null, u.device.type || 'desktop', u.device.vendor || null, u.device.model || null,
      str(b.screen, 40), str(b.viewport, 40), str(b.language, 80), str(b.timezone, 80), str(b.referrer, 500), str(b.fp, 64), mode);
    db.prepare('UPDATE visitors SET last_seen = ? WHERE id = ?').run(t, visitor.id);
    db.prepare('INSERT INTO events (session_id, visitor_id, ts, type, position, data) VALUES (?,?,?,?,?,?)')
      .run(sid, visitor.id, t, 'open', 0, JSON.stringify({ openIndex }));
  });

  bus.emit('activity', { videoId: video.id, sessionId: sid, types: ['open'] });
  const ttl = mode === 'native' ? Math.ceil(video.duration) + 3600 : TOKEN_TTL;
  const token = makeToken({ sid, v: video.id, ua: uaHash(ua), m: mode }, ttl);
  res.json({ sid, visitorId: visitor.id, code: visitor.code, openIndex, token, duration: video.duration, ip,
    playlist: `/media/${video.id}/index.m3u8?t=${encodeURIComponent(token)}` });
});

const sessionFor = (sid) => (typeof sid === 'string' ? db.prepare('SELECT id, visitor_id, video_id FROM sessions WHERE id = ?').get(sid) : null);

app.post('/api/token', express.json({ limit: '2kb' }), (req, res) => {
  const s = sessionFor(req.body?.sid);
  if (!s) return res.status(404).json({ error: 'Unknown session' });
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now(), s.id);
  res.json({ token: makeToken({ sid: s.id, v: s.video_id, ua: uaHash(req.get('user-agent')), m: 'mse' }, TOKEN_TTL) });
});

const EVENT_TYPES = new Set([
  'play', 'pause', 'seek', 'ended', 'replay', 'buffering', 'rate', 'volume', 'fullscreen_on', 'fullscreen_off',
  'tab_hidden', 'tab_visible', 'window_blur', 'window_focus', 'possible_screenshot', 'devtools_suspected',
  'context_menu', 'blocked_shortcut', 'error', 'close', 'resume', 'watermark_tamper', 'quality',
]);
const COUNTERS = { play: 'plays', replay: 'replays', seek: 'seeks', ended: 'completions', possible_screenshot: 'screenshots' };

// Tracking beacons (sent with fetch keepalive / sendBeacon as text).
app.post('/api/t', express.text({ type: '*/*', limit: '64kb' }), (req, res) => {
  let b;
  try { b = JSON.parse(req.body || '{}'); } catch { return res.status(400).end(); }
  const s = sessionFor(b.sid);
  if (!s) return res.status(404).end();
  const t = now();
  const maxSecond = Math.ceil(getVideo(s.video_id)?.duration || 36000);

  const evTypes = [];
  tx(() => {
    const ins = db.prepare('INSERT INTO events (session_id, visitor_id, ts, type, position, data) VALUES (?,?,?,?,?,?)');
    const inc = {};
    let focusLosses = 0;
    for (const e of (Array.isArray(b.ev) ? b.ev : []).slice(0, 200)) {
      if (!EVENT_TYPES.has(e?.type)) continue;
      const data = e.data && typeof e.data === 'object' ? JSON.stringify(e.data).slice(0, 2000) : null;
      // Client clock can drift; trust it only for ordering within the batch.
      const ts = Number.isFinite(e.t) && Math.abs(e.t - t) < 5 * 60 * 1000 ? Math.round(e.t) : t;
      ins.run(s.id, s.visitor_id, ts, e.type, Number.isFinite(e.pos) ? e.pos : null, data);
      if (COUNTERS[e.type]) inc[COUNTERS[e.type]] = (inc[COUNTERS[e.type]] || 0) + 1;
      if ((e.type === 'tab_hidden' || e.type === 'window_blur') && e.data?.playing) focusLosses++;
    }
    if (b.w && typeof b.w === 'object') {
      const up = db.prepare('INSERT INTO watch (session_id, second, views) VALUES (?,?,?) ON CONFLICT(session_id, second) DO UPDATE SET views = views + excluded.views');
      for (const [k, v] of Object.entries(b.w).slice(0, 2000)) {
        const sec = Number(k), n = Number(v);
        if (Number.isInteger(sec) && sec >= 0 && sec <= maxSecond && Number.isInteger(n) && n > 0 && n < 50) up.run(s.id, sec, n);
      }
    }
    const wt = Number.isFinite(b.wt) ? Math.min(Math.max(b.wt, 0), 600) : 0;
    const pos = Number.isFinite(b.pos) ? b.pos : null;
    const state = ['playing', 'paused', 'buffering', 'ended', 'hidden'].includes(b.st) ? b.st : (b.playing ? 'playing' : 'paused');
    const quality = Number.isInteger(b.q) && b.q > 0 && b.q < 5000 ? b.q : null;
    const rate = Number.isFinite(b.rate) && b.rate > 0 && b.rate <= 4 ? b.rate : null;
    db.prepare(`UPDATE sessions SET last_seen_at = ?, watch_time = watch_time + ?, max_position = MAX(max_position, ?),
      position = COALESCE(?, position), playing = ?, plays = plays + ?, replays = replays + ?, seeks = seeks + ?,
      completions = completions + ?, screenshots = screenshots + ?, focus_losses = focus_losses + ?,
      state = ?, quality = COALESCE(?, quality), rate = COALESCE(?, rate) WHERE id = ?`).run(
      t, wt, Number.isFinite(b.mp) ? b.mp : 0, pos, b.playing ? 1 : 0, inc.plays || 0, inc.replays || 0, inc.seeks || 0,
      inc.completions || 0, inc.screenshots || 0, focusLosses, state, quality, rate, s.id);
    evTypes.push(...(Array.isArray(b.ev) ? b.ev.map((e) => e?.type).filter((x) => EVENT_TYPES.has(x)) : []));
    db.prepare('UPDATE visitors SET last_seen = ? WHERE id = ?').run(t, s.visitor_id);
  });
  bus.emit('activity', { videoId: s.video_id, sessionId: s.id, types: evTypes });
  res.status(204).end();
});

// ---------------------------------------------------------------- protected media

const flagged = new Map(); // sid -> last flag time, so one scraper doesn't flood the log
function flagSession(sid, reason, detail) {
  const s = sessionFor(sid);
  if (!s) return;
  const key = `${sid}:${reason}`;
  if (now() - (flagged.get(key) || 0) < 60_000) return;
  flagged.set(key, now());
  db.prepare('INSERT INTO events (session_id, visitor_id, ts, type, position, data) VALUES (?,?,?,?,?,?)')
    .run(sid, s.visitor_id, now(), 'download_attempt', null, JSON.stringify({ reason, ...detail }));
  db.prepare('UPDATE sessions SET download_flags = download_flags + 1 WHERE id = ?').run(sid);
  bus.emit('activity', { videoId: s.video_id, sessionId: sid, types: ['download_attempt'], reason });
}

function decodeUnverifiedSid(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[0], 'base64url').toString()).sid; } catch { return null; }
}

// Every media request must carry a fresh token bound to this browser, come from our own page,
// and (for the normal player) carry the session header that only our player code adds.
function guardMedia(req, res, next) {
  const token = req.query.t;
  const p = readToken(token);
  const ua = req.get('user-agent');
  const site = req.get('sec-fetch-site');
  let reason = null;
  const video = p && getVideo(req.params.vid);
  if (!p) reason = 'invalid_or_expired_link';
  else if (!video || p.v !== video.id || !video.published) reason = 'invalid_or_expired_link';
  else if (p.ua !== uaHash(ua)) reason = 'different_app_or_browser';
  else if (site && site !== 'same-origin') reason = 'request_from_outside_page';
  else if (p.m === 'mse' && req.get('x-vt-s') !== p.sid) reason = 'missing_player_header';
  if (reason) {
    const sid = p?.sid || decodeUnverifiedSid(token);
    if (sid) flagSession(sid, reason, { path: req.path, ua: String(ua || '').slice(0, 200), ip: clientIp(req) });
    return res.status(403).send('Forbidden');
  }
  req.play = p;
  req.video = video;
  res.setHeader('Cache-Control', 'no-store, private');
  next();
}

const mediaUrls = (vid, token) => {
  const t = encodeURIComponent(token);
  const base = `/media/${vid}`;
  return {
    variant: (r) => `${base}/r/${r}/index.m3u8?t=${t}`,
    key: () => `${base}/key?t=${t}`,
    seg: (r, name) => (r === null ? `${base}/s/${name}?t=${t}` : `${base}/r/${r}/s/${name}?t=${t}`),
  };
};
const m3u8 = (res, body) => (body ? res.type('application/vnd.apple.mpegurl').send(body) : res.status(404).end());

app.get('/media/:vid/index.m3u8', guardMedia, (req, res) => m3u8(res, topPlaylist(req.video.id, mediaUrls(req.video.id, req.query.t))));
app.get('/media/:vid/r/:r/index.m3u8', guardMedia, (req, res) => m3u8(res, variantPlaylist(req.video.id, req.params.r, mediaUrls(req.video.id, req.query.t))));
app.get('/media/:vid/key', guardMedia, (req, res) => {
  res.type('application/octet-stream').send(keyFor(req.video.id));
});

// Rate limit: a viewer can buffer ahead, but can't pull the whole video at once.
const buckets = new Map();
const BUCKET_CAP = 150; // generous: seeking around and quality switches must never stall playback
function serveSegment(req, res) {
  const file = segmentPath(req.video.id, req.params.r ?? null, req.params.name);
  if (!file) return res.status(404).end();
  // Only flags something pulling chunks far faster than anyone could watch (8x playback speed).
  const refillPerSec = 8 / (req.video.segment_seconds || 4);
  const b = buckets.get(req.play.sid) || { tokens: BUCKET_CAP, last: now() };
  b.tokens = Math.min(BUCKET_CAP, b.tokens + ((now() - b.last) / 1000) * refillPerSec);
  b.last = now();
  buckets.set(req.play.sid, b);
  if (b.tokens < 1) {
    flagSession(req.play.sid, 'downloading_too_fast', { ip: clientIp(req) });
    res.setHeader('Retry-After', '2');
    return res.status(429).end();
  }
  b.tokens -= 1;
  res.type('video/mp2t');
  fs.createReadStream(file).pipe(res);
}
app.get('/media/:vid/s/:name', guardMedia, serveSegment);
app.get('/media/:vid/r/:r/s/:name', guardMedia, serveSegment);
setInterval(() => {
  const cutoff = now() - 30 * 60_000;
  for (const [k, v] of buckets) if (v.last < cutoff) buckets.delete(k);
  for (const [k, v] of flagged) if (v < cutoff) flagged.delete(k);
}, 10 * 60_000).unref();

// ---------------------------------------------------------------- admin + pages

app.use('/api/admin', adminRouter);

const page = (name) => (req, res) => res.sendFile(name, { root: config.distDir });
app.get('/', (req, res) => res.type('text').send('Nothing here.'));
app.get('/w/:slug', page('index.html'));
app.get(['/admin', '/admin/*rest'], page('admin.html'));
app.use('/assets', express.static(path.join(config.distDir, 'assets'), { immutable: true, maxAge: '1y' }));
app.use((req, res) => res.status(404).send('Not found'));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => { console.error(err); res.status(err.status || 500).send(err.status === 404 ? 'Not found' : 'Server error'); });

const server = app.listen(config.port, () => {
  console.log(`Dashboard: http://localhost:${config.port}/admin`);
  if (config.demo) console.log('DEMO MODE: no login, made-up data.');
});
// Big uploads on slow connections can take longer than Node's default 5-minute request limit.
server.requestTimeout = 0;
