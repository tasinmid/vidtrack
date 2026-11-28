import Hls from 'hls.js/light';
import { fingerprint } from './fingerprint.js';

const $ = (id) => document.getElementById(id);
const player = $('player'), video = $('video'), shield = $('shield');
const fmt = (s) => {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
};
const isTouch = matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0 && !matchMedia('(pointer: fine)').matches;
if (isTouch) player.classList.add('touch');

let cfg = {}, sess = null, token = null, duration = 0, hls = null;

// ================================================================ tracking

const queue = [];
let watch = {};      // second -> times watched since last report
let watchTime = 0;   // seconds actually played since last report
let maxPos = 0;
let lastPos = null;
let started = false, endedOnce = false, seekFrom = null;
let quality = null;  // height currently playing, e.g. 1080
let buffering = false;

function track(type, data) {
  queue.push({ type, t: Date.now(), pos: Math.round(video.currentTime * 10) / 10, data });
  if (queue.length >= 40) flush();
}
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

// Count every second that actually plays (skipped parts are not counted).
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
  if (!dragging) updateTime();
});
video.addEventListener('play', () => {
  player.classList.add('playing', 'started');
  if (!started) { started = true; track('play', { first: true, openIndex: sess?.openIndex }); }
  else if (endedOnce && video.currentTime < 1.5) { track('replay', { from: 'end' }); endedOnce = false; }
  else track('resume');
  setTimeout(() => sess && flush(), 300); // live view reacts instantly
  wake();
});
video.addEventListener('pause', () => {
  player.classList.remove('playing');
  if (!video.ended) track('pause');
  setTimeout(() => sess && flush(), 300);
  wake(true);
});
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
    endedOnce = false;
    track('replay', { from: 'rewind', fromPos: Math.round(from), toPos: Math.round(to) });
  }
});
video.addEventListener('ratechange', () => track('rate', { rate: video.playbackRate }));
let spinTimer;
// Only show the spinner if a stall lasts more than a moment.
const spin = (on) => { clearTimeout(spinTimer); if (on) spinTimer = setTimeout(() => { $('spinner').hidden = false; }, 250); else $('spinner').hidden = true; };
video.addEventListener('waiting', () => { buffering = true; spin(true); if (started && !video.seeking) track('buffering'); });
video.addEventListener('playing', () => { buffering = false; spin(false); });
video.addEventListener('canplay', () => spin(false));
video.addEventListener('seeked', () => { if (!video.paused) return; spin(false); });
let volTimer;
video.addEventListener('volumechange', () => {
  player.classList.toggle('muted', video.muted || video.volume === 0);
  clearTimeout(volTimer);
  volTimer = setTimeout(() => track('volume', { volume: Math.round(video.volume * 100), muted: video.muted }), 800);
});
video.addEventListener('progress', updateBuffer);

// ================================================================ quiet protections (no pop-ups for the viewer)

shield.addEventListener('click', () => { shield.hidden = true; video.play().catch(() => {}); });
function pauseForFocus() {
  if (!cfg.pauseOnBlur || video.paused) return;
  video.pause();
  shield.hidden = false;
}
document.addEventListener('visibilitychange', () => {
  if (!sess) return;
  if (document.visibilityState === 'hidden') {
    track('tab_hidden', { playing: !video.paused });
    pauseForFocus();
    flush(true);
  } else track('tab_visible');
});

// Screenshot hints are logged for the dashboard only; the viewer never sees anything.
let modsAt = 0, modsCombo = '', lastShotAt = 0;
function possibleScreenshot(method) {
  if (Date.now() - lastShotAt < 1200) return;
  lastShotAt = Date.now();
  modsAt = 0;
  track('possible_screenshot', { method, playing: !video.paused });
  flush();
}
window.addEventListener('blur', () => {
  if (!sess) return;
  if (Date.now() - modsAt < 1500) possibleScreenshot(`${modsCombo} then the window lost focus (screenshot tool)`);
  track('window_blur', { playing: !video.paused });
  pauseForFocus();
});
window.addEventListener('focus', () => sess && track('window_focus'));

const blockedCombo = (e) => {
  const k = e.key.toLowerCase();
  const mod = e.ctrlKey || e.metaKey;
  if (mod && k === 's') return `${e.metaKey ? 'Cmd' : 'Ctrl'}+S`;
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
  if (e.target.closest('input') || (e.target.closest('button') && (e.key === ' ' || e.key === 'Enter'))) return;
  hotkeys(e);
}, true);
document.addEventListener('keyup', (e) => { if (e.key === 'PrintScreen') possibleScreenshot('Print Screen key'); });
player.addEventListener('contextmenu', (e) => { e.preventDefault(); if (sess) track('context_menu'); });
document.addEventListener('dragstart', (e) => e.preventDefault());
video.addEventListener('enterpictureinpicture', () => { document.exitPictureInPicture?.(); });

