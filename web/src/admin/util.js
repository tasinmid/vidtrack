import { useEffect, useRef, useState, useCallback } from 'react';

export async function api(path, opts = {}) {
  const r = await fetch(`/api/admin${path}`, {
    ...opts,
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  if (r.status === 401) { window.dispatchEvent(new Event('vt-logout')); throw new Error('Not logged in'); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Request failed (${r.status})`);
  return r.json();
}

// Fetch + poll. Keeps the previous data while refreshing so charts don't flash.
export function useApi(path, interval = 0) {
  const [state, set] = useState({ data: null, error: null, loading: true });
  const load = useCallback(() => {
    api(path).then((data) => set({ data, error: null, loading: false })).catch((error) => set((s) => ({ ...s, error, loading: false })));
  }, [path]);
  useEffect(() => {
    set((s) => ({ ...s, loading: true }));
    load();
    if (!interval) return;
    const id = setInterval(() => document.visibilityState === 'visible' && load(), interval);
    return () => clearInterval(id);
  }, [load, interval]);
  return { ...state, reload: load };
}

export function useWidth() {
  const ref = useRef(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setW(Math.floor(e.contentRect.width)));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, w];
}

export const nf = new Intl.NumberFormat();
export function compact(n) {
  if (n == null) return '–';
  if (Math.abs(n) < 10000) return nf.format(Math.round(n));
  return new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
}
export const pct = (f, d = 0) => `${(f * 100).toFixed(d)}%`;

// Video position: 1:05 / 1:02:09
export function clock(s) {
  s = Math.max(0, Math.floor(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}
// Durations: 45s, 3m 12s, 1h 4m
export function dur(s) {
  s = Math.round(s || 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}
export const dateTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
export const shortDateTime = (t) => new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
export const timeOnly = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
export function ago(t) {
  const s = (Date.now() - t) / 1000;
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  if (s < 30 * 86400) return `${Math.round(s / 86400)} d ago`;
  return shortDateTime(t);
}
export function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'], v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
export const COUNTRY = (() => {
  try { const d = new Intl.DisplayNames(['en'], { type: 'region' }); return (c) => (c && c.length === 2 ? d.of(c) : c); } catch { return (c) => c; }
})();
export const flagEmoji = (cc) => (cc && cc.length === 2 ? String.fromCodePoint(...[...cc.toUpperCase()].map((c) => 127397 + c.charCodeAt(0))) : '');

// meta: { id, thumbCount, thumbInterval } — the video object works as-is.
export function thumbFor(t, meta) {
  if (!meta?.thumbCount || t == null) return null;
  const n = Math.min(meta.thumbCount, Math.floor(t / (meta.thumbInterval || 1)) + 1);
  return `/api/admin/videos/${meta.id}/thumb/${n}`;
}
export function bytes(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i > 1 ? 1 : 0)} ${u[i]}`;
}

// Human description of a logged event.
const REASONS = {
  invalid_or_expired_link: 'used an expired or copied video link',
  different_app_or_browser: 'link opened in another app or browser',
  request_from_outside_page: 'video requested from outside the page',
  missing_player_header: 'video requested without the player',
  downloading_too_fast: 'pulling video chunks faster than playback',
};
export const FLAG_TYPES = ['possible_screenshot', 'download_attempt', 'devtools_suspected', 'watermark_tamper', 'blocked_shortcut'];
export function describe(e) {
  const d = e.data || {};
  switch (e.type) {
    case 'open': return d.openIndex ? `Opened the page (${ordinal(d.openIndex)} time)` : 'Opened the page';
    case 'play': return 'Started playing';
    case 'resume': return 'Resumed';
    case 'pause': return 'Paused';
    case 'seek': return `Jumped ${d.to < d.from ? 'back' : 'ahead'} ${clock(d.from)} → ${clock(d.to)}`;
    case 'replay': return d.from === 'end' ? 'Replayed from the start' : `Rewound to replay ${clock(d.toPos)} → ${clock(d.fromPos)}`;
    case 'ended': return 'Watched to the end';
    case 'buffering': return 'Buffering';
    case 'rate': return `Speed set to ${d.rate}×`;
    case 'volume': return d.muted ? 'Muted' : `Volume ${d.volume}%`;
    case 'fullscreen_on': return 'Entered full screen';
    case 'fullscreen_off': return 'Left full screen';
    case 'tab_hidden': return `Switched away from the tab${d.playing ? ' while playing' : ''}`;
    case 'tab_visible': return 'Came back to the tab';
    case 'window_blur': return `Window lost focus${d.playing ? ' while playing' : ''}`;
    case 'window_focus': return 'Window focused again';
    case 'possible_screenshot': return `Possible screenshot — ${d.method || 'unknown method'}`;
    case 'download_attempt': return `Blocked download attempt — ${REASONS[d.reason] || d.reason}`;
    case 'devtools_suspected': return 'Developer tools likely opened';
    case 'watermark_tamper': return d.removed ? 'Tried to delete the watermark' : 'Tried to hide the watermark';
    case 'blocked_shortcut': return `Blocked shortcut ${d.combo}`;
    case 'context_menu': return 'Right-clicked (menu blocked)';
    case 'error': return `Playback error (${d.detail || d.kind})`;
    case 'quality': return `Quality ${d.to < d.from ? 'dropped' : 'went up'} ${d.from}p → ${d.to}p${d.auto ? ' (automatic)' : ' (picked by viewer)'}`;
    case 'close': return `Left the page${d.watchedTo != null ? ` (furthest point ${clock(d.watchedTo)})` : ''}`;
    default: return e.type;
  }
}
export function severity(type) {
  if (type === 'download_attempt' || type === 'watermark_tamper') return 'critical';
  if (type === 'possible_screenshot') return 'serious';
  if (type === 'devtools_suspected' || type === 'blocked_shortcut') return 'warning';
  return null;
}
export const TYPE_LABEL = {
  open: 'Opened', play: 'Started', resume: 'Resumed', pause: 'Paused', seek: 'Seek', replay: 'Replay', ended: 'Finished',
  buffering: 'Buffering', rate: 'Speed', volume: 'Volume', fullscreen_on: 'Full screen', fullscreen_off: 'Exit full screen',
  tab_hidden: 'Left tab', tab_visible: 'Back to tab', window_blur: 'Lost focus', window_focus: 'Focused',
  possible_screenshot: 'Screenshot?', download_attempt: 'Download attempt', devtools_suspected: 'Dev tools',
  watermark_tamper: 'Watermark tamper', blocked_shortcut: 'Blocked key', context_menu: 'Right-click', error: 'Error', close: 'Left page', quality: 'Quality',
};
