import Hls from 'hls.js/light';
import { fingerprint } from './fingerprint.js';

const $ = (id) => document.getElementById(id);
const player = $('player'), video = $('video'), shield = $('shield');
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};

let cfg = {}, sess = null, token = null, duration = 0;

// ---------------------------------------------------------------- tracking state

const queue = [];
let watch = {};      // second -> times watched since last flush
let watchTime = 0;   // seconds actually played since last flush
let maxPos = 0;
let lastPos = null;
let started = false, endedOnce = false, seekFrom = null;

function track(type, data) {
  queue.push({ type, t: Date.now(), pos: Math.round(video.currentTime * 10) / 10, data });
  if (queue.length >= 40) flush();
}

let quality = null;      // height currently playing, e.g. 1080
let buffering = false;
const stateNow = () => (document.visibilityState === 'hidden' ? 'hidden' : video.ended ? 'ended' : buffering && !video.paused ? 'buffering' : video.paused ? 'paused' : 'playing');

function payload() {
  const p = {
    sid: sess.sid, ev: queue.splice(0), w: watch, wt: Math.round(watchTime * 100) / 100, mp: maxPos, pos: video.currentTime,
    playing: !video.paused, st: stateNow(), q: quality, rate: video.playbackRate,
  };
  watch = {}; watchTime = 0;
  return JSON.stringify(p);
}

function flush(useBeacon = false) {
  if (!sess) return;
  const body = payload();
  if (useBeacon && navigator.sendBeacon) navigator.sendBeacon('/api/t', new Blob([body], { type: 'text/plain' }));
  else fetch('/api/t', { method: 'POST', body, keepalive: true, headers: { 'Content-Type': 'text/plain' } }).catch(() => {});
}
// Report every 3 s while playing (the admin sees it live), every 10 s otherwise.
let lastFlush = 0;
setInterval(() => {
  if (!sess) return;
  const every = !video.paused ? 3000 : 10000;
  if (Date.now() - lastFlush >= every && (queue.length || Object.keys(watch).length || document.visibilityState === 'visible')) { lastFlush = Date.now(); flush(); }
}, 1000);

// Count every second of the video that actually plays (not skipped by seeking).
video.addEventListener('timeupdate', () => {
  const p = video.currentTime;
  if (!video.paused && lastPos !== null && !video.seeking) {
    const d = p - lastPos;
    if (d > 0 && d < 3) {
      watchTime += d;
      for (let s = Math.floor(lastPos); s < Math.floor(p); s++) watch[s] = (watch[s] || 0) + 1;
    }
  }
  lastPos = p;
  maxPos = Math.max(maxPos, p);
  updateTime();
});

video.addEventListener('play', () => {
  if (!started) { started = true; track('play', { first: true, openIndex: sess?.openIndex }); }
  else if (endedOnce && video.currentTime < 1.5) { track('replay', { from: 'end' }); endedOnce = false; }
  else track('resume');
});
video.addEventListener('pause', () => { if (!video.ended) track('pause'); });
video.addEventListener('ended', () => {
  if (lastPos !== null) watch[Math.floor(lastPos)] = (watch[Math.floor(lastPos)] || 0) + 1;
  endedOnce = true; track('ended'); flush();
});
video.addEventListener('seeking', () => { if (seekFrom === null) seekFrom = lastPos ?? video.currentTime; });
video.addEventListener('seeked', () => {
  const from = seekFrom ?? 0, to = video.currentTime;
  seekFrom = null; lastPos = to;
  if (Math.abs(to - from) < 0.5) return;
  track('seek', { from: Math.round(from * 10) / 10, to: Math.round(to * 10) / 10 });
  if (to < from - 2) {
    if (endedOnce) endedOnce = false;
    track('replay', { from: 'rewind', fromPos: Math.round(from), toPos: Math.round(to) });
  }
});
video.addEventListener('ratechange', () => track('rate', { rate: video.playbackRate }));
video.addEventListener('waiting', () => { buffering = true; $('spinner').hidden = false; if (started && !video.seeking) track('buffering'); });
video.addEventListener('playing', () => { buffering = false; $('spinner').hidden = true; });
// Play/pause changes are sent right away so the live view reacts instantly.
video.addEventListener('play', () => setTimeout(() => sess && flush(), 300));
video.addEventListener('pause', () => setTimeout(() => sess && flush(), 300));
video.addEventListener('canplay', () => { $('spinner').hidden = true; });
let volTimer;
video.addEventListener('volumechange', () => {
  player.classList.toggle('muted', video.muted || video.volume === 0);
  clearTimeout(volTimer);
  volTimer = setTimeout(() => track('volume', { volume: Math.round(video.volume * 100), muted: video.muted }), 800);
});
video.addEventListener('play', () => player.classList.add('playing'));
video.addEventListener('pause', () => player.classList.remove('playing'));
video.addEventListener('progress', updateBuffer);

