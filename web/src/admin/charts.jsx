import { useMemo, useState } from 'react';
import { useWidth, clock, compact, nf, thumbFor } from './util.js';

// Clean axis ticks: 0, 5, 10… or 0, 20, 40…
export function niceTicks(max, count = 4) {
  if (max <= 0) return [0, 1];
  const raw = max / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) || raw;
  const ticks = [];
  for (let v = 0; v <= max + step * 0.001; v += step) ticks.push(+v.toFixed(6));
  if (ticks[ticks.length - 1] < max) ticks.push(+(ticks[ticks.length - 1] + step).toFixed(6));
  return ticks.every(Number.isInteger) ? ticks : ticks.map((t) => Math.round(t)).filter((t, i, a) => a.indexOf(t) === i);
}

function Tooltip({ x, y, width, children }) {
  const left = Math.min(Math.max(8, x + 14), width - 220);
  return <div className="tip" style={{ left, top: Math.max(0, y) }}>{children}</div>;
}

// ---------------------------------------------------------------- columns over time

export function ColumnChart({ points, label, formatX, height = 200 }) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState(null);
  const pad = { l: 36, r: 8, t: 10, b: 26 };
  const max = Math.max(1, ...points.map((p) => p.value));
  const ticks = niceTicks(max, 4);
  const top = ticks[ticks.length - 1];
  const iw = Math.max(0, w - pad.l - pad.r), ih = height - pad.t - pad.b;
  const band = points.length ? iw / points.length : 0;
  const bw = Math.max(2, Math.min(24, band * 0.62));
  const y = (v) => pad.t + ih - (v / top) * ih;
  const labelEvery = Math.max(1, Math.ceil(points.length / Math.max(1, Math.floor(iw / 64))));

  return (
    <div className="chart" ref={ref} onMouseLeave={() => setHover(null)}>
      {w > 0 && (
        <svg width={w} height={height} role="img" aria-label={label}>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'axis' : 'grid'} />
              <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" className="tick">{compact(t)}</text>
            </g>
          ))}
          {points.map((p, i) => {
            const cx = pad.l + band * i + band / 2;
            const h = Math.max(0, y(0) - y(p.value));
            const r = Math.min(4, bw / 2, h);
            const x0 = cx - bw / 2, y0 = y(p.value);
            return (
              <g key={i}>
                {h > 0 && (
                  <path className={`col ${hover === i ? 'on' : ''}`}
                    d={`M${x0},${y(0)} V${y0 + r} Q${x0},${y0} ${x0 + r},${y0} H${x0 + bw - r} Q${x0 + bw},${y0} ${x0 + bw},${y0 + r} V${y(0)} Z`} />
                )}
                {i % labelEvery === 0 && <text x={cx} y={height - 8} textAnchor="middle" className="tick">{formatX(p.t)}</text>}
                <rect x={pad.l + band * i} y={pad.t} width={band} height={ih} fill="transparent" onMouseEnter={() => setHover(i)} />
              </g>
            );
          })}
        </svg>
      )}
      {hover !== null && points[hover] && (
        <Tooltip x={pad.l + band * hover + band / 2} y={y(points[hover].value) - 10} width={w}>
          <div className="tip-title">{formatX(points[hover].t, true)}</div>
          {points[hover].rows.map(([k, v]) => <div className="tip-row" key={k}><span>{k}</span><b>{nf.format(v)}</b></div>)}
        </Tooltip>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- video timeline (views + replays)

// series: [{ key, name, values[], cls }]; values indexed by second.
export function TimelineChart({ duration, series, extra = {}, meta, bands = [], height = 280, yFormat = compact, yMax, onSeek }) {
  const [ref, w] = useWidth();
  const [hover, setHover] = useState(null);
  const pad = { l: 40, r: 12, t: 14, b: 28 };
  const iw = Math.max(0, w - pad.l - pad.r), ih = height - pad.t - pad.b;
  const secs = Math.max(1, Math.ceil(duration));

  // Bin seconds so there are at most ~1 point per 3px; keep the peak of each bin.
  const bins = useMemo(() => {
    const n = Math.max(1, Math.min(secs, Math.floor(iw / 3) || secs));
    const size = secs / n;
    return Array.from({ length: n }, (_, i) => {
      const a = Math.floor(i * size), b = Math.max(a + 1, Math.floor((i + 1) * size));
      const pick = (arr) => Math.max(0, ...arr.slice(a, b));
      return { a, b, vals: series.map((s) => pick(s.values)), extra: Object.fromEntries(Object.entries(extra).map(([k, arr]) => [k, pick(arr)])) };
    });
  }, [secs, iw, series, extra]);

  const max = yMax ?? Math.max(1, ...bins.flatMap((b) => b.vals));
  const ticks = yMax ? [0, yMax * 0.25, yMax * 0.5, yMax * 0.75, yMax] : niceTicks(max, 4);
  const top = ticks[ticks.length - 1] || 1;
  const x = (sec) => pad.l + (sec / secs) * iw;
  const y = (v) => pad.t + ih - (v / top) * ih;
  const xTicks = niceTicks(secs, Math.max(2, Math.floor(iw / 90))).filter((t) => t <= secs);

  const path = (vals) => bins.map((b, i) => `${i ? 'L' : 'M'}${x((b.a + b.b) / 2).toFixed(1)},${y(vals[i]).toFixed(1)}`).join(' ');
  const onMove = (e) => {
    const r = e.currentTarget.getBoundingClientRect();
    const sec = ((e.clientX - r.left - pad.l) / iw) * secs;
    if (sec < 0 || sec > secs) return setHover(null);
    setHover(Math.min(bins.length - 1, Math.max(0, Math.floor((sec / secs) * bins.length))));
  };
  const hb = hover !== null ? bins[hover] : null;
  const thumb = hb && thumbFor(hb.a, meta);

  return (
    <div className="chart" ref={ref}>
      {w > 0 && (
        <svg width={w} height={height} onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label="Views across the video timeline"
          className={onSeek ? 'seekable' : ''}
          onClick={(e) => {
            if (!onSeek) return;
            const r = e.currentTarget.getBoundingClientRect();
            const sec = ((e.clientX - r.left - pad.l) / iw) * secs;
            if (sec >= 0 && sec <= secs) onSeek(Math.floor(sec));
          }}>
          {bands.map((b, i) => (
            <g key={i}>
              <rect x={x(b.start)} width={Math.max(2, x(b.end) - x(b.start))} y={pad.t} height={ih} className="band" />
              {i === 0 && b.label && <text x={x(b.start) + 4} y={pad.t + 12} className="band-label">{b.label}</text>}
            </g>
          ))}
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={w - pad.r} y1={y(t)} y2={y(t)} className={t === 0 ? 'axis' : 'grid'} />
              <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" className="tick">{yFormat(t)}</text>
            </g>
          ))}
          {xTicks.map((t) => <text key={t} x={x(t)} y={height - 8} textAnchor="middle" className="tick">{clock(t)}</text>)}
          {series.map((s, si) => (
            <g key={s.key}>
              {si === 0 && <path d={`${path(bins.map((b) => b.vals[si]))} L${x(secs)},${y(0)} L${x(0)},${y(0)} Z`} className={`area ${s.cls}`} />}
              <path d={path(bins.map((b) => b.vals[si]))} className={`line ${s.cls}`} />
            </g>
          ))}
          {hb && (
            <g>
              <line x1={x((hb.a + hb.b) / 2)} x2={x((hb.a + hb.b) / 2)} y1={pad.t} y2={pad.t + ih} className="crosshair" />
              {series.map((s, si) => <circle key={s.key} cx={x((hb.a + hb.b) / 2)} cy={y(hb.vals[si])} r="4.5" className={`dot ${s.cls}`} />)}
            </g>
          )}
        </svg>
      )}
      {hb && (
        <Tooltip x={x((hb.a + hb.b) / 2)} y={8} width={w}>
          {thumb && <img className="tip-thumb" src={thumb} alt="" />}
          <div className="tip-title">{hb.b - hb.a > 1 ? `${clock(hb.a)} – ${clock(hb.b)}` : clock(hb.a)}</div>
          {series.map((s, si) => (
            <div className="tip-row" key={s.key}><span><i className={`key ${s.cls}`} />{s.name}</span><b>{yFormat(hb.vals[si])}</b></div>
          ))}
          {Object.entries(hb.extra).map(([k, v]) => <div className="tip-row" key={k}><span>{k}</span><b>{nf.format(v)}</b></div>)}
          {onSeek && <div className="tip-hint">Click to play from here</div>}
        </Tooltip>
      )}
      {series.length > 1 && (
        <div className="legend">
          {series.map((s) => <span key={s.key}><i className={`key ${s.cls}`} />{s.name}</span>)}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- horizontal bar list

export function BarList({ rows, format = (v) => nf.format(v), unit }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  if (!rows.length) return <p className="empty">No data yet</p>;
  return (
    <ul className="barlist">
      {rows.map((r) => (
        <li key={r.name} title={`${r.name}: ${format(r.value)}${unit ? ' ' + unit : ''}`}>
          <div className="barlist-top"><span className="barlist-name">{r.icon}{r.name}</span><b>{format(r.value)}</b></div>
          <div className="barlist-track"><div className="barlist-fill" style={{ width: `${(r.value / max) * 100}%` }} /></div>
        </li>
      ))}
    </ul>
  );
}

// ---------------------------------------------------------------- weekday x hour grid

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
// Sequential steps come from CSS (--seq-1 … --seq-7) so dark mode can run them the other way.
const RAMP = [1, 2, 3, 4, 5, 6, 7].map((i) => `var(--seq-${i})`);
export function PunchCard({ grid }) {
  const [hover, setHover] = useState(null);
  const max = Math.max(1, ...grid.flat());
  const color = (v) => (v ? RAMP[Math.min(RAMP.length - 1, Math.floor((v / max) * (RAMP.length - 1e-9)))] : null);
  return (
    <div className="punch-wrap">
      <div className="punch">
        <span />
        {Array.from({ length: 24 }, (_, h) => <span key={h} className="punch-h">{h % 6 === 0 ? `${String(h).padStart(2, '0')}` : ''}</span>)}
        {grid.map((row, d) => [
          <span key={`d${d}`} className="punch-d">{DAYS[d]}</span>,
          ...row.map((v, h) => (
            <span key={`${d}-${h}`} className={`punch-c ${v ? '' : 'zero'}`} style={v ? { background: color(v) } : undefined}
              onMouseEnter={() => setHover({ d, h, v })} onMouseLeave={() => setHover(null)} />
          )),
        ])}
      </div>
      <div className="punch-foot">
        {hover ? <span>{DAYS[hover.d]} {String(hover.h).padStart(2, '0')}:00–{String(hover.h + 1).padStart(2, '0')}:00 · <b>{hover.v}</b> opens</span>
          : <span>Hover a cell for details</span>}
        <span className="ramp">Fewer {RAMP.map((c) => <i key={c} style={{ background: c }} />)} More</span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- one-row heat strip

export function HeatStrip({ values, duration, height = 22 }) {
  const n = Math.min(120, Math.max(1, values.length));
  const size = values.length / n;
  const cells = Array.from({ length: n }, (_, i) => Math.max(0, ...values.slice(Math.floor(i * size), Math.max(Math.floor(i * size) + 1, Math.floor((i + 1) * size)))));
  const max = Math.max(1, ...cells);
  return (
    <div className="strip" style={{ height }}>
      {cells.map((v, i) => (
        <span key={i} title={`${clock(i * size)}–${clock((i + 1) * size)}: ${v}`}
          style={{ background: v ? RAMP[Math.min(RAMP.length - 1, Math.floor((v / max) * (RAMP.length - 1e-9)))] : undefined }} />
      ))}
      <div className="strip-axis"><span>0:00</span><span>{clock(duration / 2)}</span><span>{clock(duration)}</span></div>
    </div>
  );
}

export function Meter({ value }) {
  return <span className="meter" title={`${Math.round(value * 100)}%`}><i style={{ width: `${Math.min(100, value * 100)}%` }} /></span>;
}
