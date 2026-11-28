import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import Hls from 'hls.js/light';
import { api, useApi, clock, dur, ago, nf, bytes, dateTime, thumbFor } from './util.js';
import { Link, navigate, vpath, shareUrl } from './router.jsx';

// ---------------------------------------------------------------- share link

export function CopyLink({ video, compact }) {
  const [copied, setCopied] = useState(false);
  const url = shareUrl(video);
  const copy = async (e) => {
    e.stopPropagation();
    try { await navigator.clipboard.writeText(url); } catch {
      const t = document.createElement('textarea'); t.value = url; document.body.append(t); t.select(); document.execCommand('copy'); t.remove();
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 1600);
  };
  if (!video.published) return <span className="link-off">Link turned off</span>;
  return (
    <div className={`copylink ${compact ? 'compact' : ''}`} onClick={(e) => e.stopPropagation()}>
      <input readOnly value={url} onFocus={(e) => e.target.select()} aria-label="Share link" />
      <button className="btn" onClick={copy}>{copied ? 'Copied ✓' : 'Copy'}</button>
      {!compact && <a className="btn" href={url} target="_blank" rel="noreferrer">Open ↗</a>}
    </div>
  );
}

// ---------------------------------------------------------------- upload

function Uploader({ onDone }) {
  const [uploads, setUploads] = useState([]); // { name, size, loaded, error, done }
  const [over, setOver] = useState(false);
  const input = useRef(null);

  const send = (file) => new Promise((resolve) => {
    const entry = { key: `${file.name}-${Date.now()}`, name: file.name, size: file.size, loaded: 0 };
    setUploads((u) => [...u, entry]);
    const patch = (p) => setUploads((u) => u.map((x) => (x.key === entry.key ? { ...x, ...p } : x)));
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/admin/videos');
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name));
    xhr.upload.onprogress = (e) => patch({ loaded: e.loaded });
    xhr.onload = () => {
      let body = {};
      try { body = JSON.parse(xhr.responseText); } catch {}
      if (xhr.status >= 200 && xhr.status < 300) { patch({ done: true, loaded: file.size }); onDone(); setTimeout(() => setUploads((u) => u.filter((x) => x.key !== entry.key)), 1500); }
      else patch({ error: body.error || `Upload failed (${xhr.status})` });
      resolve();
    };
    xhr.onerror = () => { patch({ error: 'Upload failed. Check your connection.' }); resolve(); };
    xhr.send(file);
  });
  const take = async (files) => { for (const f of files) await send(f); };

  return (
    <div className="stack-sm">
      <div className={`dropzone ${over ? 'over' : ''}`} onClick={() => input.current.click()}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); take([...e.dataTransfer.files]); }}>
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3" /></svg>
        <div><b>Upload a video</b><span className="muted small block">Drop a file here or click to choose. MP4, MOV, MKV, WebM…</span></div>
        <input ref={input} type="file" accept="video/*" multiple hidden onChange={(e) => { take([...e.target.files]); e.target.value = ''; }} />
      </div>
      {uploads.map((u) => (
        <div key={u.key} className="upload-row">
          <span className="grow ellipsis">{u.name} <span className="muted small">{bytes(u.size)}</span></span>
          {u.error ? <span className="form-error">{u.error}</span> : (
            <>
              <span className="progress"><i style={{ width: `${(u.loaded / (u.size || 1)) * 100}%` }} /></span>
              <span className="small nowrap">{u.done ? 'Uploaded' : `${Math.round((u.loaded / (u.size || 1)) * 100)}%`}</span>
            </>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- library

function StatusBadge({ v }) {
  if (v.status === 'processing') return <span className="badge" title={v.stage || ''}>Processing {Math.round(v.progress * 100)}%</span>;
  if (v.status === 'failed') return <span className="badge bad">Failed</span>;
  if (!v.published) return <span className="badge">Link off</span>;
  return <span className="badge ok">Live</span>;
}

export function Library() {
  const { data, error, reload } = useApi('/videos', 3000);
  if (!data) return <div className="loading">{error ? error.message : 'Loading…'}</div>;
  const videos = data.videos;
  return (
    <div className="stack">
      <Uploader onDone={reload} />
      {!videos.length && <p className="empty center">No videos yet. Upload one to get a share link.</p>}
      <div className="vgrid">
        {videos.map((v) => {
          const st = v.stats;
          const thumb = v.status === 'ready' ? thumbFor(Math.min(v.duration * 0.3, 20), v) : null;
          return (
            <article key={v.id} className="vcard" onClick={() => navigate(vpath(v))}>
              <div className="vcard-thumb">
                {thumb ? <img src={thumb} alt="" /> : <div className="vcard-ph">{v.status === 'failed' ? '!' : <span className="pulse">Processing…</span>}</div>}
                {v.status === 'ready' && <span className="dur">{clock(v.duration)}</span>}
                {st?.live > 0 && <span className="live-chip"><span className="live-dot" />{st.live} watching</span>}
              </div>
              <div className="vcard-body">
                <div className="vcard-title"><Link to={vpath(v)} onClick={(e) => e.stopPropagation()}>{v.title}</Link><StatusBadge v={v} /></div>
                {v.status === 'processing' && <><span className="progress"><i style={{ width: `${v.progress * 100}%` }} /></span><span className="muted small">{v.stage || 'Waiting…'}</span></>}
                {v.status === 'failed' && <p className="form-error small">{v.error}</p>}
                <div className="vcard-stats">
                  <span><b>{nf.format(st?.viewers || 0)}</b> viewers</span>
                  <span><b>{nf.format(st?.opens || 0)}</b> opens</span>
                  <span><b>{dur(st?.watchTime || 0)}</b> watched</span>
                  {st?.flags > 0 && <span className="flagcount"><b>{st.flags}</b> flags</span>}
                </div>
                <p className="muted small">{st?.lastOpen ? `Last opened ${ago(st.lastOpen)}` : 'Not opened yet'} · added {ago(v.createdAt)}</p>
                {v.status === 'ready' && <CopyLink video={v} compact />}
              </div>
            </article>
          );
        })}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- processing placeholder

export function Processing({ video }) {
  if (video.status === 'failed') {
    return (
      <div className="card center-card">
        <h2>This video couldn't be processed</h2>
        <p className="form-error">{video.error}</p>
        <p className="muted">Delete it in Settings and try uploading again, ideally as an MP4.</p>
        <Link className="btn" to={vpath(video, '/settings')}>Settings</Link>
      </div>
    );
  }
  return (
    <div className="card center-card">
      <h2>Preparing the video…</h2>
      <p className="muted">{video.stage || 'Starting…'}. Each quality (4K down to 180p) is made one after another, so big 4K videos can take a while.
        You can leave this page; it keeps going on the server.</p>
      <span className="progress big"><i style={{ width: `${video.progress * 100}%` }} /></span>
      <b>{Math.round(video.progress * 100)}%</b>
    </div>
  );
}

// ---------------------------------------------------------------- admin preview player (never tracked)

export const AdminPlayer = forwardRef(function AdminPlayer({ video }, ref) {
  const el = useRef(null);
  useEffect(() => {
    const src = `/api/admin/videos/${video.id}/play/index.m3u8`;
    if (Hls.isSupported()) {
      const h = new Hls({ maxBufferLength: 30 });
      h.loadSource(src);
      h.attachMedia(el.current);
      return () => h.destroy();
    }
    el.current.src = src;
  }, [video.id]);
  useImperativeHandle(ref, () => ({
    seek(t, { scroll = true } = {}) {
      const v = el.current;
      if (!v) return;
      const go = () => { v.currentTime = t; v.play().catch(() => {}); };
      if (v.readyState >= 1) go(); else v.addEventListener('loadedmetadata', go, { once: true });
      if (scroll) v.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    },
  }));
  return <video ref={el} className="admin-video" controls playsInline preload="metadata" />;
});

// ---------------------------------------------------------------- settings

export function VideoSettings({ video, onChange }) {
  const [title, setTitle] = useState(video.title);
  const [desc, setDesc] = useState(video.description);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirmLink, setConfirmLink] = useState(false);
  const [del, setDel] = useState('');
  const save = async (body) => {
    setBusy(true);
    try { await api(`/videos/${video.id}`, { method: 'PATCH', body }); await onChange(); } finally { setBusy(false); }
  };
  const dirty = title !== video.title || desc !== video.description;

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head"><div><h2>Share link</h2><p className="sub">Anyone with this link can watch. Only people who open it are counted.</p></div></div>
        {video.status === 'ready' ? (
          <div className="stack-sm">
            <CopyLink video={video} />
            <div className="row-actions">
              <label className="switch">
                <input type="checkbox" checked={video.published} disabled={busy} onChange={(e) => save({ published: e.target.checked })} />
                <span>{video.published ? 'Link is on — people can watch' : 'Link is off — the link shows “not available”'}</span>
              </label>
              {!confirmLink ? (
                <button className="btn" onClick={() => setConfirmLink(true)}>Replace link…</button>
              ) : (
                <span className="confirm">
                  The current link will stop working for everyone.
                  <button className="btn danger" disabled={busy} onClick={async () => { await save({ newLink: true }); setConfirmLink(false); }}>Replace link</button>
                  <button className="btn" onClick={() => setConfirmLink(false)}>Cancel</button>
                </span>
              )}
            </div>
          </div>
        ) : <p className="muted">The link appears once the video is ready.</p>}
      </section>

      <section className="card">
        <div className="card-head"><div><h2>Details</h2><p className="sub">Shown under the video on the share page.</p></div></div>
        <div className="form">
          <label htmlFor="vt-title">Title</label>
          <input id="vt-title" value={title} onChange={(e) => { setTitle(e.target.value); setSaved(false); }} />
          <label htmlFor="vt-desc">Description</label>
          <textarea id="vt-desc" rows={4} value={desc} onChange={(e) => { setDesc(e.target.value); setSaved(false); }} />
          <div className="row-actions">
            <button className="btn primary" disabled={!dirty || busy} onClick={async () => { await save({ title, description: desc }); setSaved(true); }}>Save</button>
            {saved && !dirty && <span className="muted small">Saved</span>}
          </div>
        </div>
        <dl className="facts two">
          <dt>Original file</dt><dd>{video.sourceName} {video.sourceSize ? `(${bytes(video.sourceSize)})` : ''}</dd>
          <dt>Length</dt><dd>{clock(video.duration)}</dd>
          <dt>Added</dt><dd>{dateTime(video.createdAt)}</dd>
        </dl>
      </section>

      <section className="card">
        <div className="card-head"><div><h2>Telegram alerts for this video</h2><p className="sub">Turn off to mute this video only. <Link to="/admin/telegram">Telegram settings</Link></p></div></div>
        <label className="switch">
          <input type="checkbox" checked={video.notify} disabled={busy} onChange={(e) => save({ notify: e.target.checked })} />
          <span>{video.notify ? 'Alerts on' : 'Muted'}</span>
        </label>
        {video.renditions?.length > 0 && <p className="muted small">Qualities available to viewers: {video.renditions.map((h) => (h >= 2160 ? '4K' : `${h}p`)).join(', ')}</p>}
      </section>

      <section className="card danger-zone">
        <div className="card-head"><div><h2>Delete video</h2><p className="sub">Removes the video file, its link, and all of its viewer data. This can't be undone.</p></div></div>
        <div className="form">
          <label htmlFor="vt-del">Type <b>delete</b> to confirm</label>
          <div className="row-actions">
            <input id="vt-del" value={del} onChange={(e) => setDel(e.target.value)} placeholder="delete" />
            <button className="btn danger" disabled={del.trim().toLowerCase() !== 'delete' || busy}
              onClick={async () => { setBusy(true); await api(`/videos/${video.id}`, { method: 'DELETE' }); navigate('/admin'); }}>Delete forever</button>
          </div>
        </div>
      </section>
    </div>
  );
}
