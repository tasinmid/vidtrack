// Video library: storing uploads, turning them into encrypted HLS, share links, deletion.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { config } from './config.js';
import { db, tx } from './db.js';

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
  db.prepare('UPDATE videos SET title = ?, description = ?, published = ?, slug = ? WHERE id = ?').run(title, description, published, slug, id);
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
      code === 0 ? resolve(out) : reject(new Error(`${path.basename(cmd)} failed (${code}): ${err.split('\n').filter(Boolean).slice(-3).join(' ')}`));
    });
  });
}

async function probeDuration(file) {
  const out = await run(null, FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]);
  const d = parseFloat(out);
  if (!Number.isFinite(d) || d <= 0) throw new Error('This file does not look like a playable video.');
  return d;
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
  const setProgress = (p) => db.prepare('UPDATE videos SET progress = ? WHERE id = ?').run(Math.min(0.999, p), id);
  const duration = await probeDuration(src);
  const out = hlsDir(id);
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'thumbs'), { recursive: true });

  const key = crypto.randomBytes(16);
  const iv = crypto.randomBytes(16).toString('hex');
  fs.writeFileSync(path.join(out, 'enc.key'), key);
  const keyinfo = path.join(videoDir(id), 'keyinfo');
  // The URI is a placeholder; each viewer gets a signed, expiring key URL instead.
  fs.writeFileSync(keyinfo, `KEY_URI\n${path.join(out, 'enc.key')}\n${iv}\n`);

  let last = 0;
  await run(id, FFMPEG, [
    '-y', '-i', src,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', "scale='min(1920,iw)':-2",
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '21', '-pix_fmt', 'yuv420p',
    '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`, '-sc_threshold', '0',
    '-c:a', 'aac', '-b:a', '128k', '-ac', '2',
    '-f', 'hls', '-hls_time', String(SEGMENT_SECONDS), '-hls_playlist_type', 'vod',
    '-hls_key_info_file', keyinfo,
    '-hls_segment_filename', path.join(out, `${crypto.randomBytes(4).toString('hex')}_%05d.ts`),
    path.join(out, 'index.m3u8'),
  ], (t) => { if (Date.now() - last > 1000) { last = Date.now(); setProgress((t / duration) * 0.9); } });
  fs.rmSync(keyinfo, { force: true });

  const thumbInterval = Math.max(1, Math.ceil(duration / 240));
  await run(id, FFMPEG, ['-y', '-i', src, '-vf', `fps=1/${thumbInterval},scale=240:-2`, '-q:v', '6', path.join(out, 'thumbs', '%05d.jpg')],
    (t) => setProgress(0.9 + (t / duration) * 0.1));
  const thumbCount = fs.readdirSync(path.join(out, 'thumbs')).length;

  db.prepare(`UPDATE videos SET status = 'ready', progress = 1, error = NULL, duration = ?, segment_seconds = ?, thumb_interval = ?, thumb_count = ?
    WHERE id = ?`).run(duration, SEGMENT_SECONDS, thumbInterval, thumbCount, id);
}

let chain = Promise.resolve();
export function queueEncode(id) {
  chain = chain.then(async () => {
    if (!getVideo(id)) return; // deleted while waiting
    console.log(`Encoding video ${id}…`);
    try {
      await encode(id);
      console.log(`Video ${id} is ready.`);
    } catch (e) {
      if (!getVideo(id)) return;
      console.error(`Video ${id} failed:`, e.message);
      db.prepare(`UPDATE videos SET status = 'failed', error = ? WHERE id = ?`).run(e.message.slice(0, 500), id);
    }
  });
  return chain;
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

// Serves the playlist with the key and chunk URLs rewritten for whoever is watching.
export function playlistFor(id, keyUrl, segUrl) {
  const src = fs.readFileSync(path.join(hlsDir(id), 'index.m3u8'), 'utf8');
  return src
    .replace('URI="KEY_URI"', `URI="${keyUrl}"`)
    .split('\n')
    .map((line) => (line.endsWith('.ts') && !line.startsWith('#') ? segUrl(line) : line))
    .join('\n');
}
export const keyFor = (id) => fs.readFileSync(path.join(hlsDir(id), 'enc.key'));
export function segmentPath(id, name) {
  if (!/^[a-f0-9]+_\d{5}\.ts$/.test(name)) return null;
  const file = path.join(hlsDir(id), name);
  return fs.existsSync(file) ? file : null;
}
