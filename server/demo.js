// Demo mode: fills an empty database with made-up but realistic viewers, and keeps two of
// them "watching right now" so every part of the dashboard has something to show.
import crypto from 'node:crypto';
import path from 'node:path';
import { db, tx } from './db.js';
import { bus } from './bus.js';
import { addVideo, newVideoId, videoDir, queueEncode, makeTestClip, updateVideo } from './videos.js';

let seed = 20261128;
const rnd = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
const weighted = (pairs) => {
  const total = pairs.reduce((a, [, w]) => a + w, 0);
  let r = rnd() * total;
  for (const [v, w] of pairs) if ((r -= w) <= 0) return v;
  return pairs[0][0];
};
const between = (a, b) => a + rnd() * (b - a);
const int = (a, b) => Math.floor(between(a, b + 1));

const PLACES = [
  [{ country: 'BD', cities: ['Dhaka', 'Chittagong', 'Sylhet', 'Khulna', 'Rajshahi'], tz: 'Asia/Dhaka', lang: 'bn-BD', ip: '103' }, 55],
  [{ country: 'IN', cities: ['Kolkata', 'Mumbai', 'Bengaluru'], tz: 'Asia/Kolkata', lang: 'en-IN', ip: '49' }, 10],
  [{ country: 'AE', cities: ['Dubai', 'Abu Dhabi'], tz: 'Asia/Dubai', lang: 'en-AE', ip: '94' }, 8],
  [{ country: 'US', cities: ['New York', 'Austin', 'San Jose'], tz: 'America/New_York', lang: 'en-US', ip: '72' }, 8],
  [{ country: 'GB', cities: ['London', 'Manchester'], tz: 'Europe/London', lang: 'en-GB', ip: '86' }, 7],
  [{ country: 'MY', cities: ['Kuala Lumpur'], tz: 'Asia/Kuala_Lumpur', lang: 'en-MY', ip: '175' }, 5],
  [{ country: 'CA', cities: ['Toronto'], tz: 'America/Toronto', lang: 'en-CA', ip: '99' }, 4],
  [{ country: 'AU', cities: ['Sydney'], tz: 'Australia/Sydney', lang: 'en-AU', ip: '101' }, 3],
];
const DEVICES = [
  [{ device: 'mobile', os: 'Android', osv: '14', browser: 'Chrome', bv: '131.0.6778.135', vendor: 'Samsung', model: 'SM-A546E', screen: '412x915@2.625', vp: '412x780',
    ua: 'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.135 Mobile Safari/537.36' }, 30],
  [{ device: 'mobile', os: 'Android', osv: '13', browser: 'Chrome', bv: '130.0.6723.102', vendor: 'Xiaomi', model: 'Redmi Note 12', screen: '393x873@2.75', vp: '393x740',
    ua: 'Mozilla/5.0 (Linux; Android 13; 23021RAAEG) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.6723.102 Mobile Safari/537.36' }, 15],
  [{ device: 'mobile', os: 'iOS', osv: '18.1', browser: 'Mobile Safari', bv: '18.1', vendor: 'Apple', model: 'iPhone', screen: '390x844@3', vp: '390x664',
    ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1' }, 18],
  [{ device: 'desktop', os: 'Windows', osv: '10', browser: 'Chrome', bv: '131.0.0.0', screen: '1920x1080@1', vp: '1903x947',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }, 20],
  [{ device: 'desktop', os: 'Windows', osv: '10', browser: 'Edge', bv: '131.0.0.0', screen: '1366x768@1', vp: '1349x641',
    ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0' }, 6],
  [{ device: 'desktop', os: 'Mac OS', osv: '10.15.7', browser: 'Safari', bv: '18.1', screen: '1512x982@2', vp: '1512x860',
    ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15' }, 7],
  [{ device: 'tablet', os: 'iOS', osv: '17.6', browser: 'Mobile Safari', bv: '17.6', vendor: 'Apple', model: 'iPad', screen: '820x1180@2', vp: '820x1050',
    ua: 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1' }, 4],
];
const REFERRERS = [
  ['https://web.whatsapp.com/', 18], ['', 30], ['https://l.facebook.com/', 16], ['https://www.messenger.com/', 10],
  ['https://l.instagram.com/', 8], ['https://t.co/', 4], ['https://www.linkedin.com/', 4], ['https://mail.google.com/', 5],
];
const LABELS = ["Rafi's laptop", 'Office PC', 'Cousin (Dubai)', 'Unknown iPhone', 'Team lead'];
const SHOT_METHODS = ['Print Screen key', 'Win+Shift then the window lost focus (screenshot tool)', 'Cmd+Shift+4', 'Win+Shift+S'];
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const usedCodes = new Set();
const code = () => {
  for (;;) {
    const c = Array.from({ length: 4 }, () => CODE_ALPHABET[Math.floor(rnd() * CODE_ALPHABET.length)]).join('');
    if (!usedCodes.has(c) && !db.prepare('SELECT 1 FROM visitors WHERE code = ?').get(c)) { usedCodes.add(c); return c; }
  }
};
const ipFor = (prefix) => `${prefix}.${int(10, 250)}.${int(0, 255)}.${int(2, 254)}`;
const hex = (n) => Array.from({ length: n }, () => Math.floor(rnd() * 16).toString(16)).join('');

// Simulates one visit: what they watched, which parts they replayed, and the events along the way.
function simulateVisit(D, start, profile, flags) {
  const ev = [];
  const watch = new Map();
  let t = start + int(1, 4) * 1000;
  const add = (type, pos, data) => ev.push({ ts: t, type, position: pos, data });
  const play = (from, to) => {
    for (let s = Math.floor(from); s < Math.floor(to); s++) watch.set(s, (watch.get(s) || 0) + 1);
    t += (to - from) * 1000;
    return to - from;
  };
  const s = { watch_time: 0, max_position: 0, plays: 0, replays: 0, seeks: 0, completions: 0, screenshots: 0, focus_losses: 0, download_flags: 0 };

  add('open', 0, { openIndex: profile.openIndex });
  if (rnd() < 0.13) { t += int(5, 40) * 1000; add('close', 0, { watchedTo: 0 }); return { ev, watch, s, end: t }; }

  t += int(1, 6) * 1000;
  add('play', 0, { first: true, openIndex: profile.openIndex });
  s.plays = 1;
  // Hooked viewers watch further; the hook is the 0:38-0:52 stretch, a second favourite is 1:10-1:16.
  const keen = profile.keen;
  let stop = keen > 0.7 ? D : keen > 0.4 ? between(D * 0.55, D) : between(D * 0.08, D * 0.6);
  if (profile.openIndex > 1 && rnd() < 0.5) stop = D;
  let pos = 0;

  if (rnd() < 0.18) { // skips the intro
    const from = Math.min(stop, between(3, 8)), to = between(10, 25);
    s.watch_time += play(0, from);
    add('seek', from, { from: Math.round(from), to: Math.round(to) });
    s.seeks++; pos = to;
  }
  const segments = [[Math.round(D * 0.42), Math.round(D * 0.58), 0.55], [Math.round(D * 0.78), Math.round(D * 0.85), 0.3]];
  for (const [a, b, p] of segments) {
    if (stop <= b) break;
    s.watch_time += play(pos, b); pos = b;
    let n = rnd() < p * keen * 1.6 ? int(1, keen > 0.8 ? 4 : 2) : 0;
    while (n-- > 0) {
      const back = a + between(-2, 3);
      add('seek', pos, { from: Math.round(pos), to: Math.round(back) });
      add('replay', back, { from: 'rewind', fromPos: Math.round(pos), toPos: Math.round(back) });
      s.seeks++; s.replays++;
      s.watch_time += play(back, b); pos = b;
    }
    if (rnd() < flags.shotChance) {
      add('possible_screenshot', between(a, b), { method: pick(SHOT_METHODS), playing: true });
      s.screenshots++;
    }
  }
  if (rnd() < 0.25 && pos < stop - 10) { // pauses for a bit
    const at = between(pos, stop - 5);
    s.watch_time += play(pos, at); pos = at;
    add('pause', pos); t += int(4, 90) * 1000; add('resume', pos);
  }
  if (rnd() < 0.2 && pos < stop) { // switches tab mid-video
    const at = between(pos, stop);
    s.watch_time += play(pos, at); pos = at;
    add('tab_hidden', pos, { playing: true }); s.focus_losses++;
    t += int(5, 120) * 1000; add('tab_visible', pos);
  }
  if (rnd() < 0.15) add('rate', pos, { rate: pick([1.25, 1.5, 2]) });
  if (rnd() < 0.2) add('fullscreen_on', pos);
  s.watch_time += play(pos, Math.max(pos, stop)); pos = Math.max(pos, stop);
  s.max_position = pos;
  if (pos >= D - 0.5) {
    add('ended', D); s.completions = 1;
    if (rnd() < 0.18 * keen) {
      add('replay', 0, { from: 'end' }); s.replays++;
      const again = between(D * 0.3, D);
      s.watch_time += play(0, again); pos = again;
    }
  }
  if (flags.devtools) add('devtools_suspected', pos, { gapW: int(300, 600), gapH: 0 });
  if (flags.shortcut) add('blocked_shortcut', pos, { combo: pick(['Ctrl+S', 'Ctrl+U', 'Ctrl+Shift+I', 'F12']) });
  if (flags.tamper) add('watermark_tamper', pos, { removed: rnd() < 0.5 });
  if (flags.download) {
    add('download_attempt', null, { reason: pick(['missing_player_header', 'different_app_or_browser', 'downloading_too_fast', 'invalid_or_expired_link']), ip: profile.ip });
    s.download_flags++;
  }
  t += int(2, 20) * 1000;
  add('close', pos, { watchedTo: Math.round(s.max_position) });
  return { ev, watch, s, end: t, pos };
}

function seed_(D, videoId, count) {
  const now = Date.now();
  const DAY = 86400e3;
  const visitors = [];
  for (let i = 0; i < count; i++) {
    // More recent days get more new viewers (like a link that is spreading).
    const ageDays = Math.min(13.9, -Math.log(1 - rnd() * 0.97) * 3.5);
    const first = now - ageDays * DAY - int(0, 3600) * 1000;
    const place = weighted(PLACES), dev = weighted(DEVICES);
    visitors.push({
      id: crypto.randomUUID(), code: code(), label: null, first, place, dev, city: pick(place.cities),
      ip: ipFor(place.ip), fp: hex(16), keen: rnd(), ref: weighted(REFERRERS),
    });
  }
  // A few people came back in incognito / another browser on the same device and network.
  for (let i = 0; i < Math.floor(count / 12); i++) {
    const src = visitors[i * 3];
    visitors.push({ ...src, id: crypto.randomUUID(), code: code(), label: null, first: src.first + int(2, 30) * 3600e3, ref: '' });
  }
  LABELS.forEach((l, i) => { if (visitors[i * 7 + 2]) visitors[i * 7 + 2].label = l; });

  const insV = db.prepare('INSERT INTO visitors (id, code, label, first_seen, last_seen) VALUES (?,?,?,?,?)');
  const insS = db.prepare(`INSERT INTO sessions (id, visitor_id, video_id, open_index, started_at, last_seen_at, ip, country, region, city, ll,
    user_agent, browser, browser_version, os, os_version, device_type, device_vendor, device_model, screen, viewport, language, timezone, referrer,
    fingerprint, playback_mode, watch_time, max_position, position, playing, plays, replays, seeks, completions, screenshots, focus_losses, download_flags)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const insE = db.prepare('INSERT INTO events (session_id, visitor_id, ts, type, position, data) VALUES (?,?,?,?,?,?)');
  const insW = db.prepare('INSERT INTO watch (session_id, second, views) VALUES (?,?,?)');

  const allEvents = [];
  tx(() => {
    visitors.forEach((v, vi) => {
      const visits = rnd() < 0.5 ? 1 : rnd() < 0.5 ? 2 : int(3, 7);
      let at = v.first;
      let last = at;
      const sessions = [];
      for (let n = 1; n <= visits && at < now - 60e3; n++) {
        const flags = {
          shotChance: vi % 9 === 4 ? 0.7 : 0.03,
          download: (vi === 5 || vi === 23 || vi === 41) && n === 1,
          devtools: vi === 5 || vi === 30,
          shortcut: vi === 30 && n === 1,
          tamper: vi === 5 && n === 1,
        };
        const sim = simulateVisit(D, at, { openIndex: n, keen: Math.min(1, v.keen + n * 0.1), ip: v.ip }, flags);
        sessions.push({ n, at, sim });
        last = sim.end;
        at = sim.end + (rnd() < 0.4 ? int(10, 180) * 60e3 : int(1, 4) * DAY * rnd() + 3600e3);
      }
      insV.run(v.id, v.code, v.label, v.first, last);
      for (const { n, at: started, sim } of sessions) {
        const sid = crypto.randomUUID();
        const ip = n > 2 && rnd() < 0.3 ? ipFor(v.place.ip) : v.ip; // mobile networks change IP
        const d = v.dev, s = sim.s;
        insS.run(sid, v.id, videoId, n, started, sim.end, ip, v.place.country, null, v.city, null,
          d.ua, d.browser, d.bv, d.os, d.osv, d.device, d.vendor || null, d.model || null, d.screen, d.vp, v.place.lang, v.place.tz,
          n === 1 ? v.ref : '', v.fp, d.os === 'iOS' && rnd() < 0.3 ? 'native' : 'mse',
          s.watch_time, s.max_position, sim.pos || 0, 0, s.plays, s.replays, s.seeks, s.completions, s.screenshots, s.focus_losses, s.download_flags);
        for (const e of sim.ev) allEvents.push([sid, v.id, Math.min(e.ts, now - 5000), e.type, e.position ?? null, e.data ? JSON.stringify(e.data) : null]);
        for (const [sec, views] of sim.watch) if (sec < Math.ceil(D)) insW.run(sid, sec, views);
      }
    });
    // Insert in time order so the log reads like real traffic.
    allEvents.sort((a, b) => a[2] - b[2]);
    for (const e of allEvents) insE.run(...e);
  });
  return visitors.length;
}

// Two made-up viewers stay "live", moving through the video, so the live panel has something in it.
function keepLive(D, videoId) {
  const recent = db.prepare('SELECT id, visitor_id FROM sessions WHERE video_id = ? AND watch_time > 30 ORDER BY started_at DESC LIMIT 30').all(videoId);
  const live = recent.filter((r, i) => recent.findIndex((x) => x.visitor_id === r.visitor_id) === i).slice(0, 3).map((r) => r.id);
  const startedAt = Date.now();
  const qualities = [2160, 1080, 720];
  const up = db.prepare(`UPDATE sessions SET last_seen_at = ?, position = ?, playing = ?, state = ?, quality = ?, rate = 1,
    max_position = MAX(max_position, ?) WHERE id = ?`);
  const watch = db.prepare('INSERT INTO watch (session_id, second, views) VALUES (?,?,1) ON CONFLICT(session_id, second) DO UPDATE SET views = views + 1');
  const tick = () => {
    live.forEach((sid, i) => {
      const t = (Date.now() - startedAt) / 1000;
      const pos = (t + i * 31) % D;
      const paused = i === 2 && Math.floor(t / 15) % 2 === 1; // the third one pauses on and off
      up.run(Date.now(), pos, paused ? 0 : 1, paused ? 'paused' : 'playing', qualities[i], pos, sid);
      if (!paused) watch.run(sid, Math.floor(pos));
      bus.emit('activity', { videoId, sessionId: sid, types: [] });
    });
  };
  tick();
  setInterval(tick, 3000).unref();
}

const DEMO_VIDEOS = [
  { title: 'Product launch teaser', seconds: 90, pattern: 'testsrc', viewers: 52, description: 'First look at the new launch. Please do not share outside the team.' },
  { title: 'Behind the scenes', seconds: 60, pattern: 'smptebars', viewers: 20, description: '' },
  { title: 'Old draft (link turned off)', seconds: 45, pattern: 'testsrc2', viewers: 7, description: '', off: true },
];

export async function startDemo() {
  if (!db.prepare('SELECT COUNT(*) AS n FROM videos').get().n) {
    console.log('Demo: creating sample videos…');
    const made = [];
    for (const [i, d] of DEMO_VIDEOS.entries()) {
      const id = newVideoId();
      await makeTestClip(path.join(videoDir(id), 'source.mp4'), d.seconds, d.pattern);
      addVideo(id, { title: d.title, sourceName: `${d.title}.mp4`, sourceSize: 0 });
      db.prepare('UPDATE videos SET created_at = ?, description = ? WHERE id = ?').run(Date.now() - (14 + i * 9) * 86400e3, d.description, id);
      made.push({ id, ...d });
    }
    await queueEncode(made[made.length - 1].id); // waits for the whole queue
    for (const d of made) {
      const n = seed_(d.seconds, d.id, d.viewers);
      if (d.off) updateVideo(d.id, { published: false });
      console.log(`Demo: ${d.title} — ${n} made-up viewers.`);
    }
  }
  const first = db.prepare(`SELECT id, duration FROM videos WHERE published = 1 AND status = 'ready' ORDER BY created_at DESC LIMIT 1`).get();
  if (first) keepLive(first.duration, first.id);
}
