// Video library: storing uploads, turning them into encrypted HLS, share links, deletion.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { config } from './config.js';
import { db, tx } from './db.js';
import { bus } from './bus.js';

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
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
export function addVideo(id, { title, sourceName, sourceSize }, { start = true } = {}) {
  db.prepare(`INSERT INTO videos (id, slug, title, status, stage, source_name, source_size, created_at) VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, newSlug(), (title || sourceName || 'Untitled video').slice(0, 200), 'processing', 'Waiting', sourceName, sourceSize, Date.now());
  if (start) queueEncode(id);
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

export function findSourceFile(id) {
  const dir = videoDir(id);
  if (!fs.existsSync(dir)) return null;
  const f = fs.readdirSync(dir).find((n) => n.startsWith('source.'));
  return f ? path.join(dir, f) : null;
}

async function probe(file) {
  const out = await run(null, FFPROBE, ['-v', 'error', '-show_entries',
    'format=duration,bit_rate:stream=codec_type,codec_name,pix_fmt,width,height,r_frame_rate,bit_rate:stream_side_data=rotation',
    '-of', 'json', file]);
  let j;
  try { j = JSON.parse(out); } catch { throw new Error('This file does not look like a playable video.'); }
  const v = (j.streams || []).find((x) => x.codec_type === 'video');
  const a = (j.streams || []).find((x) => x.codec_type === 'audio');
  const duration = parseFloat(j.format?.duration);
  if (!v || !Number.isFinite(duration) || duration <= 0) throw new Error('This file does not look like a playable video.');
  const [n, d] = String(v.r_frame_rate || '30/1').split('/').map(Number);
  const rotation = Math.abs(Number(v.side_data_list?.find((x) => x.rotation != null)?.rotation || 0)) % 360;
  const [w, h] = rotation === 90 || rotation === 270 ? [v.height, v.width] : [v.width, v.height];
  const totalKbps = Number(j.format?.bit_rate || 0) / 1000;
  const vKbps = Number(v.bit_rate || 0) / 1000 || Math.max(0, totalKbps - 160);
  return {
    duration, width: w, height: h, fps: Math.min(120, d ? n / d : 30) || 30, rotation,
    vcodec: v.codec_name, pixFmt: v.pix_fmt, vKbps, hasAudio: !!a, acodec: a?.codec_name,
  };
}

// Qualities offered to viewers (only those at or below the source size).
const LADDER = [
  { h: 2160, kbps60: 14000, kbps30: 9000, preset: 'superfast' },
  { h: 1080, kbps60: 5500, kbps30: 3800, preset: 'veryfast' },
  { h: 720, kbps60: 2800, kbps30: 2000, preset: 'veryfast' },
  { h: 480, kbps60: 1200, kbps30: 1200, preset: 'veryfast', maxFps: 30 },
  { h: 240, kbps60: 350, kbps30: 350, preset: 'veryfast', maxFps: 30 },
];
// Highest bitrate at which the original file is streamed as-is instead of re-encoded.
const COPY_MAX_KBPS = (short) => (short >= 2000 ? 30000 : short >= 1000 ? 14000 : short >= 700 ? 8000 : 5000);
const SEG = 2; // seconds per chunk: short chunks = fast start and fast seeking

// Threads per encode: all cores on servers with enough memory, otherwise 2. ENCODE_THREADS overrides.
const THREADS = (() => {
  const v = process.env.ENCODE_THREADS;
  if (v && v !== 'auto' && Number(v) > 0) return Math.floor(Number(v));
  return os.totalmem() >= 6 * 1024 ** 3 ? Math.min(8, os.cpus().length) : 2;
})();

export function planLadder(src) {
  const short = Math.min(src.width, src.height);
  const landscape = src.width >= src.height;
  const size = (h) => {
    const ratio = src.width / src.height;
    return landscape ? [Math.round((h * ratio) / 2) * 2, h] : [h, Math.round(h / ratio / 2) * 2];
  };
  const rungs = [];
  // Original quality without re-encoding when the file is already web-ready H.264 (seconds instead of minutes).
  const copyable = src.vcodec === 'h264' && src.pixFmt === 'yuv420p' && !src.rotation && src.fps <= 61
    && src.vKbps > 0 && src.vKbps <= COPY_MAX_KBPS(short);
  if (copyable) {
    const [w, h] = [src.width, src.height];
    rungs.push({ name: String(short), height: short, method: 'copy', fps: Math.round(src.fps), kbps: Math.round(src.vKbps), w, h });
  }
  for (const r of LADDER) {
    if (r.h > short + 8) continue;
    if (copyable && r.h >= short - 8) continue; // the copy already covers this size
    const fps = Math.min(r.maxFps || 60, Math.round(src.fps)) || 30;
    const kbps = fps > 30 ? r.kbps60 : r.kbps30;
    const [w, h] = size(r.h);
    rungs.push({ name: String(r.h), height: r.h, method: 'encode', fps, kbps, preset: r.preset, w, h,
      scale: landscape ? `-2:${r.h}` : `${r.h}:-2` });
  }
  // Keep the full source resolution when it sits between the standard sizes (e.g. 1440p, 360p).
  const top = Math.max(0, ...rungs.map((r) => r.height));
  if (short - top > 60) {
    const [w, h] = [src.width - (src.width % 2), src.height - (src.height % 2)];
    const fps = Math.min(60, Math.round(src.fps)) || 30;
    const kbps = Math.max(300, Math.round((w * h * fps * (fps > 30 ? 0.045 : 0.06)) / 1000));
    rungs.push({ name: String(short - (short % 2)), height: short - (short % 2), method: 'encode', fps, kbps,
      preset: short > 1500 ? 'superfast' : 'veryfast', w, h, scale: `${w}:${h}` });
  }
  // Work order: something playable first (original copy, else 720p or the best below it), then thumbnails,
  // then the cheap low qualities for slow connections, then the expensive high ones.
  const first = rungs.find((r) => r.method === 'copy')
    || rungs.filter((r) => r.height <= 720).sort((a, b) => b.height - a.height)[0]
    || [...rungs].sort((a, b) => a.height - b.height)[0];
  const others = rungs.filter((r) => r !== first);
  const low = others.filter((r) => r.height <= 480).sort((a, b) => b.height - a.height);
  const high = others.filter((r) => r.height > 480).sort((a, b) => a.height - b.height);
  const rest = [...low, ...high];
  return [first, ...rest].map((r, i) => ({ ...r, order: i }));
}

// ---------------------------------------------------------------- the processing queue
//
// Work is split into small jobs (prepare, one quality, thumbnails). A new upload's first playable
// quality always jumps ahead of background work on older videos.

const planOf = (v) => (v.plan ? JSON.parse(v.plan) : null);
const savePlan = (id, plan) => db.prepare('UPDATE videos SET plan = ? WHERE id = ?').run(JSON.stringify(plan), id);
const weight = (r, info) => (r.method === 'copy' ? 0.02 : 1) * r.w * r.h * r.fps * info.duration;

function setStatus(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE videos SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
}

function writeMaster(id, plan) {
  const done = plan.rungs.filter((r) => r.done).sort((a, b) => b.height - a.height);
  const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
  for (const r of done) {
    const peak = Math.round(r.kbps * (r.method === 'copy' ? 1.6 : 1.25)) + (plan.info.hasAudio ? 128 : 0);
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${peak * 1000},AVERAGE-BANDWIDTH=${(r.kbps + 128) * 1000},RESOLUTION=${r.w}x${r.h},FRAME-RATE=${r.fps.toFixed(3)}`);
    lines.push(`${r.name}/index.m3u8`);
  }
  fs.writeFileSync(path.join(hlsDir(id), 'master.m3u8.tmp'), lines.join('\n') + '\n');
  fs.renameSync(path.join(hlsDir(id), 'master.m3u8.tmp'), path.join(hlsDir(id), 'master.m3u8'));
  db.prepare('UPDATE videos SET renditions = ? WHERE id = ?').run(JSON.stringify(done.map((r) => r.height)), id);
}