let devtoolsOpen = false;
setInterval(() => {
  const open = window.outerWidth - window.innerWidth > 200 || window.outerHeight - window.innerHeight > 250;
  if (open && !devtoolsOpen && sess) track('devtools_suspected', { gapW: window.outerWidth - window.innerWidth, gapH: window.outerHeight - window.innerHeight });
  devtoolsOpen = open;
}, 2000);

// Optional watermark (WATERMARK=1 on the server).
function setupWatermark() {
  const wm = $('wm'), tile = $('wmTile');
  wm.hidden = tile.hidden = false;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='260' height='120'><text x='10' y='60' fill='white' font-family='monospace' font-size='15' font-weight='700'>${sess.code}</text></svg>`;
  tile.style.backgroundImage = `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  const move = () => { wm.textContent = sess.code; wm.style.left = `${4 + Math.random() * 62}%`; wm.style.top = `${4 + Math.random() * 78}%`; };
  move();
  setInterval(move, 7000);
}

// ================================================================ controls

const seek = $('seek');
let dragging = false;

const play = () => { shield.hidden = true; return video.play().catch(() => {}); };
const toggle = () => (video.paused ? play() : video.pause());
const skip = (s) => { video.currentTime = Math.min(Math.max(0, video.currentTime + s), (duration || video.duration || 0) - 0.1); wake(); };

$('playBtn').onclick = toggle;
$('cPlay').onclick = (e) => { e.stopPropagation(); toggle(); };
$('cBack').onclick = (e) => { e.stopPropagation(); skip(-10); };
$('cFwd').onclick = (e) => { e.stopPropagation(); skip(10); };
$('back10').onclick = () => skip(-10);
$('fwd10').onclick = () => skip(10);
$('muteBtn').onclick = () => { video.muted = !video.muted; };
$('volume').oninput = (e) => { video.volume = Number(e.target.value); video.muted = video.volume === 0; };

// Show controls on activity; hide after a few seconds while playing.
let idleTimer;
function wake(stay = false) {
  player.classList.remove('idle');
  clearTimeout(idleTimer);
  if (!stay && !video.paused) idleTimer = setTimeout(() => { if (!openMenu()) player.classList.add('idle'); }, isTouch ? 3000 : 2500);
}
const openMenu = () => !$('speedMenu').hidden || !$('qualityMenu').hidden;
player.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') wake(); });
$('controls').addEventListener('pointerdown', () => wake());

// Position along the video's own width (works when the player is turned sideways for full screen).
function along(el, e) {
  const r = el.getBoundingClientRect();
  const f = player.classList.contains('rotated') ? (e.clientY - r.top) / r.height : (e.clientX - r.left) / r.width;
  return Math.min(1, Math.max(0, f));
}

// Picture taps: mouse click = play/pause, double-click = full screen.
// Touch: tap = show/hide controls, double-tap left/right = back/forward 10 s (keep tapping to skip more).
let lastTap = { t: 0, side: null }, skipStreak = { side: null, until: 0, total: 0 }, tapTimer;
const ripple = (side, total) => {
  const el = side === 'left' ? $('rippleLeft') : $('rippleRight');
  el.querySelector('b').textContent = `${total} seconds`;
  el.classList.add('show');
  clearTimeout(el._t);
  el._t = setTimeout(() => el.classList.remove('show'), 600);
};
$('gesture').addEventListener('pointerup', (e) => {
  if (e.pointerType === 'mouse') return;
  const f = along(player, e);
  const side = f < 0.4 ? 'left' : f > 0.6 ? 'right' : 'mid';
  const now = Date.now();
  const doSkip = (s) => {
    skipStreak = { side: s, until: now + 700, total: (skipStreak.side === s && now < skipStreak.until ? skipStreak.total : 0) + 10 };
    skip(s === 'left' ? -10 : 10);
    ripple(s, skipStreak.total);
    player.classList.add('idle');
  };
  if (side !== 'mid' && skipStreak.side === side && now < skipStreak.until) { clearTimeout(tapTimer); doSkip(side); return; }
  if (side !== 'mid' && lastTap.side === side && now - lastTap.t < 300) { clearTimeout(tapTimer); lastTap = { t: 0, side: null }; doSkip(side); return; }
  lastTap = { t: now, side };
  clearTimeout(tapTimer);
  tapTimer = setTimeout(() => {
    if (player.classList.contains('idle')) wake(); else if (!video.paused) player.classList.add('idle');
  }, side === 'mid' ? 0 : 280);
});
$('gesture').addEventListener('click', (e) => { if (!isTouch) { toggle(); wake(); } });
$('gesture').addEventListener('dblclick', () => { if (!isTouch) toggleFs(); });

