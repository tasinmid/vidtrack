// Video library: storing uploads, turning them into encrypted HLS, share links, deletion.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { db, tx } from './db.js';
import { bus } from './bus.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const SEGMENT_SECONDS = 4;
export const VIDEO_EXT = /\.(mp4|mov|mkv|webm|m4v|avi|mpeg|mpg|3gp)$/i;

export const videoDir = (id) => path.join(config.videosDir, id);
export const hlsDir = (id) => path.join(videoDir(id), 'hls');

export const getVideo = (id) => (typeof id === 'string' ? db.prepare('SELECT * FROM videos WHERE id = ?').get(id) : null);
export const getVideoBySlug = (slug) => (typeof slug === 'string' ? db.prepare('SELECT * FROM videos WHERE slug = ?').get(slug) : null);
export const listVideos = () => db.prepare('SELECT * FROM videos ORDER BY created_at DESC').all();

const newSlug = () => crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, '').slice(0, 10).padEnd(10, 'x');

export function newVideoId() {
  return crypto.randomBytes(5).toString('hex');
}

// Registers an uploaded file (already saved at videoDir(id)/source.ext) and queues it for encoding.
export function addVideo(id, { title, sourceName, sourceSize }) {
  db.prepare(`INSERT INTO videos (id, slug, title, status, source_name, source_size, created_at) VALUES (?,?,?,?,?,?,?)`)
    .run(id, newSlug(), (title || sourceName || 'Untitled video').slice(0, 200), 'processing', sourceName, sourceSize, Date.now());
  queueEncode(id);
  return getVideo(id);
}

export function updateVideo(id, fields) {
  const v = getVideo(id);
  if (!v) return null;
  const title = typeof fields.title === 'string' && fields.title.trim() ? fields.title.trim().slice(0, 200) : v.title;
  const description = typeof fields.description === 'string' ? fields.description.slice(0, 5000) : v.description;
  const published = typeof fields.published === 'boolean' ? Number(fields.published) : v.published;
  const slug = fields.newLink ? newSlug() : v.slug;
  const notify = typeof fields.notify === 'boolean' ? Number(fields.notify) : v.notify;
  db.prepare('UPDATE videos SET title = ?, description = ?, published = ?, slug = ?, notify = ? WHERE id = ?').run(title, description, published, slug, notify, id);
  return getVideo(id);
}

const running = new Map(); // id -> child process
export function deleteVideo(id) {
  running.get(id)?.kill('SIGKILL');
  tx(() => {
    db.prepare('DELETE FROM watch WHERE session_id IN (SELECT id FROM sessions WHERE video_id = ?)').run(id);
    db.prepare('DELETE FROM events WHERE session_id IN (SELECT id FROM sessions WHERE video_id = ?)').run(id);
    db.prepare('DELETE FROM sessions WHERE video_id = ?').run(id);
    db.prepare('DELETE FROM visitors WHERE id NOT IN (SELECT DISTINCT visitor_id FROM sessions)').run();
    db.prepare('DELETE FROM videos WHERE id = ?').run(id);
  });
  fs.rmSync(videoDir(id), { recursive: true, force: true });
}

// ---------------------------------------------------------------- encoding

function run(id, cmd, args, onTime) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    if (id) running.set(id, p);
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => {
      err = (err + d).slice(-4000);
      const m = String(d).match(/time=(\d+):(\d+):([\d.]+)/);
      if (m && onTime) onTime(+m[1] * 3600 + +m[2] * 60 + +m[3]);
    });
    p.on('error', reject);
    p.on('close', (code) => {
      if (id) running.delete(id);
      if (code === 0) return resolve(out);
      if (code === null || code === 137) return reject(new Error('The encoder was stopped, most likely because the server ran out of memory. Try ENCODE_THREADS=1 in .env, or a server with more RAM.'));
      reject(new Error(`${path.basename(cmd)} failed (${code}): ${err.split('\n').filter(Boolean).slice(-3).join(' ')}`));
    });
  });
}

async function probe(file) {
  const out = await run(null, FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height,r_frame_rate:stream_side_data=rotation',
    '-of', 'json', file]);
  let j;
  try { j = JSON.parse(out); } catch { throw new Error('This file does not look like a playable video.'); }
  const v = (j.streams || []).find((x) => x.codec_type === 'video');
  const duration = parseFloat(j.format?.duration);
  if (!v || !Number.isFinite(duration) || duration <= 0) throw new Error('This file does not look like a playable video.');
  const [n, d] = String(v.r_frame_rate || '30/1').split('/').map(Number);
  const rot = Math.abs(Number(v.side_data_list?.find((x) => x.rotation != null)?.rotation || 0));
  const [w, h] = rot === 90 || rot === 270 ? [v.height, v.width] : [v.width, v.height];
  return { duration, width: w, height: h, fps: Math.min(120, d ? n / d : 30) || 30, hasAudio: (j.streams || []).some((x) => x.codec_type === 'audio') };
}