function updateProgress(id, plan, current = 0) {
  const total = plan.rungs.reduce((a, r) => a + weight(r, plan.info), 0) || 1;
  const done = plan.rungs.filter((r) => r.done || r.failed).reduce((a, r) => a + weight(r, plan.info), 0);
  db.prepare('UPDATE videos SET progress = ? WHERE id = ?').run(Math.min(0.999, (done + current) / total), id);
}

async function jobPrepare(id) {
  const src = findSourceFile(id);
  if (!src) throw new Error('Uploaded file is missing.');
  setStatus(id, { stage: 'Reading the video', progress: 0 });
  const info = await probe(src);
  const out = hlsDir(id);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'thumbs'), { recursive: true });
  fs.writeFileSync(path.join(out, 'enc.key'), crypto.randomBytes(16));
  const plan = { info, iv: crypto.randomBytes(16).toString('hex'), rungs: planLadder(info), thumbs: false };
  savePlan(id, plan);
  setStatus(id, { duration: info.duration, segment_seconds: SEG });
}

async function jobRung(id, plan, r) {
  const src = findSourceFile(id);
  const out = path.join(hlsDir(id), r.name);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const keyinfo = path.join(videoDir(id), 'keyinfo');
  // The URI is a placeholder; each viewer gets a signed, expiring key URL instead.
  fs.writeFileSync(keyinfo, `KEY_URI\n${path.join(hlsDir(id), 'enc.key')}\n${plan.iv}\n`);
  const playable = plan.rungs.some((x) => x.done);
  const n = plan.rungs.filter((x) => x.done || x.failed).length + 1;
  const label = r.method === 'copy' ? 'Preparing original quality' : `${playable ? 'Adding' : 'Making'} ${r.name}p (${n} of ${plan.rungs.length})`;
  setStatus(id, { stage: label });
  const audio = !plan.info.hasAudio ? [] : plan.info.acodec === 'aac' && r.method === 'copy'
    ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', r.height <= 480 ? '96k' : '128k', '-ac', '2'];
  const video = r.method === 'copy' ? ['-c:v', 'copy'] : [
    '-vf', `scale=${r.scale}:flags=bicubic,fps=${r.fps}`,
    '-c:v', 'libx264', '-preset', r.preset, '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-threads', String(THREADS), '-x264-params', 'rc-lookahead=20',
    '-b:v', `${r.kbps}k`, '-maxrate', `${Math.round(r.kbps * 1.25)}k`, '-bufsize', `${Math.round(r.kbps * 2)}k`,
    '-force_key_frames', `expr:gte(t,n_forced*${SEG})`, '-sc_threshold', '0',
  ];
  let last = 0;
  await run(id, FFMPEG, [
    '-y', '-threads', String(THREADS), '-i', src,
    '-map', '0:v:0', ...(plan.info.hasAudio ? ['-map', '0:a:0'] : []),
    ...video, ...audio,
    '-f', 'hls', '-hls_time', String(SEG), '-hls_playlist_type', 'vod', '-hls_key_info_file', keyinfo,
    '-hls_segment_filename', path.join(out, `${crypto.randomBytes(4).toString('hex')}_%05d.ts`),
    path.join(out, 'index.m3u8'),
  ], (t) => {
    if (Date.now() - last < 1000) return;
    last = Date.now();
    updateProgress(id, plan, (t / plan.info.duration) * weight(r, plan.info));
  });
  fs.rmSync(keyinfo, { force: true });
  r.done = true;
  savePlan(id, plan);
  writeMaster(id, plan);
  updateProgress(id, plan);
  if (!playable) {
    setStatus(id, { status: 'ready', error: null });
    bus.emit('video', { videoId: id, status: 'ready' });
    console.log(`Video ${id} is playable (${r.name}p).`);
  }
}

