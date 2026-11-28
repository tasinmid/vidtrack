import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import express from 'express';
import { config } from './config.js';
import { db } from './db.js';
import { makeToken, readToken } from './tokens.js';
import { bus } from './bus.js';
import { telegramStatus, connectLink, disconnect, setPrefs, sendTest } from './telegram.js';
import {
  getVideo, listVideos, addVideo, updateVideo, deleteVideo, newVideoId, videoDir, hlsDir, VIDEO_EXT, reprocessVideo,
  topPlaylist, variantPlaylist, keyFor, segmentPath,
} from './videos.js';

export const adminRouter = express.Router();
adminRouter.use(express.json({ limit: '16kb' }));

const ADMIN_TTL = 7 * 24 * 3600;
const failed = new Map(); // ip -> { n, until } simple brute-force brake

adminRouter.post('/login', (req, res) => {
  const ip = req.ip;
  const f = failed.get(ip);
  if (f && f.until > Date.now()) return res.status(429).json({ error: 'Too many attempts. Wait a minute.' });
  const given = Buffer.from(String(req.body?.password || ''));
  const real = Buffer.from(config.adminPassword);
  const ok = given.length === real.length && crypto.timingSafeEqual(given, real);
  if (!ok) {
    const n = (f?.n || 0) + 1;
    failed.set(ip, { n, until: n >= 5 ? Date.now() + 60_000 : 0 });
    return res.status(401).json({ error: 'Wrong password' });
  }
  failed.delete(ip);
  res.cookie('vt_admin', makeToken({ admin: 1 }, ADMIN_TTL), {
    httpOnly: true, sameSite: 'strict', secure: req.secure, path: '/', maxAge: ADMIN_TTL * 1000,
  });
  res.json({ ok: true });
});

adminRouter.post('/logout', (req, res) => {
  res.clearCookie('vt_admin', { path: '/' });
  res.json({ ok: true });
});

adminRouter.use((req, res, next) => {
  if (config.demo || readToken(req.cookies.vt_admin)?.admin) return next();
  res.status(401).json({ error: 'Not logged in' });
});

adminRouter.get('/me', (req, res) => res.json({ ok: true, demo: config.demo }));

// ---------------------------------------------------------------- video library

const publicShape = (v) => ({
  id: v.id, slug: v.slug, title: v.title, description: v.description, status: v.status, progress: v.progress, error: v.error,
  published: !!v.published, duration: v.duration, thumbInterval: v.thumb_interval, thumbCount: v.thumb_count,
  sourceName: v.source_name, sourceSize: v.source_size, createdAt: v.created_at,
  renditions: v.renditions ? JSON.parse(v.renditions) : [], stage: v.stage, notify: !!v.notify,
});

adminRouter.get('/videos', (req, res) => {
  const stats = new Map(db.prepare(`SELECT video_id, COUNT(*) AS opens, COUNT(DISTINCT visitor_id) AS visitors,
      COUNT(DISTINCT CASE WHEN watch_time >= 3 THEN visitor_id END) AS viewers, SUM(watch_time) AS watchTime,
      SUM(replays) AS replays, SUM(screenshots) + SUM(download_flags) AS flags, MAX(started_at) AS lastOpen,
      SUM(CASE WHEN last_seen_at > ? THEN 1 ELSE 0 END) AS live
    FROM sessions GROUP BY video_id`).all(Date.now() - 35_000).map((r) => [r.video_id, r]));
  res.json({ videos: listVideos().map((v) => ({ ...publicShape(v), stats: stats.get(v.id) || null })) });
});

// Upload: the browser sends the raw file as the request body (no multipart), with the name in a header.
adminRouter.post('/videos', (req, res) => {
  const name = decodeURIComponent(req.get('x-filename') || 'video.mp4').replace(/[\\/]/g, '_').slice(0, 200);
  const ext = (path.extname(name) || '.mp4').toLowerCase();
  if (!VIDEO_EXT.test(ext)) return res.status(400).json({ error: 'Please upload a video file (mp4, mov, mkv, webm…).' });
  const declared = Number(req.get('content-length') || 0);
  if (declared > config.maxUploadBytes) return res.status(413).json({ error: `File is too big (limit ${Math.round(config.maxUploadBytes / 1048576)} MB).` });
  const id = newVideoId();
  fs.mkdirSync(videoDir(id), { recursive: true });
  const file = path.join(videoDir(id), `source${ext}`);
  const out = fs.createWriteStream(file);
  let size = 0, failed = false;
  const fail = (code, msg) => {
    if (failed) return;
    failed = true;
    out.destroy();
    fs.rmSync(videoDir(id), { recursive: true, force: true });
    if (!res.headersSent) res.status(code).json({ error: msg });
  };
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > config.maxUploadBytes) { fail(413, 'File is too big.'); req.destroy(); }
  });
  req.on('aborted', () => fail(400, 'Upload was interrupted.'));
  out.on('error', () => fail(500, 'Could not save the file.'));
  out.on('finish', () => {
    if (failed) return;
    if (!size) return fail(400, 'The file was empty.');
    const title = decodeURIComponent(req.get('x-title') || '') || name.replace(/\.[^.]+$/, '');
    res.json({ video: publicShape(addVideo(id, { title, sourceName: name, sourceSize: size })) });
  });
  req.pipe(out);
});

