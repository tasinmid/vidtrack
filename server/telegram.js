// Telegram alerts (grammY). Set TELEGRAM_BOT_TOKEN in .env, then press "Connect Telegram" in the dashboard.
import crypto from 'node:crypto';
import { Bot, GrammyError } from 'grammy';
import { db, getSetting, setSetting } from './db.js';
import { bus } from './bus.js';
import { getVideo } from './videos.js';

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const API_ROOT = process.env.TELEGRAM_API_ROOT || undefined; // only for testing against a fake Telegram
const DIGEST_HOUR = Number(process.env.DIGEST_HOUR ?? 21);
const PUBLIC_URL = process.env.DOMAIN ? `https://${process.env.DOMAIN}` : null;

let bot = null;
let botInfo = null;
let botError = null;
const codes = new Map(); // one-time connect code -> expiry

// ---------------------------------------------------------------- preferences & status

const DEFAULT_PREFS = { started: true, finished: true, left: false, flags: true, milestones: true, replayed: true, digest: true };
export const getPrefs = () => ({ ...DEFAULT_PREFS, ...getSetting('tg_prefs', {}) });
export const setPrefs = (p) => {
  const next = { ...getPrefs() };
  for (const k of Object.keys(DEFAULT_PREFS)) if (typeof p?.[k] === 'boolean') next[k] = p[k];
  setSetting('tg_prefs', next);
  return next;
};
const chats = () => db.prepare('SELECT chat_id AS id, name, connected_at AS connectedAt FROM tg_chats ORDER BY connected_at').all();

export function telegramStatus() {
  return { configured: !!TOKEN, ready: !!botInfo, username: botInfo?.username || null, error: botError, chats: chats(), prefs: getPrefs(), digestHour: DIGEST_HOUR };
}

export function connectLink() {
  if (!botInfo) throw new Error(TOKEN ? 'The bot is not reachable right now.' : 'Add TELEGRAM_BOT_TOKEN to .env first.');
  const code = crypto.randomBytes(12).toString('base64url');
  codes.set(code, Date.now() + 15 * 60_000);
  return { url: `https://t.me/${botInfo.username}?start=${code}` };
}

export function disconnect(chatId) {
  db.prepare('DELETE FROM tg_chats WHERE chat_id = ?').run(String(chatId));
}

// ---------------------------------------------------------------- sending (paced to stay under Telegram limits)

const queue = [];
let sending = false;
function broadcast(html) {
  if (!bot || !botInfo) return;
  for (const c of chats()) queue.push({ chatId: c.id, html });
  pump();
}
async function pump() {
  if (sending) return;
  sending = true;
  while (queue.length) {
    const { chatId, html } = queue.shift();
    try {
      await bot.api.sendMessage(chatId, html, { parse_mode: 'HTML', link_preview_options: { is_disabled: true } });
    } catch (e) {
      if (e instanceof GrammyError && (e.error_code === 403 || e.error_code === 400 && /chat not found/i.test(e.description))) disconnect(chatId);
      else if (e instanceof GrammyError && e.error_code === 429) { queue.unshift({ chatId, html }); await sleep((e.parameters?.retry_after || 3) * 1000); }
      else console.error('Telegram send failed:', e.message);
    }
    await sleep(1100);
  }
  sending = false;
}
export async function sendTest() {
  if (!chats().length) throw new Error('No Telegram chat is connected yet.');
  broadcast('🔔 <b>Test alert</b>\nTelegram alerts are working. You will get messages like this when people watch your videos.');
}

// ---------------------------------------------------------------- message helpers

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const clock = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const dur = (s) => (s < 60 ? `${Math.round(s)}s` : s < 3600 ? `${Math.floor(s / 60)}m ${String(Math.round(s % 60)).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`);
const ordinal = (n) => { const s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); };
let regionName = (c) => c;
try { const d = new Intl.DisplayNames(['en'], { type: 'region' }); regionName = (c) => (c && c.length === 2 ? d.of(c) : c); } catch {}
const flag = (cc) => (cc && cc.length === 2 ? String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 127397 + c.charCodeAt(0))) : '📍');
const refName = (r) => { try { return r ? new URL(r).hostname.replace(/^www\./, '') : null; } catch { return null; } };