async function jobThumbs(id, plan) {
  setStatus(id, { stage: 'Making preview thumbnails' });
  const dir = path.join(hlsDir(id), 'thumbs');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const interval = Math.max(1, Math.ceil(plan.info.duration / 240));
  // Decoding only keyframes makes this many times faster than a full decode.
  await run(id, FFMPEG, ['-y', '-skip_frame', 'nokey', '-threads', String(THREADS), '-i', findSourceFile(id),
    '-vf', `fps=1/${interval},scale=240:-2`, '-q:v', '6', path.join(dir, '%05d.jpg')]);
  plan.thumbs = true;
  savePlan(id, plan);
  setStatus(id, { thumb_interval: interval, thumb_count: fs.readdirSync(dir).length });
}

// Jobs that make a new upload playable.
function nextFastJob() {
  for (const v of db.prepare(`SELECT * FROM videos WHERE status = 'processing' ORDER BY created_at`).all()) {
    const plan = planOf(v);
    if (!plan) return { id: v.id, run: () => jobPrepare(v.id) };
    const r = plan.rungs.find((x) => !x.done && !x.failed);
    if (r) return { id: v.id, run: () => jobRung(v.id, plan, r) };
  }
  return null;
}
// Background jobs on videos that are already playable: thumbnails, then the remaining qualities.
function nextBgJob() {
  for (const v of db.prepare(`SELECT * FROM videos WHERE status = 'ready' AND stage IS NOT NULL ORDER BY created_at DESC`).all()) {
    const plan = planOf(v);
    if (!plan) { setStatus(v.id, { stage: null }); continue; }
    if (!plan.thumbs) return { id: v.id, run: () => jobThumbs(v.id, plan) };
    const r = plan.rungs.find((x) => !x.done && !x.failed);
    if (r) return { id: v.id, run: () => jobRung(v.id, plan, r) };
    setStatus(v.id, { stage: null, progress: 1 });
    console.log(`Video ${v.id}: all qualities ready.`);
    bus.emit('video', { videoId: v.id, status: 'complete' });
    resolveWaiters(v.id);
  }
  return null;
}