// ---------------------------------------------------------------- live (server-sent events)

const LIVE_MS = 35_000;
function ranges(seconds) {
  const out = [];
  for (const s of seconds) {
    const last = out[out.length - 1];
    if (last && s === last[1]) last[1] = s + 1; else out.push([s, s + 1]);
  }
  return out;
}
export function liveSnapshot(videoId) {
  const now = Date.now();
  const where = videoId ? 'AND s.video_id = ?' : '';
  const args = videoId ? [videoId] : [];
  const rows = db.prepare(`SELECT s.*, v.code, v.label, vd.title AS video_title, vd.duration AS video_duration
    FROM sessions s JOIN visitors v ON v.id = s.visitor_id JOIN videos vd ON vd.id = s.video_id
    WHERE s.last_seen_at > ? ${where} ORDER BY s.started_at DESC LIMIT 200`).all(now - 15 * 60_000, ...args);
  const secs = db.prepare('SELECT second FROM watch WHERE session_id = ? ORDER BY second');
  const shape = (r) => ({
    sid: r.id, visitorId: r.visitor_id, code: r.code, label: r.label, videoId: r.video_id, videoTitle: r.video_title,
    duration: r.video_duration, position: r.position, state: r.state || (r.playing ? 'playing' : 'paused'), playing: !!r.playing,
    quality: r.quality, rate: r.rate || 1, startedAt: r.started_at, lastSeen: r.last_seen_at, openIndex: r.open_index,
    watchTime: r.watch_time, maxPosition: r.max_position, replays: r.replays, seeks: r.seeks, completions: r.completions,
    screenshots: r.screenshots, downloadFlags: r.download_flags, focusLosses: r.focus_losses,
    country: r.country, city: r.city, browser: r.browser, os: r.os, device: r.device_type, ip: r.ip,
  });
  const live = rows.filter((r) => r.last_seen_at > now - LIVE_MS).map((r) => {
    const watched = secs.all(r.id).map((x) => x.second);
    return { ...shape(r), watched: ranges(watched), coverage: Math.min(1, watched.length / Math.max(1, Math.ceil(r.video_duration))) };
  });
  const left = rows.filter((r) => r.last_seen_at <= now - LIVE_MS).slice(0, 12).map(shape);
  return { at: now, live, left };
}

function sse(req, res, videoId) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders?.();
  let timer = null;
  const send = () => {
    timer = null;
    try { res.write(`data: ${JSON.stringify(liveSnapshot(videoId))}\n\n`); } catch {}
  };
  // Batch bursts of activity into at most ~2 updates a second.
  const onActivity = (e) => { if ((!videoId || e.videoId === videoId) && !timer) timer = setTimeout(send, 400); };
  const tick = setInterval(send, 5000); // also drops viewers who went quiet
  bus.on('activity', onActivity);
  send();
  req.on('close', () => { clearInterval(tick); clearTimeout(timer); bus.off('activity', onActivity); });
}
adminRouter.get('/live/stream', (req, res) => sse(req, res, null));

// ---------------------------------------------------------------- Telegram

