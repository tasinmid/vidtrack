import { useEffect, useState } from 'react';
import { clock, dur, ago, ordinal, flagEmoji, COUNTRY } from './util.js';
import { Link, vpath } from './router.jsx';

// Subscribes to the server's live stream (server-sent events). videoId = null for all videos.
export function useLive(videoId) {
  const [snap, setSnap] = useState(null);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    const url = videoId ? `/api/admin/videos/${videoId}/live/stream` : '/api/admin/live/stream';
    const es = new EventSource(url);
    es.onopen = () => setOnline(true);
    es.onerror = () => setOnline(false); // the browser reconnects by itself
    es.onmessage = (e) => { try { setSnap({ ...JSON.parse(e.data), received: Date.now() }); setOnline(true); } catch {} };
    return () => es.close();
  }, [videoId]);
  return { snap, online };
}

// Re-renders a few times a second so playheads move smoothly between server updates.
function useTicker(ms = 250) {
  const [, set] = useState(0);
  useEffect(() => { const id = setInterval(() => set((n) => n + 1), ms); return () => clearInterval(id); }, [ms]);
}
export const livePosition = (v, snap) => {
  const drift = v.state === 'playing' ? ((Date.now() - snap.received) / 1000) * (v.rate || 1) : 0;
  return Math.min(v.duration || Infinity, (v.position || 0) + Math.max(0, drift));
};

const STATE = {
  playing: ['Playing', 'st-play'], paused: ['Paused', 'st-pause'], buffering: ['Buffering…', 'st-buf'],
  ended: ['Finished', 'st-done'], hidden: ['Tab in background', 'st-pause'],
};
const qLabel = (q) => (q >= 2160 ? '4K' : q ? `${q}p` : null);

export function LiveDot({ online }) {
  return <span className={`live-ind ${online ? 'on' : ''}`}><span className="live-dot" />{online ? 'Live' : 'Reconnecting…'}</span>;
}

// The timeline bar: shaded = parts this person has seen in this visit, marker = where they are now.
function Track({ v, pos }) {
  const d = Math.max(1, v.duration);
  return (
    <div className="ltrack" role="img" aria-label={`At ${clock(pos)} of ${clock(d)}, ${Math.round(v.coverage * 100)}% seen`}>
      {(v.watched || []).map(([a, b]) => <span key={a} className="ltrack-seen" style={{ left: `${(a / d) * 100}%`, width: `${((b - a) / d) * 100}%` }} />)}
      <span className={`ltrack-head ${v.state === 'playing' ? 'moving' : ''}`} style={{ left: `${(pos / d) * 100}%` }} />
    </div>
  );
}

export function LiveCard({ v, snap, showVideo }) {
  const pos = livePosition(v, snap);
  const [label, cls] = STATE[v.state] || STATE.paused;
  return (
    <li className="lcard">
      <div className="lcard-top">
        <Link className="vchip" to={vpath({ id: v.videoId }, `/viewers/${v.visitorId}`)}><span className="live-dot" /><code>{v.code}</code>{v.label && <span className="vchip-label">{v.label}</span>}</Link>
        <span className={`state ${cls}`}>{label}</span>
        {qLabel(v.quality) && <span className="pill">{qLabel(v.quality)}</span>}
        {v.rate && v.rate !== 1 && <span className="pill">{v.rate}×</span>}
        {(v.screenshots > 0 || v.downloadFlags > 0) && <span className="tag serious">⚠ {v.screenshots + v.downloadFlags} flag{v.screenshots + v.downloadFlags > 1 ? 's' : ''}</span>}
        <span className="grow" />
        <span className="ltime"><b>{clock(pos)}</b> / {clock(v.duration)}</span>
      </div>
      {showVideo && <Link className="lvideo" to={vpath({ id: v.videoId }, '/live')}>{v.videoTitle}</Link>}
      <Track v={v} pos={pos} />
      <div className="lmeta muted small">
        <span>{Math.round(v.coverage * 100)}% seen</span>
        <span>watched {dur(v.watchTime)}</span>
        {v.replays > 0 && <span>{v.replays} {v.replays === 1 ? 'replay' : 'replays'}</span>}
        <span>{ordinal(v.openIndex)} visit</span>
        <span>on page {dur((Date.now() - v.startedAt) / 1000)}</span>
        <span>{flagEmoji(v.country)} {[v.city, COUNTRY(v.country)].filter(Boolean).join(', ') || 'Unknown'}</span>
        <span>{[v.browser, v.os, v.device !== 'desktop' ? v.device : null].filter(Boolean).join(' · ')}</span>
        <span className="mono">{v.ip}</span>
      </div>
    </li>
  );
}

export function LiveList({ snap, showVideo, empty = 'Nobody is watching right now. Viewers appear here within a second of pressing play.' }) {
  useTicker();
  if (!snap) return <p className="empty pulse">Connecting…</p>;
  if (!snap.live.length) return <p className="empty">{empty}</p>;
  return <ul className="llist">{snap.live.map((v) => <LiveCard key={v.sid} v={v} snap={snap} showVideo={showVideo} />)}</ul>;
}

export function LivePage({ video }) {
  const { snap, online } = useLive(video.id);
  const live = snap?.live || [];
  const playing = live.filter((v) => v.state === 'playing').length;
  return (
    <div className="stack">
      <div className="stats">
        <div className="stat"><span className="stat-label">On the page now</span><span className="stat-value">{live.length}</span><span className="stat-note"><LiveDot online={online} /></span></div>
        <div className="stat"><span className="stat-label">Playing right now</span><span className="stat-value">{playing}</span><span className="stat-note">{live.length - playing} paused or away</span></div>
        <div className="stat"><span className="stat-label">Average progress</span><span className="stat-value">{live.length ? `${Math.round((live.reduce((a, v) => a + v.coverage, 0) / live.length) * 100)}%` : '–'}</span><span className="stat-note">of the video seen so far</span></div>
      </div>
      <section className="card">
        <div className="card-head"><div><h2>Watching now</h2><p className="sub">Updates the moment something happens. Shaded = parts they have seen on this visit, line = where they are now.</p></div></div>
        <LiveList snap={snap} />
      </section>
      <section className="card">
        <div className="card-head"><div><h2>Recently left</h2><p className="sub">Last 15 minutes</p></div></div>
        {snap?.left?.length ? (
          <ul className="recent">
            {snap.left.map((v) => (
              <li key={v.sid}>
                <Link className="vchip" to={vpath({ id: v.videoId }, `/viewers/${v.visitorId}`)}><code>{v.code}</code>{v.label && <span className="vchip-label">{v.label}</span>}</Link>
                <span className="muted small grow">left at {clock(v.position)} · watched {dur(v.watchTime)}{v.completions ? ' · finished' : ''}</span>
                <span className="muted small nowrap">{ago(v.lastSeen)}</span>
              </li>
            ))}
          </ul>
        ) : <p className="empty">Nobody in the last 15 minutes.</p>}
      </section>
    </div>
  );
}