const waiters = new Map(); // id -> [resolve] for callers that want to wait until a video is fully processed
function resolveWaiters(id) { for (const r of waiters.get(id) || []) r(); waiters.delete(id); }

function handleJobError(id, e) {
  const v = getVideo(id);
  if (!v) { resolveWaiters(id); return; } // deleted while processing
  console.error(`Video ${id}:`, e.message);
  const plan = planOf(v);
  const r = plan?.rungs.find((x) => !x.done && !x.failed);
  if (v.status === 'ready' && plan && !plan.thumbs) {
    plan.thumbs = true; // thumbnails are optional
    savePlan(id, plan);
  } else if (v.status === 'ready' && r) {
    // Already playable: skip just this quality (e.g. 4K ran out of memory) and keep going.
    r.failed = e.message.slice(0, 300);
    savePlan(id, plan);
    setStatus(id, { error: `${r.name}p skipped: ${e.message.slice(0, 300)}` });
  } else {
    setStatus(id, { status: 'failed', stage: null, error: e.message.slice(0, 500) });
    bus.emit('video', { videoId: id, status: 'failed', error: e.message });
    resolveWaiters(id);
  }
}

// Two lanes: new uploads are never stuck behind a long background encode. On servers with less than
// 6 GB RAM the background encode is paused (stopped and redone later) instead of running side by side.
const BIG_SERVER = os.totalmem() >= 6 * 1024 ** 3;
let fastBusy = false, bgBusy = false, bgJobId = null, bgPreempted = false;

async function fastLane() {
  if (fastBusy) return;
  fastBusy = true;
  try {
    for (let job = nextFastJob(); job; job = nextFastJob()) {
      if (!BIG_SERVER && bgJobId) { bgPreempted = true; running.get(bgJobId)?.kill('SIGKILL'); }
      try { await job.run(); } catch (e) { handleJobError(job.id, e); }
    }
  } finally {
    fastBusy = false;
  }
  bgLane();
}

async function bgLane() {
  if (bgBusy) return;
  bgBusy = true;
  try {
    for (;;) {
      if (!BIG_SERVER && fastBusy) break; // fast lane restarts us when it is done
      const job = nextBgJob();
      if (!job) break;
      bgJobId = job.id;
      bgPreempted = false;
      try { await job.run(); } catch (e) { if (!bgPreempted) handleJobError(job.id, e); }
      bgJobId = null;
    }
  } finally {
    bgBusy = false;
    bgJobId = null;
  }
}

function worker() {
  fastLane();
  bgLane();
}

// Starts (or continues) processing. The promise resolves when every quality is done.
export function queueEncode(id) {
  const p = new Promise((resolve) => { if (!waiters.has(id)) waiters.set(id, []); waiters.get(id).push(resolve); });
  worker();
  return p;
}

// Re-run processing from scratch (e.g. for videos uploaded with an older version).
export function reprocessVideo(id) {
  running.get(id)?.kill('SIGKILL');
  setStatus(id, { status: 'processing', stage: 'Waiting', progress: 0, plan: null, error: null, renditions: null });
  setTimeout(() => worker(), 500);
}

// After a restart, pick up anything that was still being processed.
export function resumePending() {
  worker();
  // Also picks up videos added from the command line (scripts/add-video.js).
  setInterval(() => worker(), 15_000).unref();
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