adminRouter.get('/telegram', (req, res) => res.json(telegramStatus()));
adminRouter.post('/telegram/connect', (req, res) => {
  try { res.json(connectLink()); } catch (e) { res.status(400).json({ error: e.message }); }
});
adminRouter.delete('/telegram/chats/:id', (req, res) => { disconnect(req.params.id); res.json(telegramStatus()); });
adminRouter.patch('/telegram/prefs', (req, res) => { setPrefs(req.body || {}); res.json(telegramStatus()); });
adminRouter.post('/telegram/test', async (req, res) => {
  try { await sendTest(); res.json({ ok: true }); } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------------------------------------------------------------- chunked uploads (parallel + resumable)
//
// The browser sends the file in pieces over several connections at once. Pieces already received
// are remembered, so a dropped connection or closed tab can continue instead of starting over.

const CHUNK = 8 * 1024 * 1024;
const uploadsDir = path.join(config.storage, 'uploads');
const upDir = (id) => path.join(uploadsDir, id);
const upMeta = (id) => {
  if (!/^[a-f0-9]{24}$/.test(id)) return null;
  try { return JSON.parse(fs.readFileSync(path.join(upDir(id), 'meta.json'), 'utf8')); } catch { return null; }
};
const received = (id) => fs.readdirSync(upDir(id)).filter((f) => /^\d+\.part$/.test(f)).map((f) => Number(f.split('.')[0])).sort((a, b) => a - b);

adminRouter.post('/uploads', (req, res) => {
  const name = String(req.body?.name || 'video.mp4').replace(/[\\/]/g, '_').slice(0, 200);
  const size = Number(req.body?.size);
  const ext = (path.extname(name) || '.mp4').toLowerCase();
  if (!VIDEO_EXT.test(ext)) return res.status(400).json({ error: 'Please upload a video file (mp4, mov, mkv, webm…).' });
  if (!Number.isFinite(size) || size <= 0) return res.status(400).json({ error: 'The file is empty.' });
  if (size > config.maxUploadBytes) return res.status(413).json({ error: `File is too big (limit ${Math.round(config.maxUploadBytes / 1048576)} MB).` });
  const id = crypto.randomBytes(12).toString('hex');
  fs.mkdirSync(upDir(id), { recursive: true });
  fs.writeFileSync(path.join(upDir(id), 'meta.json'), JSON.stringify({ name, size, ext, chunk: CHUNK, created: Date.now() }));
  res.json({ uploadId: id, chunkSize: CHUNK, received: [] });
});

adminRouter.get('/uploads/:uid', (req, res) => {
  const m = upMeta(req.params.uid);
  if (!m) return res.status(404).json({ error: 'Upload not found' });
  res.json({ uploadId: req.params.uid, chunkSize: m.chunk, received: received(req.params.uid) });
});

adminRouter.put('/uploads/:uid/:index', (req, res) => {
  const m = upMeta(req.params.uid);
  const index = Number(req.params.index);
  const count = m ? Math.ceil(m.size / m.chunk) : 0;
  if (!m || !Number.isInteger(index) || index < 0 || index >= count) return res.status(404).json({ error: 'Upload not found' });
  const expected = index === count - 1 ? m.size - index * m.chunk : m.chunk;
  const tmp = path.join(upDir(req.params.uid), `${index}.tmp-${crypto.randomBytes(3).toString('hex')}`);
  const out = fs.createWriteStream(tmp);
  let got = 0, bad = false;
  req.on('data', (d) => { got += d.length; if (got > expected) { bad = true; req.destroy(); } });
  req.on('aborted', () => { bad = true; out.destroy(); fs.rmSync(tmp, { force: true }); });
  out.on('finish', () => {
    if (bad || got !== expected) { fs.rmSync(tmp, { force: true }); return res.headersSent || res.status(400).json({ error: 'Piece was incomplete, retrying' }); }
    fs.renameSync(tmp, path.join(upDir(req.params.uid), `${index}.part`));
    res.json({ ok: true });
  });
  req.pipe(out);
});

adminRouter.post('/uploads/:uid/complete', async (req, res) => {
  const uid = req.params.uid;
  const m = upMeta(uid);
  if (!m) return res.status(404).json({ error: 'Upload not found' });
  const count = Math.ceil(m.size / m.chunk);
  const have = received(uid);
  if (have.length !== count) return res.status(409).json({ error: `Still missing ${count - have.length} pieces`, received: have });
  const id = newVideoId();
  fs.mkdirSync(videoDir(id), { recursive: true });
  const dest = path.join(videoDir(id), `source${m.ext}`);
  try {
    // Join the pieces in order without blocking the server (big files can be several GB).
    const out = await fs.promises.open(dest, 'w');
    try {
      for (let i = 0; i < count; i++) await out.write(await fs.promises.readFile(path.join(upDir(uid), `${i}.part`)));
    } finally { await out.close(); }
    if (fs.statSync(dest).size !== m.size) throw new Error('size mismatch');
  } catch (e) {
    fs.rmSync(videoDir(id), { recursive: true, force: true });
    return res.status(500).json({ error: `Could not put the file together (${e.message}).` });
  }
  fs.rmSync(upDir(uid), { recursive: true, force: true });
  const title = typeof req.body?.title === 'string' && req.body.title.trim() ? req.body.title.trim() : m.name.replace(/\.[^.]+$/, '');
  res.json({ video: publicShape(addVideo(id, { title, sourceName: m.name, sourceSize: m.size })) });
});

adminRouter.delete('/uploads/:uid', (req, res) => {
  if (upMeta(req.params.uid)) fs.rmSync(upDir(req.params.uid), { recursive: true, force: true });
  res.json({ ok: true });
});

// Unfinished uploads are kept for 2 days so they can be resumed, then removed.
setInterval(() => {
  if (!fs.existsSync(uploadsDir)) return;
  for (const id of fs.readdirSync(uploadsDir)) {
    const m = upMeta(id);
    if (!m || Date.now() - m.created > 2 * 86400e3) fs.rmSync(upDir(id), { recursive: true, force: true });
  }
}, 3600e3).unref();

adminRouter.param('vid', (req, res, next, id) => {
  const v = getVideo(id);
  if (!v) return res.status(404).json({ error: 'Video not found' });
  req.video = v;
  next();
});

adminRouter.get('/videos/:vid', (req, res) => res.json({ video: publicShape(req.video) }));
adminRouter.get('/videos/:vid/live/stream', (req, res) => sse(req, res, req.video.id));
adminRouter.patch('/videos/:vid', (req, res) => res.json({ video: publicShape(updateVideo(req.video.id, req.body || {})) }));
adminRouter.delete('/videos/:vid', (req, res) => { deleteVideo(req.video.id); res.json({ ok: true }); });
adminRouter.post('/videos/:vid/reprocess', (req, res) => { reprocessVideo(req.video.id); res.json({ video: publicShape(getVideo(req.video.id)) }); });

adminRouter.get('/videos/:vid/thumb/:n', (req, res) => {
  const n = Number(req.params.n);
  if (!Number.isInteger(n) || n < 1 || n > req.video.thumb_count) return res.status(404).end();
  res.setHeader('Cache-Control', 'private, max-age=86400');
  res.sendFile(`${String(n).padStart(5, '0')}.jpg`, { root: path.join(hlsDir(req.video.id), 'thumbs') });
});

// Admin preview playback. Uses the admin cookie, never creates a session, never records anything.
const adminUrls = (vid) => {
  const base = `/api/admin/videos/${vid}/play`;
  return { variant: (r) => `${base}/r/${r}/index.m3u8`, key: () => `${base}/key`, seg: (r, n) => (r === null ? `${base}/s/${n}` : `${base}/r/${r}/s/${n}`) };
};
const sendM3u8 = (res, body) => {
  res.setHeader('Cache-Control', 'no-store');
  return body ? res.type('application/vnd.apple.mpegurl').send(body) : res.status(404).end();
};
adminRouter.get('/videos/:vid/play/index.m3u8', (req, res) => {
  if (req.video.status !== 'ready') return res.status(409).end();
  sendM3u8(res, topPlaylist(req.video.id, adminUrls(req.video.id)));
});
adminRouter.get('/videos/:vid/play/r/:r/index.m3u8', (req, res) => sendM3u8(res, variantPlaylist(req.video.id, req.params.r, adminUrls(req.video.id))));
adminRouter.get('/videos/:vid/play/key', (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('application/octet-stream').send(keyFor(req.video.id));
});
const adminSegment = (req, res) => {
  const file = segmentPath(req.video.id, req.params.r ?? null, req.params.name);
  if (!file) return res.status(404).end();
  res.type('video/mp2t');
  fs.createReadStream(file).pipe(res);
};
adminRouter.get('/videos/:vid/play/s/:name', adminSegment);
adminRouter.get('/videos/:vid/play/r/:r/s/:name', adminSegment);

// ---------------------------------------------------------------- helpers

const RANGES = { '24h': 24 * 3600e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3, '90d': 90 * 86400e3 };
function scope(req) {
  const range = RANGES[req.query.range] ? req.query.range : 'all';
  const since = range === 'all' ? 0 : Date.now() - RANGES[range];
  return { range, since, videoId: req.video.id };
}
const metaOf = (v) => ({ videoId: v.id, duration: v.duration, thumbInterval: v.thumb_interval, thumbCount: v.thumb_count });
const all = (sql, ...p) => db.prepare(sql).all(...p);
const get = (sql, ...p) => db.prepare(sql).get(...p);

// Estimate real people: browsers that share a cookie are one visitor; visitors whose sessions share
// the same device fingerprint AND the same IP (e.g. incognito, cleared cookies) are merged as one person.
function peopleClusters(sessions) {
  const parent = new Map();
  const find = (x) => {
    while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); }
    return x;
  };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent.set(ra, rb); };
  const byKey = new Map();
  for (const s of sessions) {
    if (!parent.has(s.visitor_id)) parent.set(s.visitor_id, s.visitor_id);
    if (!s.fingerprint) continue;
    const key = `${s.fingerprint}|${s.ip}`;
    if (byKey.has(key)) union(byKey.get(key), s.visitor_id); else byKey.set(key, s.visitor_id);
  }
  const clusters = new Map();
  for (const v of parent.keys()) {
    const r = find(v);
    if (!clusters.has(r)) clusters.set(r, []);
    clusters.get(r).push(v);
  }
  return clusters;
}

