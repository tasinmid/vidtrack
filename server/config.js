import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const storage = path.resolve(process.env.STORAGE_DIR || path.join(root, 'storage'));
fs.mkdirSync(storage, { recursive: true });

// A signing secret is generated once and kept in storage, unless SECRET is set.
function loadSecret() {
  if (process.env.SECRET) return process.env.SECRET;
  const file = path.join(storage, '.secret');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
  return fs.readFileSync(file, 'utf8').trim();
}

function loadAdminPassword() {
  if (process.env.ADMIN_PASSWORD) return process.env.ADMIN_PASSWORD;
  const file = path.join(storage, '.admin-password');
  if (!fs.existsSync(file)) {
    fs.writeFileSync(file, crypto.randomBytes(15).toString('base64url'), { mode: 0o600 });
    console.log(`No ADMIN_PASSWORD set. Generated one: ${fs.readFileSync(file, 'utf8')} (saved in storage/.admin-password)`);
  }
  return fs.readFileSync(file, 'utf8').trim();
}

export const config = {
  root,
  storage,
  port: Number(process.env.PORT || 3000),
  // Checked on the server, never shipped to the browser. If unset, a random one is made and printed once.
  adminPassword: loadAdminPassword(),
  secret: loadSecret(),
  // Which proxies to trust for the real client IP (Express "trust proxy" syntax).
  trustProxy: process.env.TRUST_PROXY || 'loopback, linklocal, uniquelocal',
  // Pause and black out the video when the tab or window loses focus.
  pauseOnBlur: process.env.PAUSE_ON_BLUR === '1',
  // Show the viewer's code moving over the video (off by default).
  watermark: process.env.WATERMARK === '1',
  // DEMO=1: no admin login and the database is filled with made-up viewers.
  demo: process.env.DEMO === '1',
  dbFile: path.join(storage, 'analytics.db'),
  videosDir: path.join(storage, 'videos'),
  maxUploadBytes: Number(process.env.MAX_UPLOAD_MB || 5120) * 1024 * 1024,
  distDir: path.join(root, 'dist'),
};