function sessionInfo(sid) {
  return db.prepare(`SELECT s.*, v.code, v.label FROM sessions s JOIN visitors v ON v.id = s.visitor_id WHERE s.id = ?`).get(sid);
}
function who(s) {
  const name = `<b>${esc(s.code)}</b>${s.label ? ` (${esc(s.label)})` : ''}`;
  const visit = s.open_index > 1 ? `${ordinal(s.open_index)} visit` : 'first visit';
  const place = s.country ? `${flag(s.country)} ${esc([s.city, regionName(s.country)].filter(Boolean).join(', '))}` : '📍 Unknown location';
  const device = [s.browser, s.os && `on ${s.os}`].filter(Boolean).join(' ');
  return `👤 ${name} — ${visit}\n${place} · ${esc(device)}${s.device_type && s.device_type !== 'desktop' ? ` (${esc(s.device_type)})` : ''}`;
}
const viewerLink = (s) => (PUBLIC_URL ? `\n<a href="${PUBLIC_URL}/admin/v/${s.video_id}/viewers/${s.visitor_id}">Open in dashboard</a>` : '');
const coverage = (sid, duration) => db.prepare('SELECT COUNT(*) AS n FROM watch WHERE session_id = ?').get(sid).n / Math.max(1, Math.ceil(duration));
function once(sid, kind) {
  const r = db.prepare('INSERT OR IGNORE INTO notified (session_id, kind) VALUES (?, ?)').run(sid, kind);
  return r.changes > 0;
}

// ---------------------------------------------------------------- what triggers an alert

const MILESTONES = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000];
const REASONS = {
  invalid_or_expired_link: 'used an expired or copied video link',
  different_app_or_browser: 'opened the video link in another app (downloader?)',
  request_from_outside_page: 'requested the video from outside the page',
  missing_player_header: 'requested the video without the player (downloader?)',
  downloading_too_fast: 'pulled video chunks much faster than playback',
};
const recentShot = new Map();

function onActivity({ videoId, sessionId, types = [], reason }) {
  if (!botInfo || !chats().length || !types.length) return;
  const video = getVideo(videoId);
  if (!video || !video.notify) return;
  const p = getPrefs();
  const title = `<i>${esc(video.title)}</i>`;
  const s = () => sessionInfo(sessionId);

  if (types.includes('play') && once(sessionId, 'started')) {
    const x = s();
    if (p.started && x) {
      const ref = refName(x.referrer);
      broadcast(`▶️ <b>Started watching</b> · ${title}\n${who(x)}\n🌐 ${esc(x.ip)}${ref ? ` · came from ${esc(ref)}` : ''}${viewerLink(x)}`);
    }
    if (p.milestones) checkMilestone(video);
  }
  if (types.includes('ended') && once(sessionId, 'finished')) {
    const x = s();
    if (p.finished && x) {
      broadcast(`✅ <b>Watched to the end</b> · ${title}\n${who(x)}\n⏱ Watched ${dur(x.watch_time)} · ${Math.round(coverage(sessionId, video.duration) * 100)}% of the video seen`
        + `${x.replays ? ` · replayed ${x.replays}×` : ''}${viewerLink(x)}`);
    }
  }
  if (p.flags) {
    if (types.includes('possible_screenshot') && Date.now() - (recentShot.get(sessionId) || 0) > 120_000) {
      recentShot.set(sessionId, Date.now());
      const x = s();
      if (x) broadcast(`📸 <b>Possible screenshot</b> · ${title}\nat ${clock(x.position)} of the video\n${who(x)}${viewerLink(x)}`);
    }
    if (types.includes('download_attempt') && once(sessionId, `dl:${reason}`)) {
      const x = s();
      if (x) broadcast(`⛔ <b>Download attempt blocked</b> · ${title}\nSomeone ${esc(REASONS[reason] || reason)}.\n${who(x)}\n🌐 ${esc(x.ip)}${viewerLink(x)}`);
    }
    if (types.includes('watermark_tamper') && once(sessionId, 'tamper')) {
      const x = s();
      if (x) broadcast(`🕵️ <b>Tried to remove the watermark</b> · ${title}\n${who(x)}${viewerLink(x)}`);
    }
  }
}

function checkMilestone(video) {
  const n = db.prepare('SELECT COUNT(DISTINCT visitor_id) AS n FROM sessions WHERE video_id = ? AND plays > 0').get(video.id).n;
  const last = getSetting(`ms:${video.id}`, 0);
  const hit = MILESTONES.filter((m) => m <= n && m > last).pop();
  if (!hit) return;
  setSetting(`ms:${video.id}`, hit);
  broadcast(`🎉 <i>${esc(video.title)}</i> has reached <b>${hit} viewers</b>.`);
}