function refDomain(r) {
  if (!r) return 'Direct / none';
  try { return new URL(r).hostname.replace(/^www\./, ''); } catch { return 'Other'; }
}

// ---------------------------------------------------------------- overview

adminRouter.get('/videos/:vid/overview', (req, res) => {
  const { range, since, videoId } = scope(req);
  const meta = metaOf(req.video);
  const where = 'video_id = ? AND started_at >= ?';
  const sessions = all(`SELECT * FROM sessions WHERE ${where}`, videoId, since);

  const sum = (k) => sessions.reduce((a, s) => a + (s[k] || 0), 0);
  const visitors = new Set(sessions.map((s) => s.visitor_id));
  const watchedVisitors = new Set(sessions.filter((s) => s.watch_time >= 3).map((s) => s.visitor_id));
  const people = peopleClusters(sessions);
  const watchedPeople = [...people.values()].filter((vs) => vs.some((v) => watchedVisitors.has(v))).length;
  const played = sessions.filter((s) => s.plays > 0);
  const liveCutoff = Date.now() - 35_000;

  const coverage = all(`SELECT w.session_id, COUNT(*) AS secs FROM watch w JOIN sessions s ON s.id = w.session_id
    WHERE s.${where.replace(/ AND /, ' AND s.')} GROUP BY w.session_id`, videoId, since);
  const dur = Math.max(1, Math.ceil(meta?.duration || 1));
  const avgCoverage = coverage.length ? coverage.reduce((a, c) => a + Math.min(1, c.secs / dur), 0) / coverage.length : 0;

  // Opens over time: hourly for 24h, daily otherwise.
  const hourly = range === '24h';
  const step = hourly ? 3600e3 : 86400e3;
  const first = sessions.length ? Math.min(...sessions.map((s) => s.started_at)) : Date.now();
  const startBucket = (t) => {
    const d = new Date(t);
    if (hourly) d.setMinutes(0, 0, 0); else d.setHours(0, 0, 0, 0);
    return d.getTime();
  };
  const from = startBucket(range === 'all' ? Math.min(first, Date.now() - 6 * 86400e3) : since);
  const buckets = new Map();
  for (let t = from; t <= Date.now(); t += step) buckets.set(startBucket(t), { t: startBucket(t), opens: 0, visitors: new Set() });
  for (const s of sessions) {
    const b = buckets.get(startBucket(s.started_at));
    if (b) { b.opens++; b.visitors.add(s.visitor_id); }
  }
  const series = [...buckets.values()].map((b) => ({ t: b.t, opens: b.opens, visitors: b.visitors.size }));

  const breakdown = (fn) => {
    const m = new Map();
    for (const s of sessions) {
      const k = fn(s) || 'Unknown';
      if (!m.has(k)) m.set(k, new Set());
      m.get(k).add(s.visitor_id);
    }
    return [...m.entries()].map(([name, set]) => ({ name, value: set.size })).sort((a, b) => b.value - a.value).slice(0, 8);
  };

  // When people watch: weekday x hour, by server local time.
  const punch = Array.from({ length: 7 }, () => Array(24).fill(0));
  for (const s of sessions) { const d = new Date(s.started_at); punch[d.getDay()][d.getHours()]++; }

  const codes = new Map(all('SELECT id, code, label FROM visitors').map((v) => [v.id, v]));
  const live = sessions.filter((s) => s.last_seen_at > liveCutoff).map((s) => ({
    sid: s.id, visitorId: s.visitor_id, code: codes.get(s.visitor_id)?.code, label: codes.get(s.visitor_id)?.label,
    position: s.position, playing: !!s.playing, country: s.country, city: s.city, browser: s.browser, os: s.os, device: s.device_type,
  }));
  const recent = [...sessions].sort((a, b) => b.started_at - a.started_at).slice(0, 8).map((s) => ({
    sid: s.id, visitorId: s.visitor_id, code: codes.get(s.visitor_id)?.code, label: codes.get(s.visitor_id)?.label,
    openIndex: s.open_index, at: s.started_at, ip: s.ip, country: s.country, city: s.city, browser: s.browser, os: s.os,
    device: s.device_type, watchTime: s.watch_time,
  }));

  res.json({
    range,
    video: meta,
    kpis: {
      people: watchedPeople,
      peopleOpened: people.size,
      visitors: visitors.size,
      viewers: watchedVisitors.size,
      ips: new Set(sessions.map((s) => s.ip)).size,
      opens: sessions.length,
      plays: sum('plays'),
      replays: sum('replays'),
      watchTime: sum('watch_time'),
      avgWatchPerViewer: watchedVisitors.size ? sum('watch_time') / watchedVisitors.size : 0,
      completionRate: played.length ? played.filter((s) => s.completions > 0).length / played.length : 0,
      avgCoverage,
      screenshots: sum('screenshots'),
      downloadFlags: sum('download_flags'),
      focusLosses: sum('focus_losses'),
      liveNow: live.length,
    },
    series: { step: hourly ? 'hour' : 'day', points: series },
    breakdowns: {
      country: breakdown((s) => s.country),
      city: breakdown((s) => (s.city ? `${s.city}${s.country ? ', ' + s.country : ''}` : null)),
      device: breakdown((s) => s.device_type),
      browser: breakdown((s) => s.browser),
      os: breakdown((s) => s.os),
      referrer: breakdown((s) => refDomain(s.referrer)),
    },
    punch,
    live,
    recent,
  });
});

