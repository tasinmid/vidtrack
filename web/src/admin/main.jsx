import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, useApi } from './util.js';
import { Link, useLocation, VideoCtx, vpath } from './router.jsx';
import { Overview, Heatmap, Viewers, ViewerDetail, ActivityLog, Flags } from './pages.jsx';
import { Library, Processing, VideoSettings, CopyLink } from './library.jsx';
import { LivePage, LiveList, LiveDot, useLive } from './live.jsx';
import { TelegramPage } from './telegram.jsx';

const ICONS = {
  videos: 'M4 5h16v14H4zM10 9l5 3-5 3z',
  live: 'M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2zM8.5 15.5a5 5 0 0 1 0-7M15.5 8.5a5 5 0 0 1 0 7M5.6 18.4a9 9 0 0 1 0-12.8M18.4 5.6a9 9 0 0 1 0 12.8',
  telegram: 'M21 4L3 11l6 2 2 6 3-4 5 4z M9 13l8-6',
  overview: 'M3 13h4v8H3zM10 3h4v18h-4zM17 9h4v12h-4z',
  heatmap: 'M3 17l5-6 4 3 4-7 5 5M3 21h18',
  viewers: 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21a7 7 0 0 1 14 0M17 11a3 3 0 1 0 0-6M22 21a6 6 0 0 0-4-5.6',
  flags: 'M5 21V4h11l-1.5 4L16 12H5',
  log: 'M4 6h16M4 12h16M4 18h10',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 3 15H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 9 4.6V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1A1.7 1.7 0 0 0 21 9v0a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 2z',
};
const SECTIONS = [['overview', 'Overview'], ['live', 'Live'], ['heatmap', 'Heatmap'], ['viewers', 'Viewers'], ['flags', 'Flags'], ['log', 'Activity log'], ['settings', 'Settings']];
const RANGES = [['24h', '24 hours'], ['7d', '7 days'], ['30d', '30 days'], ['all', 'All time']];
const Icon = ({ d }) => <svg viewBox="0 0 24 24" aria-hidden="true"><path d={d} /></svg>;

function Login({ onDone }) {
  const [pw, setPw] = useState('');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e) => {
    e.preventDefault();
    setBusy(true); setErr('');
    try { await api('/login', { method: 'POST', body: { password: pw } }); onDone(); }
    catch (x) { setErr(x.message); }
    setBusy(false);
  };
  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <div className="brand"><span className="brand-mark" />Video analytics</div>
        <h1>Sign in</h1>
        <label htmlFor="pw">Admin password</label>
        <input id="pw" type="password" autoFocus value={pw} onChange={(e) => setPw(e.target.value)} />
        {err && <p className="form-error" role="alert">{err}</p>}
        <button className="btn primary" disabled={busy || !pw}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </div>
  );
}

function RangePicker({ range, setRange }) {
  return (
    <div className="seg" role="tablist" aria-label="Time range">
      {RANGES.map(([id, label]) => (
        <button key={id} role="tab" aria-selected={range === id} className={range === id ? 'on' : ''} onClick={() => setRange(id)}>{label}</button>
      ))}
    </div>
  );
}

