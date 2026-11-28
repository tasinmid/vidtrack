import { useEffect, useMemo, useRef, useState } from 'react';
import {
  useApi, api, compact, nf, pct, clock, dur, dateTime, timeOnly, ago, ordinal, COUNTRY, flagEmoji,
  thumbFor, describe, severity, FLAG_TYPES, TYPE_LABEL,
} from './util.js';
import { ColumnChart, TimelineChart, BarList, PunchCard, HeatStrip, Meter } from './charts.jsx';
import { Link, navigate, useVideo, vpath } from './router.jsx';
import { AdminPlayer } from './library.jsx';

// A video timestamp that opens the heatmap page and plays from that moment in the preview player.
function At({ t }) {
  const video = useVideo();
  if (t == null) return null;
  return <Link className="at" to={vpath(video, `/heatmap?t=${Math.floor(t)}`)} title="Play this moment">{clock(t)}</Link>;
}

// ---------------------------------------------------------------- shared bits

function Card({ title, sub, action, children, className = '' }) {
  return (
    <section className={`card ${className}`}>
      {(title || action) && (
        <div className="card-head">
          <div>{title && <h2>{title}</h2>}{sub && <p className="sub">{sub}</p>}</div>
          {action}
        </div>
      )}
      {children}
    </section>
  );
}

function Stat({ label, value, note, status }) {
  return (
    <div className={`stat ${status ? 'has-status' : ''}`}>
      <span className="stat-label">{label}</span>
      <span className="stat-value">{value}</span>
      {note && <span className={`stat-note ${status || ''}`}>{status && <StatusIcon s={status} />}{note}</span>}
    </div>
  );
}

const STATUS_ICON = {
  critical: 'M12 3l10 18H2zM12 10v5M12 18v.5',
  serious: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 7v6M12 16v.5',
  warning: 'M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20zM12 7v6M12 16v.5',
  good: 'M5 12l4 4 10-10',
};
function StatusIcon({ s }) {
  return <svg className={`sicon ${s}`} viewBox="0 0 24 24" aria-hidden="true"><path d={STATUS_ICON[s]} /></svg>;
}
function Tag({ type }) {
  const s = severity(type);
  return <span className={`tag ${s || ''}`}>{s && <StatusIcon s={s} />}{TYPE_LABEL[type] || type}</span>;
}

function Place({ s }) {
  if (!s.country) return <span className="muted">Unknown location</span>;
  return <span>{flagEmoji(s.country)} {s.city ? `${s.city}, ` : ''}{COUNTRY(s.country)}</span>;
}
const deviceText = (s) => [s.browser || s.browser_name, s.os, s.device && s.device !== 'desktop' ? s.device : s.device_type && s.device_type !== 'desktop' ? s.device_type : null].filter(Boolean).join(' · ');

function ViewerChip({ code, label, id, live }) {
  const video = useVideo();
  return (
    <Link className="vchip" to={vpath(video, `/viewers/${id}`)} onClick={(e) => e.stopPropagation()}>
      {live && <span className="live-dot" title="Watching now" />}
      <code>{code}</code>{label && <span className="vchip-label">{label}</span>}
    </Link>
  );
}

function Loading({ error }) {
  return <div className="loading">{error ? <p className="form-error">{error.message}</p> : <span className="pulse">Loading…</span>}</div>;
}

// ---------------------------------------------------------------- overview