// ---------------------------------------------------------------- video heatmap

adminRouter.get('/videos/:vid/heatmap', (req, res) => {
  const { since, videoId } = scope(req);
  const meta = metaOf(req.video);
  const dur = Math.max(1, Math.ceil(meta?.duration || 1));
  const rows = all(`SELECT w.second, SUM(w.views) AS views, COUNT(*) AS sessions, COUNT(DISTINCT s.visitor_id) AS visitors,
      SUM(w.views - 1) AS replays
    FROM watch w JOIN sessions s ON s.id = w.session_id
    WHERE s.video_id = ? AND s.started_at >= ? GROUP BY w.second`, videoId, since);
  const starters = get(`SELECT COUNT(DISTINCT s.visitor_id) AS n FROM sessions s WHERE s.video_id = ? AND s.started_at >= ?
    AND EXISTS (SELECT 1 FROM watch w WHERE w.session_id = s.id)`, videoId, since).n;

  const views = Array(dur).fill(0), visitors = Array(dur).fill(0), replays = Array(dur).fill(0);
  for (const r of rows) if (r.second < dur) { views[r.second] = r.views; visitors[r.second] = r.visitors; replays[r.second] = r.replays; }

  // Hot zones: stretches where the count sits in the top half of its range, merged into one entry each.
  const win = Math.max(3, Math.min(30, Math.round(dur / 40)));
  const zones = (arr, n = 5) => {
    const max = Math.max(0, ...arr);
    if (!max) return [];
    const nonzero = arr.filter(Boolean);
    const min = nonzero.length === arr.length ? Math.min(...arr) : 0;
    const threshold = Math.max(1, min + (max - min) * 0.4);
    const out = [];
    let start = -1;
    for (let i = 0; i <= dur; i++) {
      const hot = i < dur && arr[i] >= threshold;
      if (hot && start < 0) start = i;
      if (!hot && start >= 0) {
        const seg = arr.slice(start, i);
        const peakValue = Math.max(...seg);
        const peak = start + seg.indexOf(peakValue);
        out.push({ start, end: i, total: seg.reduce((x, y) => x + y, 0), peak, peakValue, viewers: Math.max(...visitors.slice(start, i)) });
        start = -1;
      }
    }
    return out.sort((x, y) => y.peakValue - x.peakValue || y.total - x.total).slice(0, n);
  };

  res.json({
    duration: meta?.duration || 0,
    thumbInterval: meta?.thumbInterval || 1,
    thumbCount: meta?.thumbCount || 0,
    starters,
    views, visitors, replays,
    windowSeconds: win,
    mostReplayed: zones(replays),
    mostViewed: zones(views, 3),
  });
});