// Quality ladder. Only rungs at or below the source size are made; the player picks one by connection speed.
const LADDER = [
  { h: 2160, fps: 60, kbps: 16000 },
  { h: 1440, fps: 60, kbps: 9000 },
  { h: 1080, fps: 60, kbps: 6000 },
  { h: 720, fps: 60, kbps: 3200 },
  { h: 480, fps: 30, kbps: 1400 },
  { h: 360, fps: 30, kbps: 800 },
  { h: 240, fps: 30, kbps: 400 },
  { h: 180, fps: 30, kbps: 250 },
];
// Encoding one rung at a time with few threads keeps memory low enough for a small VPS (4K needs ~1 GB).
const THREADS = Math.max(1, Number(process.env.ENCODE_THREADS || 2));

export function planLadder(src) {
  const short = Math.min(src.width, src.height);
  let rungs = LADDER.filter((r) => r.h <= short + 8);
  if (!rungs.length) rungs = [{ h: short - (short % 2), fps: 30, kbps: 250 }];
  return rungs.map((r) => {
    const fps = Math.min(r.fps, Math.round(src.fps)) || 30;
    const kbps = Math.round(r.kbps * (fps <= 30 && r.fps === 60 ? 0.65 : 1));
    const scale = src.width >= src.height ? `-2:${r.h}` : `${r.h}:-2`;
    const ratio = src.width / src.height;
    const [w, h] = src.width >= src.height ? [Math.round((r.h * ratio) / 2) * 2, r.h] : [r.h, Math.round(r.h / ratio / 2) * 2];
    return { name: String(r.h), height: r.h, fps, kbps, maxKbps: Math.round(kbps * 1.25), scale, w, h };
  });
}

export function findSourceFile(id) {
  const dir = videoDir(id);
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((n) => n.startsWith('source.'));
  return f ? path.join(dir, f) : null;
}

async function encode(id) {
  const src = findSourceFile(id);
  if (!src) throw new Error('Uploaded file is missing.');
  const status = (progress, stage) => db.prepare('UPDATE videos SET progress = ?, stage = ? WHERE id = ?').run(Math.min(0.999, progress), stage, id);
  const info = await probe(src);
  const rungs = planLadder(info);
  const out = hlsDir(id);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'thumbs'), { recursive: true });

  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(out, 'enc.key'), key);
  const keyinfo = path.join(videoDir(id), 'keyinfo');
  // The URI is a placeholder; each viewer gets a signed, expiring key URL instead.
  fs.writeFileSync(keyinfo, `KEY_URI\n${path.join(out, 'enc.key')}\n${iv}\n`);

  // Progress is weighted by how much work each rung is (pixels x frames).
  const weight = (r) => r.w * r.h * r.fps;
  const thumbWork = weight(rungs[rungs.length - 1]) * 0.5;
  const total = rungs.reduce((a, r) => a + weight(r), 0) + thumbWork;
  let done = 0;

  // Smallest first, so a failure on the big 4K rung (e.g. out of memory) is found after the cheap ones are safe.
  const order = [...rungs].reverse();
  for (const [i, r] of order.entries()) {
    const label = `Encoding ${r.name}p (${i + 1} of ${rungs.length})`;
    status(done / total, label);
    fs.mkdirSync(path.join(out, r.name), { recursive: true });
    let last = 0;
    await run(id, FFMPEG, [
      '-y', '-threads', String(THREADS), '-i', src,
      '-map', '0:v:0', ...(info.hasAudio ? ['-map', '0:a:0'] : []),
      '-vf', `scale=${r.scale}:flags=bicubic,fps=${r.fps}`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
      '-threads', String(THREADS), '-x264-params', 'rc-lookahead=20',
      '-b:v', `${r.kbps}k`, '-maxrate', `${r.maxKbps}k`, '-bufsize', `${r.maxKbps * 2}k`,
      '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`, '-sc_threshold', '0',
      ...(info.hasAudio ? ['-c:a', 'aac', '-b:a', r.height <= 360 ? '96k' : '128k', '-ac', '2'] : []),
      '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod',
      '-hls_key_info_file', keyinfo,
      '-hls_segment_filename', path.join(out, r.name, `${crypto.randomBytes(4).toString('hex')}_%05d.ts`),
      path.join(out, r.name, 'index.m3u8'),
    ], (t) => { if (Date.now() - last > 1000) { last = Date.now(); status((done + (t / info.duration) * weight(r)) / total, label); } });
    done += weight(r);
  }
  fs.rmSync(keyinfo, { force: true });

  status(done / total, 'Making preview thumbnails');
  const thumbInterval = Math.max(1, Math.ceil(info.duration / 240));
  await run(id, FFMPEG, ['-y', '-threads', String(THREADS), '-i', src, '-vf', `fps=1/${thumbInterval},scale=240:-2`, '-q:v', '6',
    path.join(out, 'thumbs', '%05d.jpg')], (t) => status((done + (t / info.duration) * thumbWork) / total, 'Making preview thumbnails'));
  const thumbCount = fs.readdirSync(path.join(out, 'thumbs')).length;

  // Master playlist listing every quality; the player switches between them.
  const master = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const r of rungs) {
    const bw = (r.maxKbps + (info.hasAudio ? 128 : 0)) * 1000;
    master.push(`#EXT-X-STREAM-INF:BANDWIDTH=${bw},AVERAGE-BANDWIDTH=${(r.kbps + 128) * 1000},RESOLUTION=${r.w}x${r.h},FRAME-RATE=${r.fps.toFixed(3)}`);
    master.push(`${r.name}/index.m3u8`);
  }
  fs.writeFileSync(path.join(out, 'master.m3u8'), master.join('\n') + '\n');

  db.prepare(`UPDATE videos SET status = 'ready', progress = 1, stage = NULL, error = NULL, duration = ?, segment_seconds = ?, thumb_interval = ?,
    thumb_count = ?, renditions = ? WHERE id = ?`).run(info.duration, SEGMENT_SECONDS, thumbInterval, thumbCount, JSON.stringify(rungs.map((r) => r.height)), id);
}