// ---------------------------------------------------------------- protection

const shieldOn = (title, text) => { $('shieldTitle').textContent = title; $('shieldText').textContent = text; shield.hidden = false; };
shield.addEventListener('click', () => { shield.hidden = true; video.play().catch(() => {}); });

function pauseForFocus(reason) {
  if (!cfg.pauseOnBlur || video.paused) return;
  video.pause();
  shieldOn('Paused', reason);
}

document.addEventListener('visibilitychange', () => {
  if (!sess) return;
  if (document.visibilityState === 'hidden') {
    track('tab_hidden', { playing: !video.paused });
    pauseForFocus('You left the tab. Click to keep watching.');
    flush(true);
  } else track('tab_visible');
});

// Screenshot hints. Browsers do not report screenshots, so these are best-effort signals.
let modsAt = 0, modsCombo = '', lastShotAt = 0;
function possibleScreenshot(method) {
  if (Date.now() - lastShotAt < 1200) return;
  lastShotAt = Date.now();
  modsAt = 0;
  track('possible_screenshot', { method, playing: !video.paused });
  flush();
  // Black the frame briefly in case the capture is still happening.
  const wasHidden = shield.hidden;
  shieldOn('Screenshots are not allowed', 'This has been recorded.');
  setTimeout(() => { if (wasHidden) shield.hidden = true; }, 1500);
  try { navigator.clipboard?.writeText(' ').catch(() => {}); } catch {}
}

window.addEventListener('blur', () => {
  if (!sess) return;
  const recentMods = Date.now() - modsAt < 1500;
  if (recentMods) possibleScreenshot(`${modsCombo} then the window lost focus (screenshot tool)`);
  track('window_blur', { playing: !video.paused });
  pauseForFocus('The window lost focus. Click to keep watching.');
});
window.addEventListener('focus', () => sess && track('window_focus'));

const blockedCombo = (e) => {
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (e.key === 'F12') return 'F12';
  if (mod && ['s', 'u', 'p'].includes(k)) return `${e.metaKey ? 'Cmd' : 'Ctrl'}+${k.toUpperCase()}`;
  if (mod && (e.shiftKey || e.altKey) && ['i', 'j', 'c'].includes(k)) return `${e.metaKey ? 'Cmd' : 'Ctrl'}+${e.shiftKey ? 'Shift' : 'Alt'}+${k.toUpperCase()}`;
  return null;
};