// ---------------------------------------------------------------- viewers

adminRouter.get('/videos/:vid/viewers', (req, res) => {
  const { since, videoId } = scope(req);
  const meta = metaOf(req.video);
  const dur = Math.max(1, Math.ceil(meta?.duration || 1));
  const sessions = all('SELECT * FROM sessions WHERE video_id = ? AND started_at >= ? ORDER BY started_at', videoId, since);
  const visitors = new Map(all('SELECT * FROM visitors').map((v) => [v.id, v]));
  const coverage = new Map(all(`SELECT s.visitor_id AS v, COUNT(DISTINCT w.second) AS secs FROM watch w
    JOIN sessions s ON s.id = w.session_id WHERE s.video_id = ? AND s.started_at >= ? GROUP BY s.visitor_id`, videoId, since)
    .map((r) => [r.v, r.secs]));
  const totalOpens = new Map(all('SELECT visitor_id AS v, COUNT(*) AS n FROM sessions WHERE video_id = ? GROUP BY visitor_id', videoId).map((r) => [r.v, r.n]));

  const clusters = peopleClusters(sessions);
  const personOf = new Map();
  let personNo = 0;
  for (const members of clusters.values()) { personNo++; for (const m of members) personOf.set(m, { no: personNo, members }); }

  const rows = new Map();
  for (const s of sessions) {
    const v = visitors.get(s.visitor_id);
    if (!rows.has(s.visitor_id)) rows.set(s.visitor_id, {
      id: s.visitor_id, code: v?.code, label: v?.label, firstSeen: v?.first_seen, lastSeen: 0, opens: 0,
      totalOpens: totalOpens.get(s.visitor_id) || 0, watchTime: 0, maxPosition: 0, replays: 0, plays: 0, completions: 0,
      screenshots: 0, downloadFlags: 0, focusLosses: 0, ips: new Set(), places: new Set(), devices: new Set(), live: false,
    });
    const r = rows.get(s.visitor_id);
    r.opens++;
    r.lastSeen = Math.max(r.lastSeen, s.last_seen_at);
    r.watchTime += s.watch_time; r.maxPosition = Math.max(r.maxPosition, s.max_position);
    r.replays += s.replays; r.plays += s.plays; r.completions += s.completions;
    r.screenshots += s.screenshots; r.downloadFlags += s.download_flags; r.focusLosses += s.focus_losses;
    if (s.ip) r.ips.add(s.ip);
    if (s.country) r.places.add(s.city ? `${s.city}, ${s.country}` : s.country);
    r.devices.add([s.browser, s.os, s.device_type !== 'desktop' ? s.device_type : null].filter(Boolean).join(' · '));
    if (s.last_seen_at > Date.now() - 35_000) r.live = true;
  }
  const out = [...rows.values()].map((r) => {
    const p = personOf.get(r.id);
    return {
      ...r, ips: [...r.ips], places: [...r.places], devices: [...r.devices],
      coverage: Math.min(1, (coverage.get(r.id) || 0) / dur),
      person: p?.no, sameAs: p ? p.members.filter((m) => m !== r.id).map((m) => visitors.get(m)?.code) : [],
    };
  }).sort((a, b) => b.lastSeen - a.lastSeen);
  res.json({ duration: meta?.duration || 0, viewers: out });
});