let chain = Promise.resolve();
const queued = new Map(); // id -> promise, so the same video is never encoded twice at once
export function queueEncode(id) {
  if (queued.has(id)) return queued.get(id);
  const p = (chain = chain.then(async () => {
    if (!getVideo(id)) return; // deleted while waiting
    console.log(`Encoding video ${id}…`);
    try {
      await encode(id);
      console.log(`Video ${id} is ready.`);
      bus.emit('video', { videoId: id, status: 'ready' });
    } catch (e) {
      if (!getVideo(id)) return;
      console.error(`Video ${id} failed:`, e.message);
      db.prepare(`UPDATE videos SET status = 'failed', stage = NULL, error = ? WHERE id = ?`).run(e.message.slice(0, 500), id);
      bus.emit('video', { videoId: id, status: 'failed', error: e.message });
    } finally {
      queued.delete(id);
    }
  }));
  queued.set(id, p);
  return p;
}

// After a restart, pick up anything that was still being processed.
export function resumePending() {
  for (const v of db.prepare(`SELECT id FROM videos WHERE status = 'processing'`).all()) queueEncode(v.id);
}

// Generates a test-pattern clip (used by demo mode).
export async function makeTestClip(file, seconds, pattern = 'testsrc') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  await run(null, FFMPEG, [
    '-y', '-f', 'lavfi', '-i', `${pattern}=size=1280x720:rate=30:duration=${seconds}`,
    '-f', 'lavfi', '-i', `sine=frequency=330:duration=${seconds}`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ]);
}

// ---------------------------------------------------------------- playlists for viewers / admin

const REND = /^\d{3,4}$/;
const hasLadder = (id) => fs.existsSync(path.join(hlsDir(id), 'master.m3u8'));

// Top-level playlist. For multi-quality videos it lists each quality; older single-quality videos get their one playlist.
// urls: { variant(rend), key(rend), seg(rend, name) } build the per-viewer URLs (rend is null for old videos).
export function topPlaylist(id, urls) {
  if (!hasLadder(id)) return variantPlaylist(id, null, urls);
  return fs.readFileSync(path.join(hlsDir(id), 'master.m3u8'), 'utf8')
    .split('\n').map((l) => (l.endsWith('/index.m3u8') ? urls.variant(l.split('/')[0]) : l)).join('\n');
}
export function variantPlaylist(id, rend, urls) {
  if (rend !== null && !REND.test(rend)) return null;
  const file = rend === null ? path.join(hlsDir(id), 'index.m3u8') : path.join(hlsDir(id), rend, 'index.m3u8');
  if (!fs.existsSync(file)) return null;
  return fs.readFileSync(file, 'utf8')
    .replace('URI="KEY_URI"', `URI="${urls.key(rend)}"`)
    .split('\n').map((l) => (l.endsWith('.ts') && !l.startsWith('#') ? urls.seg(rend, l) : l)).join('\n');
}
export const keyFor = (id) => fs.readFileSync(path.join(hlsDir(id), 'enc.key'));
export function segmentPath(id, rend, name) {
  if (!/^[a-f0-9]+_\d{5}\.ts$/.test(name) || (rend !== null && !REND.test(rend))) return null;
  const file = rend === null ? path.join(hlsDir(id), name) : path.join(hlsDir(id), rend, name);
  return fs.existsSync(file) ? file : null;
}