// Menus
const speedMenu = $('speedMenu'), qualityMenu = $('qualityMenu');
$('speedBtn').onclick = (e) => { e.stopPropagation(); speedMenu.hidden = !speedMenu.hidden; qualityMenu.hidden = true; wake(true); };
$('qualityBtn').onclick = (e) => { e.stopPropagation(); qualityMenu.hidden = !qualityMenu.hidden; speedMenu.hidden = true; wake(true); };
document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.pop')) { speedMenu.hidden = qualityMenu.hidden = true; } });
speedMenu.querySelectorAll('button').forEach((b) => (b.onclick = () => {
  video.playbackRate = Number(b.dataset.rate);
  $('speedBtn').textContent = `${b.dataset.rate}×`;
  speedMenu.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
  speedMenu.hidden = true;
  wake();
}));
const qLabel = (h) => (h >= 2160 ? '4K' : `${h}p`);
function updateQualityLabel() {
  if (!hls) return;
  $('qualityBtn').textContent = hls.autoLevelEnabled ? `Auto${quality ? ` · ${qLabel(quality)}` : ''}` : qLabel(quality || 0);
}
function setupQualityMenu() {
  if (!hls || hls.levels.length < 2) return;
  $('qualityWrap').hidden = false;
  const opts = [{ i: -1, text: 'Auto' }, ...hls.levels.map((l, i) => ({ i, h: l.height, text: qLabel(l.height) + (l.frameRate >= 50 ? '60' : '') }))
    .sort((a, b) => b.h - a.h)];
  qualityMenu.innerHTML = '';
  for (const o of opts) {
    const b = document.createElement('button');
    b.textContent = o.text;
    b.classList.toggle('on', o.i === -1);
    b.onclick = () => {
      hls.currentLevel = o.i; // -1 = automatic
      qualityMenu.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
      qualityMenu.hidden = true;
      updateQualityLabel();
      wake();
    };
    qualityMenu.append(b);
  }
  updateQualityLabel();
}