adminRouter.get('/videos/:vid/viewers/:id', (req, res) => {
  const v = get('SELECT * FROM visitors WHERE id = ?', req.params.id);
  if (!v) return res.status(404).json({ error: 'Not found' });
  const meta = metaOf(req.video);
  const videoId = meta?.videoId || '';
  const dur = Math.max(1, Math.ceil(meta?.duration || 1));
  const sessions = all('SELECT * FROM sessions WHERE visitor_id = ? AND video_id = ? ORDER BY started_at', v.id, videoId);
  const events = all(`SELECT e.id, e.session_id, e.ts, e.type, e.position, e.data FROM events e JOIN sessions s ON s.id = e.session_id
    WHERE e.visitor_id = ? AND s.video_id = ? ORDER BY e.ts, e.id LIMIT 5000`, v.id, videoId);
  const otherVideos = all(`SELECT vd.id, vd.title, COUNT(*) AS opens, SUM(s.watch_time) AS watchTime FROM sessions s JOIN videos vd ON vd.id = s.video_id
    WHERE s.visitor_id = ? AND s.video_id != ? GROUP BY vd.id ORDER BY MAX(s.started_at) DESC`, v.id, videoId);
  const watchRows = all(`SELECT w.second, SUM(w.views) AS views FROM watch w JOIN sessions s ON s.id = w.session_id
    WHERE s.visitor_id = ? AND s.video_id = ? GROUP BY w.second`, v.id, videoId);
  const views = Array(dur).fill(0);
  for (const r of watchRows) if (r.second < dur) views[r.second] = r.views;
  const sessionCoverage = new Map(all(`SELECT session_id, COUNT(*) AS secs FROM watch WHERE session_id IN
    (SELECT id FROM sessions WHERE visitor_id = ? AND video_id = ?) GROUP BY session_id`, v.id, videoId).map((r) => [r.session_id, r.secs]));

  // Other visitors that look like the same person (same device fingerprint on the same IP).
  const pairs = all(`SELECT DISTINCT fingerprint, ip FROM sessions WHERE visitor_id = ? AND fingerprint IS NOT NULL`, v.id);
  const sameAs = new Map();
  for (const p of pairs) for (const o of all(`SELECT DISTINCT v.id, v.code, v.label FROM sessions s JOIN visitors v ON v.id = s.visitor_id
      WHERE s.fingerprint = ? AND s.ip = ? AND s.visitor_id != ?`, p.fingerprint, p.ip, v.id)) sameAs.set(o.id, o);

  res.json({
    visitor: v,
    duration: meta?.duration || 0,
    videoId,
    sessions: sessions.map((s) => ({ ...s, coverage: Math.min(1, (sessionCoverage.get(s.id) || 0) / dur) })),
    events: events.map((e) => ({ ...e, data: e.data ? JSON.parse(e.data) : null })),
    views,
    sameAs: [...sameAs.values()],
    otherVideos,
  });
});

