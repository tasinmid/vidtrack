import { useEffect, useRef, useState } from 'react';
import { api, dateTime } from './util.js';

const PREFS = [
  ['started', 'Someone starts watching', 'Who, where, which device, and which visit it is.'],
  ['finished', 'Someone watches to the end', 'With how long they watched and how much they replayed.'],
  ['left', 'Someone stops watching early', 'Where they left off. Can be noisy, so it starts off.'],
  ['flags', 'Suspicious activity', 'Possible screenshots, blocked download attempts, watermark tampering.'],
  ['milestones', 'Viewer milestones', 'When a video reaches 5, 10, 25, 50, 100… viewers.'],
  ['replayed', 'New most-replayed part', 'When the part people rewind to most changes.'],
  ['digest', 'Daily summary', 'One message a day with each video\'s numbers.'],
];

export function TelegramPage() {
  const [st, setSt] = useState(null);
  const [err, setErr] = useState('');
  const [waiting, setWaiting] = useState(false);
  const [note, setNote] = useState('');
  const before = useRef(0);
  const load = () => api('/telegram').then(setSt).catch((e) => setErr(e.message));
  useEffect(() => { load(); }, []);

  // After "Connect" is pressed, check every 2 s until the new chat shows up.
  useEffect(() => {
    if (!waiting) return;
    const id = setInterval(async () => {
      const s = await api('/telegram').catch(() => null);
      if (!s) return;
      setSt(s);
      if (s.chats.length > before.current) { setWaiting(false); setNote('Connected. Alerts will arrive in Telegram.'); }
    }, 2000);
    const stop = setTimeout(() => setWaiting(false), 15 * 60_000);
    return () => { clearInterval(id); clearTimeout(stop); };
  }, [waiting]);

  if (!st) return <div className="loading">{err || 'Loading…'}</div>;

  const connect = async () => {
    setErr(''); setNote('');
    try {
      const { url } = await api('/telegram/connect', { method: 'POST' });
      before.current = st.chats.length;
      setWaiting(true);
      window.open(url, '_blank', 'noopener');
    } catch (e) { setErr(e.message); }
  };
  const toggle = async (k, v) => setSt(await api('/telegram/prefs', { method: 'PATCH', body: { [k]: v } }));
  const remove = async (id) => setSt(await api(`/telegram/chats/${encodeURIComponent(id)}`, { method: 'DELETE' }));
  const test = async () => {
    setErr(''); setNote('');
    try { await api('/telegram/test', { method: 'POST' }); setNote('Test message sent. Check Telegram.'); } catch (e) { setErr(e.message); }
  };

  if (!st.configured) {
    return (
      <section className="card">
        <div className="card-head"><div><h2>Set up the Telegram bot (one time)</h2><p className="sub">Takes about two minutes.</p></div></div>
        <ol className="steps">
          <li>In Telegram, open <a href="https://t.me/BotFather" target="_blank" rel="noreferrer">@BotFather</a> and send <code>/newbot</code>. Pick any name and username.</li>
          <li>BotFather replies with a token like <code>123456789:AAH…</code>. Copy it.</li>
          <li>On your server, open <code>.env</code> in the vidtrack folder and add:<pre>TELEGRAM_BOT_TOKEN=123456789:AAH…</pre></li>
          <li>Run <code>./start.sh</code> again, then come back here and press <b>Connect Telegram</b>.</li>
        </ol>
      </section>
    );
  }

  return (
    <div className="stack">
      <section className="card">
        <div className="card-head">
          <div>
            <h2>Telegram alerts</h2>
            <p className="sub">{st.ready ? <>Bot <a href={`https://t.me/${st.username}`} target="_blank" rel="noreferrer">@{st.username}</a> is running.</> : <span className="form-error">{st.error || 'The bot is starting…'}</span>}</p>
          </div>
          <div className="row-actions">
            {st.chats.length > 0 && <button className="btn" onClick={test}>Send test message</button>}
            <button className="btn primary" onClick={connect} disabled={!st.ready}>{st.chats.length ? 'Connect another chat' : 'Connect Telegram'}</button>
          </div>
        </div>
        {waiting && <p className="hint pulse">Telegram should have opened. Press <b>Start</b> in the bot chat. This page updates by itself.</p>}
        {note && <p className="hint ok">{note}</p>}
        {err && <p className="form-error">{err}</p>}
        {st.chats.length ? (
          <ul className="recent">
            {st.chats.map((c) => (
              <li key={c.id}>
                <span className="grow">✈️ <b>{c.name}</b> <span className="muted small">connected {dateTime(c.connectedAt)}</span></span>
                <button className="btn" onClick={() => remove(c.id)}>Disconnect</button>
              </li>
            ))}
          </ul>
        ) : <p className="empty">No chat connected yet. Press Connect Telegram, then Start in the bot.</p>}
      </section>

      <section className="card">
        <div className="card-head"><div><h2>What to send</h2><p className="sub">Applies to every video. You can mute a single video in its Settings.</p></div></div>
        <ul className="prefs">
          {PREFS.map(([k, title, sub]) => (
            <li key={k}>
              <label className="switch">
                <input type="checkbox" checked={!!st.prefs[k]} onChange={(e) => toggle(k, e.target.checked)} />
                <span><b>{title}</b><span className="muted small block">{k === 'digest' ? `${sub} Sent after ${st.digestHour}:00 server time.` : sub}</span></span>
              </label>
            </li>
          ))}
        </ul>
        <p className="muted small">In the bot chat you can also send /live (who is watching now) or /stats (totals per video).</p>
      </section>
    </div>
  );
}
