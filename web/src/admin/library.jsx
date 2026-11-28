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

const PARALLEL = 4;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = {
  get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  del: (k) => { try { localStorage.removeItem(k); } catch {} },
};

// Sends the file in 8 MB pieces, 4 at a time, retrying failed pieces. Choosing the same file again
// after a failure (or after closing the tab) continues from the pieces the server already has.
async function uploadFile(file, onProgress) {
  const key = `vt_up:${file.name}:${file.size}:${file.lastModified}`;
  let info = null;
  const saved = store.get(key);
  if (saved) info = await api(`/uploads/${saved}`).catch(() => null);
  if (!info) {
    info = await api('/uploads', { method: 'POST', body: { name: file.name, size: file.size } });
    store.set(key, info.uploadId);
  }
  const { uploadId, chunkSize } = info;
  const count = Math.ceil(file.size / chunkSize);
  const size = (i) => Math.min(chunkSize, file.size - i * chunkSize);
  const done = new Set(info.received);
  const inflight = new Map();
  const report = () => {
    let bytes = 0;
    for (const i of done) bytes += size(i);
    for (const v of inflight.values()) bytes += v;
    onProgress(bytes, done.size > 0 && info.received.length > 0);
  };
  report();
  const put = (i) => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/admin/uploads/${uploadId}/${i}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (e) => { inflight.set(i, e.loaded); report(); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`HTTP ${xhr.status}`)));
    xhr.onerror = () => reject(new Error('network'));
    xhr.send(file.slice(i * chunkSize, i * chunkSize + size(i)));
  });
  const todo = [...Array(count).keys()].filter((i) => !done.has(i));
  let next = 0, failed = null;
  const worker = async () => {
    while (next < todo.length && !failed) {
      const i = todo[next++];
      for (let attempt = 0; ; attempt++) {
        try { await put(i); done.add(i); inflight.delete(i); report(); break; } catch (e) {
          inflight.delete(i);
          if (e.message === 'HTTP 404') { store.del(key); failed = new Error('The server forgot this upload. Choose the file again to start over.'); return; }
          if (attempt >= 6) { failed = new Error('Upload paused because the connection keeps failing. Choose the same file again to continue where it stopped.'); return; }
          await sleep(1000 * 2 ** Math.min(attempt, 4));
        }
      }
    }
  };
  await Promise.all(Array.from({ length: PARALLEL }, worker));
  if (failed) throw failed;
  const r = await api(`/uploads/${uploadId}/complete`, { method: 'POST', body: {} });
  store.del(key);
  return r.video;
}

const rate = (bps) => (bps > 1048576 ? `${(bps / 1048576).toFixed(1)} MB/s` : `${Math.round(bps / 1024)} KB/s`);
const eta = (s) => (!isFinite(s) || s <= 0 ? '' : s < 60 ? `${Math.ceil(s)}s left` : s < 3600 ? `${Math.ceil(s / 60)} min left` : `${(s / 3600).toFixed(1)} h left`);

function Uploader({ onDone }) {
  const [uploads, setUploads] = useState([]); // { key, name, size, loaded, speed, error, done, phase, file }
  const [over, setOver] = useState(false);
  const input = useRef(null);

  const send = async (file) => {
    const key = `${file.name}-${file.size}-${file.lastModified}`;
    setUploads((u) => [...u.filter((x) => x.key !== key), { key, name: file.name, size: file.size, loaded: 0, speed: 0, file, phase: 'Starting…' }]);
    const patch = (p) => setUploads((u) => u.map((x) => (x.key === key ? { ...x, ...p } : x)));
    const samples = [];
    try {
      await uploadFile(file, (loaded, resumed) => {
        const now = Date.now();
        samples.push([now, loaded]);
        while (samples.length > 2 && now - samples[0][0] > 8000) samples.shift();
        const [t0, b0] = samples[0];
        const speed = now - t0 > 500 ? ((loaded - b0) * 1000) / (now - t0) : 0;
        patch({ loaded, speed, phase: resumed ? 'Continuing' : 'Uploading' });
      });
      patch({ done: true, loaded: file.size, phase: 'Uploaded — processing started' });
      onDone();
      setTimeout(() => setUploads((u) => u.filter((x) => x.key !== key)), 2500);
    } catch (e) {
      patch({ error: e.message });
    }
  };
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
          {u.error ? (
            <>
              <span className="form-error small">{u.error}</span>
              <button className="btn" onClick={() => send(u.file)}>Continue</button>
            </>
          ) : (
            <>
              <span className="progress"><i style={{ width: `${(u.loaded / (u.size || 1)) * 100}%` }} /></span>
              <span className="small nowrap">{u.done ? u.phase : `${Math.round((u.loaded / (u.size || 1)) * 100)}%`}</span>
              {!u.done && u.speed > 0 && <span className="muted small nowrap">{rate(u.speed)} · {eta((u.size - u.loaded) / u.speed)}</span>}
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
  if (v.stage) return <span className="badge ok" title={v.stage}>Live · adding qualities {Math.round(v.progress * 100)}%</span>;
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
                {(v.status === 'processing' || v.stage) && <><span className="progress"><i style={{ width: `${v.progress * 100}%` }} /></span>
                  <span className="muted small">{v.status === 'processing' ? `${v.stage || 'Waiting…'} — playable in a moment` : `Already playable. ${v.stage}`}</span></>}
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
      <p className="muted">{video.stage || 'Starting…'}. The video becomes playable as soon as the first quality is ready
        (usually within a minute or two); sharper versions are added in the background. You can leave this page.</p>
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
      </section>

      <section className="card">
        <div className="card-head"><div><h2>Video processing</h2>
          <p className="sub">{video.renditions?.length ? `Qualities available to viewers: ${video.renditions.map((h) => (h >= 2160 ? '4K' : `${h}p`)).join(', ')}.` : 'No qualities ready yet.'}
            {video.stage && ` Working on: ${video.stage}.`}</p></div></div>
        {video.error && video.status === 'ready' && <p className="form-error small">{video.error}</p>}
        <div className="row-actions">
          <button className="btn" disabled={busy || video.status === 'processing'} onClick={async () => {
            setBusy(true);
            try { await api(`/videos/${video.id}/reprocess`, { method: 'POST' }); await onChange(); } finally { setBusy(false); }
          }}>Process again</button>
          <span className="muted small">Rebuilds every quality from the original file. Use it for videos uploaded before the faster processing; the link and stats stay.</span>
        </div>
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