adminRouter.patch('/videos/:vid/viewers/:id', (req, res) => {
  const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) || null : null;
  db.prepare('UPDATE visitors SET label = ? WHERE id = ?').run(label, req.params.id);
  res.json({ ok: true, label });
});

// ---------------------------------------------------------------- raw activity log

function eventQuery(req) {
  const { since, videoId } = scope(req);
  const cond = ['s.video_id = ?', 'e.ts >= ?'];
  const params = [videoId, since];
  if (req.query.types) {
    const types = String(req.query.types).split(',').filter(Boolean).slice(0, 30);
    cond.push(`e.type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  }
  if (req.query.visitor) { cond.push('e.visitor_id = ?'); params.push(String(req.query.visitor)); }
  if (req.query.before) { cond.push('e.id < ?'); params.push(Number(req.query.before)); }
  return { where: cond.join(' AND '), params };
}

const EVENT_SELECT = `SELECT e.id, e.ts, e.type, e.position, e.data, e.session_id, e.visitor_id, v.code, v.label,
  s.ip, s.country, s.city, s.browser, s.os, s.device_type, s.open_index
  FROM events e JOIN visitors v ON v.id = e.visitor_id JOIN sessions s ON s.id = e.session_id`;

adminRouter.get('/videos/:vid/events', (req, res) => {
  const { where, params } = eventQuery(req);
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100));
  const rows = all(`${EVENT_SELECT} WHERE ${where} ORDER BY e.id DESC LIMIT ?`, ...params, limit);
  const counts = all(`SELECT e.type, COUNT(*) AS n FROM events e JOIN sessions s ON s.id = e.session_id WHERE s.video_id = ? AND e.ts >= ? GROUP BY e.type ORDER BY n DESC`, req.video.id, scope(req).since);
  res.json({ events: rows.map((r) => ({ ...r, data: r.data ? JSON.parse(r.data) : null })), counts, hasMore: rows.length === limit });
});

adminRouter.get('/videos/:vid/events.csv', (req, res) => {
  const { where, params } = eventQuery(req);
  const rows = all(`${EVENT_SELECT} WHERE ${where} ORDER BY e.id`, ...params);
  const esc = (v) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  const cols = ['id', 'time', 'type', 'video_position_s', 'viewer_code', 'viewer_label', 'open_no', 'ip', 'country', 'city', 'browser', 'os', 'device', 'details', 'session_id'];
  const lines = [cols.join(',')];
  for (const r of rows) lines.push([r.id, new Date(r.ts).toISOString(), r.type, r.position?.toFixed?.(1), r.code, r.label, r.open_index, r.ip,
    r.country, r.city, r.browser, r.os, r.device_type, r.data, r.session_id].map(esc).join(','));
  res.setHeader('Content-Disposition', `attachment; filename="${req.video.title.replace(/[^\w\- ]+/g, '').slice(0, 40) || 'video'}-activity-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.type('text/csv').send(lines.join('\n'));
});