// Seek bar (mouse and touch, and sideways full screen)
seek.addEventListener('pointerdown', (e) => {
  try { seek.setPointerCapture(e.pointerId); } catch {}
  dragging = true;
  seek.classList.add('dragging');
  showSeek(along(seek, e));
  wake(true);
});
seek.addEventListener('pointermove', (e) => {
  const f = along(seek, e);
  if (dragging) showSeek(f);
  if (e.pointerType === 'mouse' || dragging) { const tip = $('seekTip'); tip.hidden = false; tip.style.left = `${f * 100}%`; tip.textContent = fmt(f * duration); }
});
const endDrag = (e) => {
  if (!dragging) return;
  dragging = false;
  seek.classList.remove('dragging');
  $('seekTip').hidden = true;
  video.currentTime = along(seek, e) * duration;
  wake();
};
seek.addEventListener('pointerup', endDrag);
seek.addEventListener('pointercancel', endDrag);
seek.addEventListener('pointerleave', () => { if (!dragging) $('seekTip').hidden = true; });
function showSeek(f) {
  $('seekFill').style.width = `${f * 100}%`;
  $('seekThumb').style.left = `${f * 100}%`;
  $('time').textContent = `${fmt(f * duration)} / ${fmt(duration)}`;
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

function hotkeys(e) {
  const k = e.key.toLowerCase();
  if (k === ' ' || k === 'k') { e.preventDefault(); toggle(); wake(); }
  else if (k === 'arrowleft' || k === 'j') { e.preventDefault(); skip(k === 'j' ? -10 : -5); }
  else if (k === 'arrowright' || k === 'l') { e.preventDefault(); skip(k === 'l' ? 10 : 5); }
  else if (k === 'f') toggleFs();
  else if (k === 'm') video.muted = !video.muted;
  else if (k === 'escape' && player.classList.contains('pseudo-fs')) exitFs();
}

// ================================================================ full screen
//
// Android / desktop / iPad: real full screen, and landscape videos lock the screen to landscape.
// iPhone (websites can't go full screen there) and anywhere the lock fails: the player covers the
// screen itself, turned sideways while the phone is held upright, so landscape videos fill it.

const landscapeVideo = () => (video.videoWidth || 16) >= (video.videoHeight || 9);
const canRealFs = !!(player.requestFullscreen || player.webkitRequestFullscreen) && !/iPhone|iPod/.test(navigator.userAgent);
const isFs = () => !!(document.fullscreenElement || document.webkitFullscreenElement) || player.classList.contains('pseudo-fs');

function fitRotation() {
  const portraitScreen = window.innerHeight > window.innerWidth;
  player.classList.toggle('rotated', isFs() && isTouch && landscapeVideo() && portraitScreen && !orientationLocked);
}
let orientationLocked = false;
async function enterFs() {
  if (canRealFs) {
    try {
      await (player.requestFullscreen ? player.requestFullscreen({ navigationUI: 'hide' }) : player.webkitRequestFullscreen());
    } catch { return enterPseudo(); }
    if (isTouch && landscapeVideo() && screen.orientation?.lock) {
      try { await screen.orientation.lock('landscape'); orientationLocked = true; } catch { orientationLocked = false; }
    }
  } else enterPseudo();
  player.classList.add('fs');
  fitRotation();
  track('fullscreen_on');
}
function enterPseudo() {
  player.classList.add('pseudo-fs', 'fs');
  document.body.classList.add('noscroll');
  window.scrollTo(0, 0);
  fitRotation();
}
function exitFs() {
  if (document.fullscreenElement || document.webkitFullscreenElement) (document.exitFullscreen || document.webkitExitFullscreen).call(document).catch?.(() => {});
  try { screen.orientation?.unlock?.(); } catch {}
  orientationLocked = false;
  player.classList.remove('pseudo-fs', 'rotated', 'fs');
  document.body.classList.remove('noscroll');
  track('fullscreen_off');
}
const toggleFs = () => (isFs() ? exitFs() : enterFs());
$('fsBtn').onclick = (e) => { e.stopPropagation(); toggleFs(); wake(); };
const onFsChange = () => {
  if (!(document.fullscreenElement || document.webkitFullscreenElement) && !player.classList.contains('pseudo-fs')) {
    orientationLocked = false;
    player.classList.remove('rotated', 'fs');
  }
};
document.addEventListener('fullscreenchange', onFsChange);
document.addEventListener('webkitfullscreenchange', onFsChange);
window.addEventListener('resize', fitRotation);
window.addEventListener('orientationchange', () => setTimeout(fitRotation, 200));

window.addEventListener('pagehide', () => { if (sess) { track('close', { watchedTo: Math.round(maxPos) }); flush(true); } });

// ================================================================ start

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
  }).then((x) => { if (!x.ok) throw new Error('The video is not available right now.'); return x.json(); });
  lsSet('vt_vid', sess.visitorId);
  token = sess.token;
  duration = sess.duration;
  updateTime();
  if (cfg.watermark) setupWatermark();

  if (!mse) { video.src = sess.playlist; return; }

  setInterval(async () => {
    try {
      const x = await fetch('/api/token', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sid: sess.sid }) });
      if (x.ok) token = (await x.json()).token;
    } catch {}
  }, 120_000);

  hls = new Hls({
    // Start near HD and climb quickly; never fetch more pixels than the player can show
    // (a phone gets 720p/1080p, a full-screen 4K monitor gets 4K). Slow connections step down.
    capLevelToPlayerSize: true,
    abrEwmaDefaultEstimate: 5_000_000,
    startFragPrefetch: true,
    maxBufferLength: 30,
    maxMaxBufferLength: 120,
    backBufferLength: 60,
    enableWorker: true,
    xhrSetup(xhr, url) {
      // Always use the freshest token, and add the header only this player sends.
      xhr.open('GET', url.replace(/([?&])t=[^&]*/, `$1t=${encodeURIComponent(token)}`), true);
      xhr.setRequestHeader('X-VT-S', sess.sid);
    },
  });
  hls.on(Hls.Events.MANIFEST_PARSED, setupQualityMenu);
  let qTimer;
  hls.on(Hls.Events.LEVEL_SWITCHED, (_, data) => {
    const h = hls.levels[data.level]?.height;
    if (!h || h === quality) return;
    const prev = quality;
    quality = h;
    updateQualityLabel();
    clearTimeout(qTimer);
    if (prev) qTimer = setTimeout(() => track('quality', { from: prev, to: h, auto: hls.autoLevelEnabled }), 2500);
  });
  hls.on(Hls.Events.ERROR, (_, data) => {
    if (!data.fatal) return;
    track('error', { kind: data.type, detail: data.details });
    if (data.type === Hls.ErrorTypes.NETWORK_ERROR) setTimeout(() => hls.startLoad(), 1500);
    else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
  });
  hls.loadSource(sess.playlist);
  hls.attachMedia(video);
}

start().catch((e) => {
  if (player.hidden) $('meta').hidden = true;
  const el = $('error');
  el.textContent = e.message || 'Something went wrong.';
  el.hidden = false;
});