// People who started but left before the end (checked every 30 s).
function sweepLeavers() {
  if (!botInfo || !chats().length) return;
  const p = getPrefs();
  const rows = db.prepare(`SELECT s.id, s.video_id FROM sessions s JOIN videos v ON v.id = s.video_id
    WHERE s.plays > 0 AND s.completions = 0 AND s.last_seen_at < ? AND s.last_seen_at > ? AND v.notify = 1
    AND NOT EXISTS (SELECT 1 FROM notified n WHERE n.session_id = s.id AND n.kind = 'left')`).all(Date.now() - 60_000, Date.now() - 30 * 60_000);
  for (const r of rows) {
    once(r.id, 'left');
    if (!p.left) continue;
    const x = sessionInfo(r.id);
    const video = getVideo(r.video_id);
    broadcast(`⏹ <b>Stopped watching early</b> · <i>${esc(video.title)}</i>\n${who(x)}\nLeft at ${clock(x.position)} after ${dur(x.watch_time)} · ${Math.round(coverage(r.id, video.duration) * 100)}% seen${viewerLink(x)}`);
  }
}

// A new "most replayed part" (checked every 20 minutes).
function checkReplayed() {
  if (!botInfo || !chats().length || !getPrefs().replayed) return;
  for (const v of db.prepare(`SELECT * FROM videos WHERE status = 'ready' AND notify = 1`).all()) {
    const dur = Math.max(1, Math.ceil(v.duration));
    const arr = Array(dur).fill(0);
    for (const r of db.prepare(`SELECT w.second, SUM(w.views - 1) AS rep FROM watch w JOIN sessions s ON s.id = w.session_id
      WHERE s.video_id = ? GROUP BY w.second`).all(v.id)) if (r.second < dur) arr[r.second] = r.rep;
    const max = Math.max(...arr);
    if (max < 3) continue;
    const thr = max * 0.4;
    const peak = arr.indexOf(max);
    let a = peak, b = peak;
    while (a > 0 && arr[a - 1] >= thr) a--;
    while (b < dur - 1 && arr[b + 1] >= thr) b++;
    const prev = getSetting(`rz:${v.id}`, null);
    if (prev && Math.abs(prev.start - a) <= 3 && Math.abs(prev.end - b) <= 3) continue;
    setSetting(`rz:${v.id}`, { start: a, end: b });
    broadcast(`🔁 <b>New most-replayed part</b> · <i>${esc(v.title)}</i>\n${clock(a)} – ${clock(b + 1)} · replayed up to ${max} times${PUBLIC_URL ? `\n<a href="${PUBLIC_URL}/admin/v/${v.id}/heatmap?t=${a}">Watch it</a>` : ''}`);
  }
}

// Daily summary at DIGEST_HOUR (server time zone, set TZ in .env).
function checkDigest() {
  if (!botInfo || !chats().length || !getPrefs().digest) return;
  const now = new Date();
  const today = now.toLocaleDateString('en-CA');
  if (now.getHours() < DIGEST_HOUR || getSetting('digest_last') === today) return;
  setSetting('digest_last', today);
  const since = Date.now() - 86400e3;
  const lines = [];
  for (const v of db.prepare(`SELECT * FROM videos WHERE status = 'ready' AND notify = 1 ORDER BY created_at DESC`).all()) {
    const r = db.prepare(`SELECT COUNT(*) AS opens, COUNT(DISTINCT CASE WHEN watch_time >= 3 THEN visitor_id END) AS viewers,
      SUM(watch_time) AS wt, SUM(completions > 0) AS done, SUM(replays) AS rep, SUM(screenshots) + SUM(download_flags) AS flags
      FROM sessions WHERE video_id = ? AND started_at >= ?`).get(v.id, since);
    if (!r.opens) continue;
    lines.push(`🎬 <b>${esc(v.title)}</b>\n   ${r.viewers} viewers · ${r.opens} opens · ${dur(r.wt || 0)} watched · ${r.done || 0} finished`
      + `${r.rep ? ` · ${r.rep} replays` : ''}${r.flags ? ` · ⚠️ ${r.flags} flags` : ''}`);
  }
  broadcast(lines.length ? `📊 <b>Last 24 hours</b>\n\n${lines.join('\n\n')}` : '📊 <b>Last 24 hours</b>\nNobody opened your videos today.');
}

// ---------------------------------------------------------------- bot commands