export function Overview({ range }) {
  const video = useVideo();
  const { data, error } = useApi(`/videos/${video.id}/overview?range=${range}`, 10000);
  const heat = useApi(`/videos/${video.id}/heatmap?range=${range}`, 30000).data;
  if (!data) return <Loading error={error} />;
  const k = data.kpis;
  const step = data.series.step;
  const fmtX = (t, long) => {
    const d = new Date(t);
    if (step === 'hour') return long ? d.toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' }) : d.toLocaleTimeString([], { hour: '2-digit' });
    return d.toLocaleDateString([], long ? { weekday: 'short', day: 'numeric', month: 'short' } : { day: 'numeric', month: 'short' });
  };
  const flags = k.screenshots + k.downloadFlags;

  return (
    <div className="stack">
      <div className="hero-row">
        <Card className="hero">
          <span className="stat-label">Estimated people who watched</span>
          <span className="hero-value">{nf.format(k.people)}</span>
          <p className="sub">
            {nf.format(k.viewers)} {k.viewers === 1 ? 'browser' : 'browsers'} pressed play, from {nf.format(k.ips)} IP {k.ips === 1 ? 'address' : 'addresses'}.
            Browsers on the same device and network are merged into one person.
          </p>
        </Card>
        <Card title="Watching right now" sub={k.liveNow ? `${k.liveNow} on the page` : 'Nobody is on the page'} className="live-card">
          {data.live.length ? (
            <ul className="live-list">
              {data.live.map((l) => (
                <li key={l.sid}>
                  <ViewerChip {...l} id={l.visitorId} live />
                  <span className="muted">{l.playing ? '▶' : '❚❚'} {clock(l.position)}</span>
                  <span className="muted small">{flagEmoji(l.country)} {deviceText(l)}</span>
                </li>
              ))}
            </ul>
          ) : <p className="empty">Live viewers show up here within a few seconds.</p>}
        </Card>
      </div>

      <div className="stats">
        <Stat label="Page opens" value={compact(k.opens)} note={`${compact(k.visitors)} different browsers`} />
        <Stat label="Plays" value={compact(k.plays)} note={`+ ${compact(k.replays)} ${k.replays === 1 ? 'replay' : 'replays'}`} />
        <Stat label="Total watch time" value={dur(k.watchTime)} note={`${dur(k.avgWatchPerViewer)} per viewer`} />
        <Stat label="Average watched" value={pct(k.avgCoverage)} note={`${pct(k.completionRate)} reached the end`} />
        <Stat label="Possible screenshots" value={compact(k.screenshots)} note={k.screenshots ? 'See Flags' : 'None detected'} status={k.screenshots ? 'serious' : 'good'} />
        <Stat label="Download attempts" value={compact(k.downloadFlags)} note={k.downloadFlags ? 'Blocked — see Flags' : 'None'} status={k.downloadFlags ? 'critical' : 'good'} />
      </div>

      {heat && heat.views.some(Boolean) && (
        <Card title="Which parts get watched" sub="Darker = watched more often. Open the heatmap for replays and thumbnails." action={<Link className="btn" to={vpath(video, '/heatmap')}>Open heatmap</Link>}>
          <HeatStrip values={heat.views} duration={heat.duration} />
        </Card>
      )}

      <Card title={`Opens per ${step}`} sub="How many times the page was opened">
        <ColumnChart label="Opens over time" formatX={fmtX}
          points={data.series.points.map((p) => ({ t: p.t, value: p.opens, rows: [['Opens', p.opens], ['Different viewers', p.visitors]] }))} />
      </Card>

      <div className="grid-3">
        <Card title="Countries" sub="Viewers by country"><BarList rows={data.breakdowns.country.map((r) => ({ ...r, name: COUNTRY(r.name) || r.name, icon: <span className="flag">{flagEmoji(r.name)}</span> }))} /></Card>
        <Card title="Cities"><BarList rows={data.breakdowns.city} /></Card>
        <Card title="Came from"><BarList rows={data.breakdowns.referrer} /></Card>
        <Card title="Devices"><BarList rows={data.breakdowns.device.map((r) => ({ ...r, name: r.name[0].toUpperCase() + r.name.slice(1) }))} /></Card>
        <Card title="Browsers"><BarList rows={data.breakdowns.browser} /></Card>
        <Card title="Operating systems"><BarList rows={data.breakdowns.os} /></Card>
      </div>

      <div className="grid-2">
        <Card title="When people open it" sub="Weekday and hour, in the server's time zone"><PunchCard grid={data.punch} /></Card>
        <Card title="Latest opens" action={<Link className="btn" to={vpath(video, '/viewers')}>All viewers</Link>}>
          <ul className="recent">
            {data.recent.map((r) => (
              <li key={r.sid}>
                <ViewerChip {...r} id={r.visitorId} />
                <span className="pill">{ordinal(r.openIndex)} open</span>
                <span className="muted small grow">{[`${flagEmoji(r.country)} ${r.city || COUNTRY(r.country) || ''}`.trim(), deviceText(r)].filter(Boolean).join(' · ')}</span>
                <span className="muted small nowrap">{ago(r.at)}</span>
              </li>
            ))}
            {!data.recent.length && <p className="empty">Nobody has opened the video yet. Share the link to the player.</p>}
          </ul>
        </Card>
      </div>
      {flags > 0 && <p className="muted small">Screenshot detection is a hint, not proof: browsers don't report screenshots, so some will be missed and some flags may be innocent.</p>}
    </div>
  );
}

// ---------------------------------------------------------------- heatmap

export function Heatmap({ range, seekTo }) {
  const video = useVideo();
  const meta = video;
  const { data, error } = useApi(`/videos/${video.id}/heatmap?range=${range}`, 30000);
  const [mode, setMode] = useState('views');
  const player = useRef(null);
  const seek = (t) => player.current?.seek(t);
  useEffect(() => { if (seekTo != null && seekTo !== '') setTimeout(() => player.current?.seek(Number(seekTo)), 50); }, [seekTo]);
  const retention = useMemo(() => (data ? data.visitors.map((v) => (data.starters ? v / data.starters : 0)) : []), [data]);
  const playerCard = (
    <section className="card player-card">
      <div className="card-head"><div><h2>Preview</h2><p className="sub">Your own playback here is never counted.</p></div></div>
      <AdminPlayer ref={player} video={video} />
    </section>
  );
  if (!data) return <div className="heat-layout"><Loading error={error} />{playerCard}</div>;
  const top = data.mostReplayed[0];
  const peakView = data.mostViewed[0];
  const empty = !data.views.some(Boolean);
  const avgRetention = retention.length ? retention.reduce((a, b) => a + b, 0) / retention.length : 0;
  const dropAt = (() => {
    let worst = { at: 0, drop: 0 };
    const w = Math.max(2, Math.round(retention.length / 50));
    for (let i = w; i < retention.length; i++) {
      const d = retention[i - w] - retention[i];
      if (d > worst.drop) worst = { at: i - w, drop: d };
    }
    return worst;
  })();

  return (
    <div className="heat-layout">
    <div className="stack">
      <div className="stats">
        <Stat label="Viewers who pressed play" value={compact(data.starters)} />
        <Stat label="Most replayed part" value={top ? `${clock(top.start)}–${clock(top.end)}` : '–'} note={top ? `replayed up to ${nf.format(top.peakValue)} times` : 'No replays yet'} />
        <Stat label="Most watched moment" value={peakView ? clock(peakView.peak) : '–'} note={peakView ? `watched ${nf.format(peakView.peakValue)} times` : ''} />
        <Stat label="Average viewer saw" value={pct(avgRetention)} note={dropAt.drop > 0.05 ? `biggest drop-off near ${clock(dropAt.at)}` : 'of the video'} />
      </div>

      <Card title="Across the video"
        sub={mode === 'views' ? 'How many times each moment was watched, and how many were replays. Hover to see the frame, click to play from there.' : 'Share of viewers who watched each moment at least once. Click to play from there.'}
        action={
          <div className="seg small">
            <button className={mode === 'views' ? 'on' : ''} onClick={() => setMode('views')}>Views & replays</button>
            <button className={mode === 'ret' ? 'on' : ''} onClick={() => setMode('ret')}>Audience retention</button>
          </div>
        }>
        {empty ? <p className="empty">Nothing watched yet. The heatmap fills in as people play the video.</p> : mode === 'views' ? (
          <TimelineChart duration={data.duration} meta={meta} onSeek={seek}
            series={[{ key: 'v', name: 'Times watched', values: data.views, cls: 's1' }, { key: 'r', name: 'Replays', values: data.replays, cls: 's2' }]}
            extra={{ 'Different viewers': data.visitors }}
            bands={data.mostReplayed.slice(0, 1).map((b) => ({ ...b, label: 'Most replayed' }))} />
        ) : (
          <TimelineChart duration={data.duration} meta={meta} onSeek={seek} yMax={1} yFormat={(v) => pct(v)}
            series={[{ key: 'ret', name: 'Still watching', values: retention, cls: 's1' }]} extra={{ 'Viewers': data.visitors }} />
        )}
      </Card>

      <div className="grid-2">
        <Card title="Most replayed parts" sub="Stretches people rewound to watch again, most replayed first">
          <Moments list={data.mostReplayed} meta={meta} verb="replayed" onSeek={seek} />
        </Card>
        <Card title="Most watched parts" sub="Where views pile up, replays included">
          <Moments list={data.mostViewed} meta={meta} verb="watched" onSeek={seek} />
        </Card>
      </div>
    </div>
    {playerCard}
    </div>
  );
}

function Moments({ list, meta, verb, onSeek }) {
  if (!list.length) return <p className="empty">Nothing yet.</p>;
  return (
    <ol className="moments">
      {list.map((m, i) => (
        <li key={m.start}>
          <button className="moment" onClick={() => onSeek(m.start)} title={`Play from ${clock(m.start)}`}>
            <span className="rank">{i + 1}</span>
            <span className="moment-thumb">
              {thumbFor(m.peak, meta) ? <img src={thumbFor(m.peak, meta)} alt="" /> : <span className="thumb-ph" />}
              <span className="play-badge">▶</span>
            </span>
            <span className="moment-text">
              <b>{clock(m.start)} – {clock(m.end)}</b>
              <span className="muted small">{verb} up to {nf.format(m.peakValue)} times (peak at {clock(m.peak)}) · by {m.viewers} {m.viewers === 1 ? 'viewer' : 'viewers'}</span>
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

// ---------------------------------------------------------------- viewers list

const SORTS = {
  recent: ['Last seen', (a, b) => b.lastSeen - a.lastSeen],
  watch: ['Most watched', (a, b) => b.watchTime - a.watchTime],
  opens: ['Most opens', (a, b) => b.opens - a.opens],
  replays: ['Most replays', (a, b) => b.replays - a.replays],
  flags: ['Most flags', (a, b) => b.screenshots + b.downloadFlags - (a.screenshots + a.downloadFlags)],
};

export function Viewers({ range }) {
  const video = useVideo();
  const { data, error } = useApi(`/videos/${video.id}/viewers?range=${range}`, 15000);
  const [q, setQ] = useState('');
  const [sort, setSort] = useState('recent');
  if (!data) return <Loading error={error} />;
  const needle = q.trim().toLowerCase();
  const rows = data.viewers
    .filter((v) => !needle || [v.code, v.label, ...v.ips, ...v.places, ...v.devices].some((x) => x && x.toLowerCase().includes(needle)))
    .sort(SORTS[sort][1]);
  const people = new Set(data.viewers.map((v) => v.person)).size;

  return (
    <div className="stack">
      <Card title={`${nf.format(data.viewers.length)} browsers · about ${nf.format(people)} people`}
        sub="Each browser gets a code, which is also shown in its video watermark. Click a row for the full history."
        action={
          <div className="toolbar">
            <input className="search" placeholder="Search code, name, IP, place…" value={q} onChange={(e) => setQ(e.target.value)} />
            <select value={sort} onChange={(e) => setSort(e.target.value)} aria-label="Sort">
              {Object.entries(SORTS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </div>
        }>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Viewer</th><th className="num">Opens</th><th className="num">Watched</th><th>Coverage</th><th className="num">Replays</th>
                <th>Flags</th><th>Location</th><th>Device</th><th>IP</th><th>Last seen</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((v) => (
                <tr key={v.id} onClick={() => navigate(vpath(video, `/viewers/${v.id}`))} className="click">
                  <td>
                    <ViewerChip {...v} />
                    {v.sameAs.length > 0 && <span className="muted small block">same person as {v.sameAs.join(', ')}?</span>}
                  </td>
                  <td className="num">{v.opens}{v.totalOpens > v.opens && <span className="muted small"> / {v.totalOpens}</span>}</td>
                  <td className="num">{dur(v.watchTime)}</td>
                  <td><Meter value={v.coverage} /> <span className="small">{pct(v.coverage)}</span></td>
                  <td className="num">{v.replays}</td>
                  <td>
                    {v.screenshots > 0 && <span className="tag serious"><StatusIcon s="serious" />{v.screenshots} screenshot{v.screenshots > 1 ? 's' : ''}</span>}
                    {v.downloadFlags > 0 && <span className="tag critical"><StatusIcon s="critical" />{v.downloadFlags} download</span>}
                    {!v.screenshots && !v.downloadFlags && <span className="muted">—</span>}
                  </td>
                  <td className="nowrap">{v.places[0] || <span className="muted">Unknown</span>}{v.places.length > 1 && <span className="muted small"> +{v.places.length - 1}</span>}</td>
                  <td className="nowrap">{v.devices[0]}{v.devices.length > 1 && <span className="muted small"> +{v.devices.length - 1}</span>}</td>
                  <td className="mono nowrap">{v.ips[0]}{v.ips.length > 1 && <span className="muted small"> +{v.ips.length - 1}</span>}</td>
                  <td className="nowrap">{v.live ? <span className="live-text"><span className="live-dot" />Now</span> : ago(v.lastSeen)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <p className="empty">{data.viewers.length ? 'No viewers match.' : 'No viewers in this time range yet.'}</p>}
        </div>
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- one viewer

export function ViewerDetail({ id }) {
  const video = useVideo();
  const { data, error, reload } = useApi(`/videos/${video.id}/viewers/${id}`, 15000);
  const [open, setOpen] = useState(null);
  const [label, setLabel] = useState(null);
  const meta = video;
  if (!data) return <Loading error={error} />;
  const v = data.visitor;
  const ss = data.sessions;
  const cur = ss.filter((s) => s.video_id === data.videoId);
  const sum = (k) => cur.reduce((a, s) => a + s[k], 0);
  const live = ss.some((s) => s.last_seen_at > Date.now() - 35000);
  const coverage = data.views.filter(Boolean).length / Math.max(1, data.views.length);
  const evBySession = groupBySession(data.events);
  const saveLabel = async () => { await api(`/videos/${video.id}/viewers/${id}`, { method: 'PATCH', body: { label: label ?? '' } }); setLabel(null); reload(); };
  const ips = [...new Set(ss.map((s) => s.ip))];
  const latest = ss[ss.length - 1];

  return (
    <div className="stack">
      <Link to={vpath(video, '/viewers')} className="back">← All viewers</Link>
      <Card>
        <div className="vhead">
          <div className="vcode"><code>{v.code}</code>{live && <span className="live-text"><span className="live-dot" />Watching now</span>}</div>
          <div className="vlabel">
            <input placeholder="Add a name, e.g. “Rafi’s phone”" value={label ?? v.label ?? ''} onChange={(e) => setLabel(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && saveLabel()} />
            {label !== null && <button className="btn primary" onClick={saveLabel}>Save</button>}
          </div>
          <p className="sub">
            First opened {dateTime(v.first_seen)} · last seen {ago(v.last_seen)}
            {latest && <> · <Place s={latest} /> · {deviceText(latest)}</>}
          </p>
          {data.sameAs.length > 0 && (
            <p className="sub">Probably the same person as {data.sameAs.map((o) => <ViewerChip key={o.id} {...o} />)} (same device and IP)</p>
          )}
        </div>
      </Card>

      <div className="stats">
        <Stat label="Times opened" value={ss.length} note={ss.length > 1 ? `over ${dur((ss[ss.length - 1].started_at - ss[0].started_at) / 1000)}` : 'once so far'} />
        <Stat label="Watch time" value={dur(sum('watch_time'))} />
        <Stat label="Video seen" value={pct(coverage)} note={`furthest point ${clock(Math.max(0, ...cur.map((s) => s.max_position)))}`} />
        <Stat label="Replays" value={sum('replays')} note={`${sum('seeks')} jumps`} />
        <Stat label="Possible screenshots" value={sum('screenshots')} status={sum('screenshots') ? 'serious' : 'good'} note={sum('screenshots') ? 'see timeline' : 'none'} />
        <Stat label="Download attempts" value={sum('download_flags')} status={sum('download_flags') ? 'critical' : 'good'} note={sum('download_flags') ? 'blocked' : 'none'} />
      </div>

      <Card title="What this viewer watched" sub="How many times they watched each moment, across all their visits">
        {data.views.some(Boolean)
          ? <TimelineChart duration={data.duration} meta={meta} height={200} series={[{ key: 'v', name: 'Times watched', values: data.views, cls: 's1' }]} />
          : <p className="empty">They haven't played the video yet.</p>}
      </Card>

      <Card title="Every visit" sub="Each time they opened the page, oldest first. Click one for the full step-by-step log.">
        <ol className="visits">
          {ss.map((s) => {
            const ev = evBySession.get(s.id) || [];
            const flags = ev.filter((e) => FLAG_TYPES.includes(e.type));
            const isOpen = open === s.id;
            const onPage = (s.last_seen_at - s.started_at) / 1000;
            return (
              <li key={s.id} className={isOpen ? 'open' : ''}>
                <button className="visit-head" onClick={() => setOpen(isOpen ? null : s.id)} aria-expanded={isOpen}>
                  <span className="visit-n">{ordinal(s.open_index)}</span>
                  <span className="visit-main">
                    <b>{dateTime(s.started_at)}</b>
                    <span className="muted small">
                      on page {dur(onPage)} · watched {dur(s.watch_time)} · reached {clock(s.max_position)} · {pct(s.coverage)} seen
                      {s.replays > 0 && ` · ${s.replays} replay${s.replays > 1 ? 's' : ''}`}
                      {s.completions > 0 && ' · finished'}
                    </span>
                    <span className="muted small"><Place s={s} /> · {deviceText(s)} · <span className="mono">{s.ip}</span></span>
                  </span>
                  <span className="visit-flags">{[...new Set(flags.map((f) => f.type))].map((t) => <Tag key={t} type={t} />)}</span>
                  <span className="chev">{isOpen ? '▾' : '▸'}</span>
                </button>
                {isOpen && (
                  <div className="visit-body">
                    <dl className="facts">
                      <dt>Screen</dt><dd>{s.screen}</dd><dt>Window</dt><dd>{s.viewport}</dd>
                      <dt>Language</dt><dd>{s.language}</dd><dt>Time zone</dt><dd>{s.timezone}</dd>
                      <dt>Came from</dt><dd>{s.referrer || 'Direct / none'}</dd><dt>Device id</dt><dd className="mono">{s.fingerprint}</dd>
                      <dt>Browser</dt><dd>{s.browser} {s.browser_version} on {s.os} {s.os_version}{s.device_vendor ? ` (${s.device_vendor} ${s.device_model || ''})` : ''}</dd>
                      <dt>User agent</dt><dd className="mono small">{s.user_agent}</dd>
                    </dl>
                    <EventTable events={ev} meta={meta} />
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      </Card>
      {data.otherVideos.length > 0 && (
        <Card title="Other videos this viewer opened">
          <ul className="recent">
            {data.otherVideos.map((o) => (
              <li key={o.id}><Link to={`/admin/v/${o.id}/viewers/${id}`} className="grow">{o.title}</Link>
                <span className="muted small">{o.opens} {o.opens === 1 ? 'open' : 'opens'} · watched {dur(o.watchTime)}</span></li>
            ))}
          </ul>
        </Card>
      )}
      <p className="muted small">IP addresses used: {ips.join(', ')}</p>
    </div>
  );
}

function groupBySession(events) {
  const m = new Map();
  for (const e of events) { if (!m.has(e.session_id)) m.set(e.session_id, []); m.get(e.session_id).push(e); }
  return m;
}

function EventTable({ events, meta }) {
  if (!events.length) return <p className="empty">No events.</p>;
  return (
    <div className="table-wrap">
      <table className="table compact">
        <thead><tr><th>Time</th><th>Event</th><th className="num">Video at</th><th>What happened</th></tr></thead>
        <tbody>
          {events.map((e) => (
            <tr key={e.id} className={severity(e.type) ? 'flag-row' : ''}>
              <td className="nowrap mono small">{timeOnly(e.ts)}</td>
              <td><Tag type={e.type} /></td>
              <td className="num mono"><At t={e.position} /></td>
              <td>
                {describe(e)}
                {e.type === 'possible_screenshot' && thumbFor(e.position, meta) && <img className="row-thumb" src={thumbFor(e.position, meta)} alt="Frame on screen at the time" />}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- flags

export function Flags({ range }) {
  const video = useVideo();
  const meta = video;
  const { data, error } = useApi(`/videos/${video.id}/events?range=${range}&types=${FLAG_TYPES.join(',')}&limit=500`, 15000);
  if (!data) return <Loading error={error} />;
  const count = (t) => data.events.filter((e) => e.type === t).length;
  return (
    <div className="stack">
      <div className="stats">
        <Stat label="Possible screenshots" value={count('possible_screenshot')} status={count('possible_screenshot') ? 'serious' : 'good'} note="hints, not proof" />
        <Stat label="Blocked download attempts" value={count('download_attempt')} status={count('download_attempt') ? 'critical' : 'good'} note="link copied or scraped" />
        <Stat label="Watermark tampering" value={count('watermark_tamper')} status={count('watermark_tamper') ? 'critical' : 'good'} note="restored automatically" />
        <Stat label="Developer tools" value={count('devtools_suspected')} status={count('devtools_suspected') ? 'warning' : 'good'} note="likely opened" />
      </div>
      <Card title="Flagged activity" sub="Newest first. Screenshot rows show the frame that was on screen.">
        {data.events.length ? (
          <ul className="flags">
            {data.events.map((e) => (
              <li key={e.id}>
                {e.type === 'possible_screenshot' && thumbFor(e.position, meta) ? <img src={thumbFor(e.position, meta)} alt="" /> : <span className="thumb-ph" />}
                <div className="grow">
                  <div className="flag-top"><Tag type={e.type} /><ViewerChip code={e.code} label={e.label} id={e.visitor_id} /></div>
                  <div>{describe(e)}{e.position != null && <span className="muted"> at <At t={e.position} /></span>}</div>
                  <div className="muted small">{[dateTime(e.ts), `${ordinal(e.open_index)} open`, `${flagEmoji(e.country)} ${e.city || COUNTRY(e.country) || ''}`.trim(), e.ip].filter(Boolean).join(' · ')}</div>
                </div>
              </li>
            ))}
          </ul>
        ) : <p className="empty">Nothing flagged in this time range.</p>}
      </Card>
    </div>
  );
}

// ---------------------------------------------------------------- raw log

export function ActivityLog({ range }) {
  const [types, setTypes] = useState([]);
  const [older, setOlder] = useState([]);
  const video = useVideo();
  const meta = video;
  const q = `/videos/${video.id}/events?range=${range}&limit=150${types.length ? `&types=${types.join(',')}` : ''}`;
  const { data, error } = useApi(q, 10000);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreDone, setMoreDone] = useState(false);
  const key = q;
  const [lastKey, setLastKey] = useState(key);
  if (key !== lastKey) { setLastKey(key); setOlder([]); setMoreDone(false); }
  if (!data) return <Loading error={error} />;
  const rows = [...data.events, ...older.filter((o) => !data.events.some((e) => e.id === o.id))];
  const toggle = (t) => setTypes((ts) => (ts.includes(t) ? ts.filter((x) => x !== t) : [...ts, t]));
  const more = async () => {
    setLoadingMore(true);
    const last = rows[rows.length - 1];
    const r = await api(`${q}&before=${last.id}`);
    setOlder((o) => [...o, ...r.events]);
    if (!r.hasMore) setMoreDone(true);
    setLoadingMore(false);
  };
  const csv = `/api/admin/videos/${video.id}/events.csv?range=${range}${types.length ? `&types=${types.join(',')}` : ''}`;

  return (
    <div className="stack">
      <Card title="Every event, as it happened" sub="Filter by type. Updates every 10 seconds."
        action={<a className="btn" href={csv}>Export CSV</a>}>
        <div className="chips">
          <button className={!types.length ? 'chip on' : 'chip'} onClick={() => setTypes([])}>All</button>
          {data.counts.map((c) => (
            <button key={c.type} className={types.includes(c.type) ? 'chip on' : 'chip'} onClick={() => toggle(c.type)}>
              {TYPE_LABEL[c.type] || c.type} <span className="muted">{compact(c.n)}</span>
            </button>
          ))}
        </div>
        <div className="table-wrap">
          <table className="table compact">
            <thead><tr><th>When</th><th>Viewer</th><th>Event</th><th className="num">Video at</th><th>Details</th><th>Where</th></tr></thead>
            <tbody>
              {rows.map((e) => (
                <tr key={e.id} className={severity(e.type) ? 'flag-row' : ''}>
                  <td className="nowrap small">{new Date(e.ts).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' })}</td>
                  <td className="nowrap"><ViewerChip code={e.code} label={e.label} id={e.visitor_id} /> <span className="muted small">{ordinal(e.open_index)}</span></td>
                  <td><Tag type={e.type} /></td>
                  <td className="num mono"><At t={e.position} /></td>
                  <td>{describe(e)}{e.type === 'possible_screenshot' && thumbFor(e.position, meta) && <img className="row-thumb" src={thumbFor(e.position, meta)} alt="" />}</td>
                  <td className="nowrap small">{flagEmoji(e.country)} <span className="mono">{e.ip}</span> · {e.browser}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {!rows.length && <p className="empty">No events in this range.</p>}
        </div>
        {data.hasMore && !moreDone && rows.length > 0 && (
          <button className="btn more" onClick={more} disabled={loadingMore}>{loadingMore ? 'Loading…' : 'Load older events'}</button>
        )}
      </Card>
    </div>
  );
}