function VideoArea({ vid, section, param, query, range, setRange, me, onSignOut }) {
  const [poll, setPoll] = useState(0);
  const { data, error, reload } = useApi(`/videos/${vid}`, poll);
  const video = data?.video;
  useEffect(() => { setPoll(video && (video.status === 'processing' || video.stage) ? 3000 : 0); }, [video?.status, !!video?.stage]);
  const sec = SECTIONS.some(([s]) => s === section) ? section : 'overview';

  let page;
  if (!video) page = <div className="loading">{error ? error.message : 'Loading…'}</div>;
  else if (sec === 'settings') page = <VideoSettings key={video.id} video={video} onChange={reload} />;
  else if (video.status !== 'ready') page = <Processing video={video} />;
  else page = {
    overview: <Overview range={range} />,
    live: <LivePage video={video} />,
    heatmap: <Heatmap range={range} seekTo={query.get('t')} />,
    viewers: param ? <ViewerDetail id={param} /> : <Viewers range={range} />,
    flags: <Flags range={range} />,
    log: <ActivityLog range={range} />,
  }[sec];
  const showRange = video?.status === 'ready' && !['settings', 'live'].includes(sec) && !(sec === 'viewers' && param);

  return (
    <VideoCtx.Provider value={video}>
      <div className="shell">
        <aside className="side">
          <div className="brand"><span className="brand-mark" />Video analytics</div>
          <Link className="side-back" to="/admin">← All videos</Link>
          {video && <div className="side-video"><b className="ellipsis">{video.title}</b></div>}
          <nav>
            {SECTIONS.map(([id, label]) => (
              <Link key={id} to={vpath({ id: vid }, id === 'overview' ? '' : `/${id}`)} className={sec === id ? 'on' : ''}><Icon d={ICONS[id]} />{label}</Link>
            ))}
          </nav>
          <div className="side-foot">
            <Link className="side-link" to="/admin/telegram"><Icon d={ICONS.telegram} />Telegram alerts</Link>
            {video?.status === 'ready' && <div className="side-share"><span className="muted small">Share link</span><CopyLink video={video} compact /></div>}
            {!me.demo && <button className="side-link" onClick={onSignOut}>Sign out</button>}
          </div>
        </aside>
        <main className="content">
          <header className="topbar">
            <div className="grow">
              <p className="eyebrow ellipsis">{video?.title}{me.demo && <span className="demo-pill">Demo data</span>}</p>
              <h1>{sec === 'viewers' && param ? 'Viewer' : SECTIONS.find(([s]) => s === sec)[1]}</h1>
            </div>
            {showRange && <RangePicker range={range} setRange={setRange} />}
          </header>
          {page}
        </main>
      </div>
    </VideoCtx.Provider>
  );
}

function App() {
  const [auth, setAuth] = useState(null); // null = checking
  const [me, setMe] = useState(null);
  const [range, setRangeState] = useState(() => { try { return localStorage.getItem('vt_range') || 'all'; } catch { return 'all'; } });
  const setRange = (r) => { setRangeState(r); try { localStorage.setItem('vt_range', r); } catch {} };
  const { path, query } = useLocation();

  const check = () => api('/me').then((m) => { setMe(m); setAuth(true); }).catch(() => setAuth(false));
  useEffect(() => {
    check();
    const out = () => setAuth(false);
    addEventListener('vt-logout', out);
    return () => removeEventListener('vt-logout', out);
  }, []);
  const signOut = () => api('/logout', { method: 'POST' }).finally(() => setAuth(false));

  if (auth === null) return <div className="boot" />;
  if (!auth) return <Login onDone={check} />;

  // /admin/v/:vid/:section/:param
  const parts = path.replace(/^\/admin\/?/, '').split('/').filter(Boolean);
  if (parts[0] === 'v' && parts[1]) {
    return <VideoArea key={parts[1]} vid={parts[1]} section={parts[2] || 'overview'} param={parts[3]} query={query}
      range={range} setRange={setRange} me={me} onSignOut={signOut} />;
  }
  const top = parts[0] || 'videos';
  const TOP = [['videos', 'Videos', '/admin'], ['live', 'Live now', '/admin/live'], ['telegram', 'Telegram', '/admin/telegram']];
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><span className="brand-mark" />Video analytics</div>
        <nav>{TOP.map(([id, label, to]) => <Link key={id} to={to} className={top === id ? 'on' : ''}><Icon d={ICONS[id]} />{label}</Link>)}</nav>
        <div className="side-foot">{!me.demo && <button className="side-link" onClick={signOut}>Sign out</button>}</div>
      </aside>
      <main className="content">
        <header className="topbar">
          <div><p className="eyebrow">Video analytics{me.demo && <span className="demo-pill">Demo data</span>}</p>
            <h1>{top === 'live' ? 'Watching now, all videos' : top === 'telegram' ? 'Telegram alerts' : 'Your videos'}</h1></div>
        </header>
        {top === 'live' ? <GlobalLive /> : top === 'telegram' ? <TelegramPage /> : <Library />}
      </main>
    </div>
  );
}

function GlobalLive() {
  const { snap, online } = useLive(null);
  return (
    <section className="card">
      <div className="card-head"><div><h2>{snap ? `${snap.live.length} on a video page right now` : 'Connecting…'}</h2><p className="sub">Across every video.</p></div><LiveDot online={online} /></div>
      <LiveList snap={snap} showVideo />
    </section>
  );
}

createRoot(document.getElementById('root')).render(<StrictMode><App /></StrictMode>);