function liveText() {
  const rows = db.prepare(`SELECT s.*, v.code, v.label, vd.title, vd.duration FROM sessions s JOIN visitors v ON v.id = s.visitor_id
    JOIN videos vd ON vd.id = s.video_id WHERE s.last_seen_at > ? ORDER BY vd.title, s.started_at`).all(Date.now() - 35_000);
  if (!rows.length) return 'Nobody is watching right now.';
  return `👀 <b>${rows.length} watching now</b>\n\n` + rows.map((x) => `${x.playing ? '▶️' : '⏸'} <b>${esc(x.code)}</b>${x.label ? ` (${esc(x.label)})` : ''} — <i>${esc(x.title)}</i>\n`
    + `   at ${clock(x.position)} / ${clock(x.duration)}${x.quality ? ` · ${x.quality}p` : ''} · ${flag(x.country)} ${esc(x.city || regionName(x.country) || '')}`).join('\n');
}
function statsText() {
  const vids = db.prepare(`SELECT * FROM videos WHERE status = 'ready' ORDER BY created_at DESC`).all();
  if (!vids.length) return 'No videos yet.';
  return vids.map((v) => {
    const r = db.prepare(`SELECT COUNT(*) AS opens, COUNT(DISTINCT CASE WHEN watch_time >= 3 THEN visitor_id END) AS viewers, SUM(watch_time) AS wt
      FROM sessions WHERE video_id = ?`).get(v.id);
    return `🎬 <b>${esc(v.title)}</b>${v.published ? '' : ' (link off)'}\n   ${r.viewers} viewers · ${r.opens} opens · ${dur(r.wt || 0)} watched`;
  }).join('\n\n');
}

async function startBot() {
  if (!TOKEN) return;
  bot = new Bot(TOKEN, API_ROOT ? { client: { apiRoot: API_ROOT } } : undefined);
  const connected = (ctx) => !!db.prepare('SELECT 1 FROM tg_chats WHERE chat_id = ?').get(String(ctx.chat.id));

  bot.command('start', async (ctx) => {
    const code = (ctx.match || '').trim();
    const exp = codes.get(code);
    if (code && exp && exp > Date.now()) {
      codes.delete(code);
      const name = [ctx.from?.first_name, ctx.from?.last_name].filter(Boolean).join(' ') + (ctx.from?.username ? ` (@${ctx.from.username})` : '');
      db.prepare('INSERT INTO tg_chats (chat_id, name, connected_at) VALUES (?,?,?) ON CONFLICT(chat_id) DO UPDATE SET name = excluded.name')
        .run(String(ctx.chat.id), name || 'Telegram chat', Date.now());
      bus.emit('telegram', { connected: true });
      return ctx.reply('✅ <b>Connected!</b>\nYou will get alerts here when people start or finish your videos, and when something suspicious happens.\n\n/live — who is watching now\n/stats — totals per video\n/stop — stop alerts', { parse_mode: 'HTML' });
    }
    if (connected(ctx)) return ctx.reply('You are already connected. /live, /stats, /stop');
    return ctx.reply('To connect, open your video dashboard → Telegram → Connect Telegram.');
  });
  bot.command('stop', async (ctx) => {
    disconnect(ctx.chat.id);
    bus.emit('telegram', { connected: false });
    return ctx.reply('Alerts stopped. Connect again from the dashboard any time.');
  });
  bot.command('live', (ctx) => (connected(ctx) ? ctx.reply(liveText(), { parse_mode: 'HTML' }) : ctx.reply('Not connected.')));
  bot.command('stats', (ctx) => (connected(ctx) ? ctx.reply(statsText(), { parse_mode: 'HTML' }) : ctx.reply('Not connected.')));
  bot.catch((err) => console.error('Telegram bot error:', err.error?.message || err.message));

  try {
    await bot.init();
    botInfo = bot.botInfo;
    botError = null;
    await bot.api.setMyCommands([
      { command: 'live', description: 'Who is watching right now' },
      { command: 'stats', description: 'Totals per video' },
      { command: 'stop', description: 'Stop alerts in this chat' },
    ]).catch(() => {});
    console.log(`Telegram bot @${botInfo.username} is running.`);
    bot.start({ drop_pending_updates: true }).catch((e) => { botError = e.message; console.error('Telegram polling stopped:', e.message); });
  } catch (e) {
    botError = e instanceof GrammyError && e.error_code === 401 ? 'The bot token was rejected. Check TELEGRAM_BOT_TOKEN.' : e.message;
    console.error('Telegram bot could not start:', botError);
    setTimeout(startBot, 60_000); // keep trying (e.g. no internet yet)
  }
}

export function startTelegram() {
  bus.on('activity', (e) => { try { onActivity(e); } catch (err) { console.error('Telegram alert failed:', err.message); } });
  setInterval(() => { try { sweepLeavers(); } catch {} }, 30_000).unref();
  setInterval(() => { try { checkReplayed(); } catch {} }, 20 * 60_000).unref();
  setInterval(() => { try { checkDigest(); } catch {} }, 5 * 60_000).unref();
  startBot();
}