document.addEventListener('keydown', (e) => {
  if (e.key === 'PrintScreen') return possibleScreenshot('Print Screen key');
  if (e.metaKey && e.shiftKey && ['3', '4', '5', '6', 's'].includes(e.key.toLowerCase())) {
    return possibleScreenshot(`${navigator.platform.startsWith('Mac') ? 'Cmd' : 'Win'}+Shift+${e.key.toUpperCase()}`);
  }
  if ((e.key === 'Meta' || e.key === 'OS' || e.key === 'Shift') && (e.metaKey || e.key === 'Meta' || e.key === 'OS') && (e.shiftKey || e.key === 'Shift')) {
    modsAt = Date.now();
    modsCombo = navigator.platform.startsWith('Mac') ? 'Cmd+Shift' : 'Win+Shift';
  }
  const combo = blockedCombo(e);
  if (combo) { e.preventDefault(); track('blocked_shortcut', { combo }); return; }
  if (e.target.closest('input, button') && e.key !== ' ') return;
  hotkeys(e);
}, true);
document.addEventListener('keyup', (e) => { if (e.key === 'PrintScreen') possibleScreenshot('Print Screen key'); });

document.addEventListener('contextmenu', (e) => { e.preventDefault(); if (sess) track('context_menu'); });
document.addEventListener('dragstart', (e) => e.preventDefault());
video.addEventListener('enterpictureinpicture', () => { document.exitPictureInPicture?.(); });

// Docked developer tools make the window's inner size much smaller than its outer size.
let devtoolsOpen = false;
setInterval(() => {
  const open = window.outerWidth - window.innerWidth > 200 || window.outerHeight - window.innerHeight > 250;
  if (open && !devtoolsOpen && sess) track('devtools_suspected', { gapW: window.outerWidth - window.innerWidth, gapH: window.outerHeight - window.innerHeight });
  devtoolsOpen = open;
}, 2000);

// ---------------------------------------------------------------- watermark

