import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export const db = new DatabaseSync(config.dbFile);
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS videos (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'processing',  -- processing | ready | failed
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  published INTEGER NOT NULL DEFAULT 1,        -- 0 = share link turned off
  duration REAL NOT NULL DEFAULT 0,
  segment_seconds INTEGER NOT NULL DEFAULT 4,
  thumb_interval INTEGER NOT NULL DEFAULT 1,
  thumb_count INTEGER NOT NULL DEFAULT 0,
  source_name TEXT,
  source_size INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS visitors (
  id TEXT PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  label TEXT,
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  visitor_id TEXT NOT NULL REFERENCES visitors(id),
  video_id TEXT NOT NULL,
  open_index INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL,
  ip TEXT, country TEXT, region TEXT, city TEXT, ll TEXT,
  user_agent TEXT, browser TEXT, browser_version TEXT, os TEXT, os_version TEXT,
  device_type TEXT, device_vendor TEXT, device_model TEXT,
  screen TEXT, viewport TEXT, language TEXT, timezone TEXT, referrer TEXT,
  fingerprint TEXT, playback_mode TEXT,
  watch_time REAL NOT NULL DEFAULT 0,
  max_position REAL NOT NULL DEFAULT 0,
  position REAL NOT NULL DEFAULT 0,
  playing INTEGER NOT NULL DEFAULT 0,
  plays INTEGER NOT NULL DEFAULT 0,
  replays INTEGER NOT NULL DEFAULT 0,
  seeks INTEGER NOT NULL DEFAULT 0,
  completions INTEGER NOT NULL DEFAULT 0,
  screenshots INTEGER NOT NULL DEFAULT 0,
  focus_losses INTEGER NOT NULL DEFAULT 0,
  download_flags INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_visitor ON sessions(visitor_id, started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_started ON sessions(started_at);
CREATE INDEX IF NOT EXISTS idx_sessions_video ON sessions(video_id, started_at);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  visitor_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  type TEXT NOT NULL,
  position REAL,
  data TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, id);
CREATE INDEX IF NOT EXISTS idx_events_type ON events(type, ts);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS watch (
  session_id TEXT NOT NULL,
  second INTEGER NOT NULL,
  views INTEGER NOT NULL,
  PRIMARY KEY (session_id, second)
) WITHOUT ROWID;
`);

// Columns added after the first release (older databases get them here).
const addColumn = (table, def) => { try { db.exec(`ALTER TABLE ${table} ADD COLUMN ${def}`); } catch {} };
addColumn('videos', 'renditions TEXT');               // JSON list of heights, e.g. [2160,1080,720]
addColumn('videos', 'stage TEXT');                    // what the encoder is doing right now
addColumn('videos', 'notify INTEGER NOT NULL DEFAULT 1'); // Telegram alerts for this video
addColumn('videos', 'plan TEXT');                     // processing plan: qualities and which are done
addColumn('sessions', 'state TEXT');                  // playing | paused | buffering | ended
addColumn('sessions', 'quality INTEGER');             // height currently playing, e.g. 1080
addColumn('sessions', 'rate REAL');                   // playback speed

db.exec(`
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS tg_chats (chat_id TEXT PRIMARY KEY, name TEXT, connected_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS notified (session_id TEXT NOT NULL, kind TEXT NOT NULL, PRIMARY KEY (session_id, kind)) WITHOUT ROWID;
`);

export const getSetting = (key, fallback = null) => {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return r ? JSON.parse(r.value) : fallback;
};
export const setSetting = (key, value) =>
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));

export function tx(fn) {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