function setupWatermark() {
  const ipHint = (sess.ip || '').replace(/(\d+)\.(\d+)$/, 'x.x').replace(/:[^:]*:[^:]*$/, ':…');
  const label = () => `${sess.code} · ${ipHint} · ${new Date().toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`;
  const wm = $('wm');
  const tile = $('wmTile');
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='260' height='120'><text x='10' y='60' fill='white' font-family='monospace' font-size='15' font-weight='700'>${sess.code}</text></svg>`;
  tile.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  const move = () => {
    wm.textContent = label();
    wm.style.left = `${4 + Math.random() * 62}%`;
    wm.style.top = `${4 + Math.random() * 78}%`;
  };
  move();
  setInterval(move, 7000);
  // If someone deletes or hides the watermark in developer tools, put it back and log it.
  const keep = new MutationObserver(() => {
    const gone = !player.contains(wm) || !player.contains(tile);
    const hidden = getComputedStyle(wm).display === 'none' || getComputedStyle(wm).visibility === 'hidden' || Number(getComputedStyle(wm).opacity) < 0.1;
    if (gone || hidden) {
      track('watermark_tamper', { removed: gone });
      if (!player.contains(tile)) player.insertBefore(tile, player.children[1]);
      if (!player.contains(wm)) player.insertBefore(wm, tile.nextSibling);
      wm.removeAttribute('style'); move();
    }
  });
  keep.observe(player, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'hidden'] });
}

// ---------------------------------------------------------------- controls

const playBtn = $('playBtn'), seek = $('seek');
const toggle = () => (video.paused ? video.play().catch(() => {}) : video.pause());
playBtn.onclick = toggle;
$('bigPlay').onclick = () => { shield.hidden = true; video.play().catch(() => {}); };
player.addEventListener('click', (e) => { if (e.target === player || e.target.classList.contains('wm-tile')) toggle(); });
player.addEventListener('dblclick', (e) => { if (!e.target.closest('.controls')) toggleFs(); });
$('back10').onclick = () => { video.currentTime = Math.max(0, video.currentTime - 10); };
$('fwd10').onclick = () => { video.currentTime = Math.min(duration, video.currentTime + 10); };
$('muteBtn').onclick = () => { video.muted = !video.muted; };
$('volume').oninput = (e) => { video.volume = Number(e.target.value); video.muted = video.volume === 0; };

const speedMenu = $('speedMenu');
$('speedBtn').onclick = () => { speedMenu.hidden = !speedMenu.hidden; qualityMenu.hidden = true; };
speedMenu.querySelectorAll('button').forEach((b) => (b.onclick = () => {
  video.playbackRate = Number(b.dataset.rate);
  $('speedBtn').textContent = `${b.dataset.rate}×`;
  speedMenu.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  speedMenu.hidden = true;
}));

// Quality menu: Auto (default) or a fixed quality.
const qualityMenu = $('qualityMenu');
const label = (h) => (h >= 2160 ? '4K' : h >= 1440 ? '1440p' : `${h}p`);
function updateQualityLabel(hls) {
  $('qualityBtn').textContent = hls.autoLevelEnabled ? `Auto${quality ? ` · ${label(quality)}` : ''}` : label(quality || 0);
}
function setupQualityMenu(hls) {
  if (hls.levels.length < 2) return;
  $('qualityWrap').hidden = false;
  const opts = [{ i: -1, text: 'Auto' }, ...hls.levels.map((l, i) => ({ i, text: label(l.height) + (l.frameRate >= 50 ? '60' : '') })).reverse()];
  qualityMenu.innerHTML = '';
  for (const o of opts) {
    const b = document.createElement('button');
    b.textContent = o.text;
    b.classList.toggle('on', o.i === -1);
    b.onclick = () => {
      hls.currentLevel = o.i; // -1 = automatic
      qualityMenu.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      qualityMenu.hidden = true;
      updateQualityLabel(hls);
    };
    qualityMenu.append(b);
  }
  updateQualityLabel(hls);
}
$('qualityBtn').onclick = () => { qualityMenu.hidden = !qualityMenu.hidden; speedMenu.hidden = true; };

const toggleFs = () => (document.fullscreenElement ? document.exitFullscreen() : player.requestFullscreen?.().catch(() => {}));
$('fsBtn').onclick = toggleFs;
document.addEventListener('fullscreenchange', () => sess && track(document.fullscreenElement ? 'fullscreen_on' : 'fullscreen_off'));

function hotkeys(e) {
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); toggle(); }
  else if (k === 'arrowleft' || k === 'j') { e.preventDefault(); video.currentTime = Math.max(0, video.currentTime - (k === 'j' ? 10 : 5)); }
  else if (k === 'arrowright' || k === 'l') { e.preventDefault(); video.currentTime = Math.min(duration, video.currentTime + (k === 'l' ? 10 : 5)); }
  else if (k === 'f') toggleFs();
  else if (k === 'm') video.muted = !video.muted;
}

function updateTime() {
  const d = duration || video.duration || 0;
  $('time').textContent = `${fmt(video.currentTime)} / ${fmt(d)}`;
  const pct = d ? (video.currentTime / d) * 100 : 0;
  $('seekFill').style.width = `${pct}%`;
  $('seekThumb').style.left = `${pct}%`;
}
function updateBuffer() {
  const d = duration || video.duration;
  if (!d || !video.buffered.length) return;
  let end = 0;
  for (let i = 0; i < video.buffered.length; i++) if (video.buffered.start(i) <= video.currentTime + 1) end = Math.max(end, video.buffered.end(i));
  $('seekBuffer').style.width = `${(end / d) * 100}%`;
}

const posFromEvent = (e) => {
  const r = seek.getBoundingClientRect();
  return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
};
seek.addEventListener('pointerdown', (e) => {
  seek.setPointerCapture(e.pointerId);
  seek.classList.add('dragging');
  video.currentTime = posFromEvent(e) * duration;
});
seek.addEventListener('pointermove', (e) => {
  const f = posFromEvent(e);
  const tip = $('seekTip');
  tip.hidden = false; tip.style.left = `${f * 100}%`; tip.textContent = fmt(f * duration);
  if (seek.classList.contains('dragging')) { $('seekFill').style.width = `${f * 100}%`; $('seekThumb').style.left = `${f * 100}%`; }
});
seek.addEventListener('pointerup', (e) => { seek.classList.remove('dragging'); video.currentTime = posFromEvent(e) * duration; });
seek.addEventListener('pointerleave', () => { $('seekTip').hidden = true; });

let idleTimer;
const wake = () => { player.classList.remove('idle'); clearTimeout(idleTimer); idleTimer = setTimeout(() => player.classList.add('idle'), 2600); };
player.addEventListener('pointermove', wake);
player.addEventListener('touchstart', wake, { passive: true });

window.addEventListener('pagehide', () => { if (sess) { track('close', { watchedTo: Math.round(maxPos) }); flush(true); } });

// ---------------------------------------------------------------- start

function lsGet(k) { try { return localStorage.getItem(k); } catch { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); } catch {} }

const slug = decodeURIComponent(location.pathname.split('/')[2] || '');

async function start() {
  const r = await fetch(`/api/config?slug=${encodeURIComponent(slug)}`);
  cfg = await r.json();
  if (!r.ok) { player.hidden = true; throw new Error(cfg.error || 'This video is not available.'); }
  document.title = cfg.title;
  $('title').textContent = cfg.title;
  $('desc').textContent = cfg.description;

  const mse = Hls.isSupported();
  const native = !mse && video.canPlayType('application/vnd.apple.mpegurl');
  if (!mse && !native) throw new Error('This browser cannot play the video. Try a recent Chrome, Edge, Firefox or Safari.');

  sess = await fetch('/api/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slug, lsid: lsGet('vt_vid'), fp: fingerprint(), mse,
      screen: `${screen.width}x${screen.height}@${devicePixelRatio}`, viewport: `${innerWidth}x${innerHeight}`,
      language: navigator.language, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, referrer: document.referrer,
    }),
  }).then((r) => { if (!r.ok) throw new Error('The video is not available right now.'); return r.json(); });
  lsSet('vt_vid', sess.visitorId);
  token = sess.token;
  duration = sess.duration;
  updateTime();
  setupWatermark();

  const src = sess.playlist;
  if (mse) {
    setInterval(async () => {
      try {
        const r = await fetch('/api/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: sess.sid }) });
        if (r.ok) token = (await r.json()).token;
      } catch {}
    }, 120_000);
    const hls = new Hls({
      // Start at the best quality (4K if available); hls.js drops down automatically on slow connections.
      abrEwmaDefaultEstimate: 25_000_000,
      capLevelToPlayerSize: false,
      maxBufferLength: 30,
      maxMaxBufferLength: 60,
      backBufferLength: 30,
      enableWorker: true,
      xhrSetup(xhr, url) {
        // Always use the freshest token, and add the header only this player sends.
        xhr.open('GET', url.replace(/([?&])t=[^&]*/, `$1t=${encodeURIComponent(token)}`), true);
        xhr.setRequestHeader('X-VT-S', sess.sid);
      },
    });
    hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
      if (data.levels.length > 1) hls.startLevel = data.levels.length - 1;
      setupQualityMenu(hls);
    });
    let qTimer;
    hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
      const h = hls.levels[data.level]?.height;
      if (!h || h === quality) return;
      const prev = quality;
      quality = h;
      updateQualityLabel(hls);
      clearTimeout(qTimer);
      if (prev) qTimer = setTimeout(() => track('quality', { from: prev, to: h, auto: hls.autoLevelEnabled }), 2500);
    });
    hls.on(Hls.Events.ERROR, (_, data) => {
      if (!data.fatal) return;
      track('error', { kind: data.type, detail: data.details });
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) setTimeout(() => hls.startLoad(), 2000);
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
    });
    hls.loadSource(src);
    hls.attachMedia(video);
  } else {
    video.src = src;
  }
}

start().catch((e) => {
  if (player.hidden) document.querySelector('.meta').hidden = true;
  const el = $('error');
  el.textContent = e.message || 'Something went wrong.';
  el.hidden = false;
});
