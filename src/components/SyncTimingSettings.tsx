'use client';
import { useEffect, useState } from 'react';
import { getSyncTiming, setSyncConfig } from '@/lib/sync';
import { DEFAULT_SYNC_CONFIG, SYNC_FIELDS, SYNC_PRESETS, presetOf, validSyncField, normalizeSyncConfig, type SyncConfig, type SyncPreset } from '@/lib/sync-policy';

const keys = Object.keys(SYNC_FIELDS) as (keyof SyncConfig)[];
const presets = Object.keys(SYNC_PRESETS) as SyncPreset[];
const draftOf = (config: SyncConfig) => Object.fromEntries(keys.map(key => [key, String(config[key])])) as Record<keyof SyncConfig, string>;

export function SyncTimingSettings() {
  const [admin, setAdmin] = useState(false);
  const [saved, setSaved] = useState<SyncConfig | null>(null);
  const [draft, setDraft] = useState(draftOf(DEFAULT_SYNC_CONFIG));
  const [sample, setSample] = useState<ReturnType<typeof getSyncTiming> | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    fetch('/api/sync-config', { cache: 'no-store' }).then(async r => {
      if (!r.ok) throw new Error('Sign in to configure sync.');
      return r.json();
    }).then(data => {
      if (live) { const config = normalizeSyncConfig(data); setAdmin(data.admin); setSaved(config); setDraft(draftOf(config)); setSyncConfig(config); }
    }).catch(e => { if (live) setMessage(e.message); });
    const update = () => setSample(getSyncTiming());
    update(); const timer = setInterval(update, 1000);
    return () => { live = false; clearInterval(timer); };
  }, []);
  const valid = keys.every(key => draft[key].trim() !== '' && validSyncField(key, Number(draft[key])));
  async function put(body: Partial<SyncConfig>, done: string) {
    setBusy(true); setMessage('');
    try {
      const r = await fetch('/api/sync-config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (!r.ok) throw new Error((await r.json()).error ?? 'Could not save sync timing.');
      const next = normalizeSyncConfig(await r.json()); setSyncConfig(next); setSaved(next); setDraft(draftOf(next)); setSample(getSyncTiming());
      setMessage(done);
    } catch (e) { setMessage(e instanceof Error ? e.message : 'Could not save.'); }
    finally { setBusy(false); }
  }
  const current = saved && presetOf(saved);
  return <section className="card mb-5 p-5">
    <h2 className="mb-3 text-base font-semibold text-slate-900">Performance</h2>
    <p className="text-sm text-slate-600">How quickly ink and chat replies reach your other devices. Faster sends more requests; all three stay well within the Cloudflare plan.</p>
    <div role="radiogroup" aria-label="Performance preset" className="mt-3 grid gap-2 sm:grid-cols-3">
      {presets.map(name => {
        const p = SYNC_PRESETS[name];
        const on = current === name;
        return <button key={name} type="button" role="radio" aria-checked={on} disabled={!admin || busy || !saved}
          className={`rounded-lg border p-3 text-left text-sm transition ${on ? 'border-blue-500 bg-blue-50 text-slate-900' : 'border-slate-200 hover:border-slate-300'} disabled:cursor-default disabled:opacity-70`}
          onClick={() => void put(p.config, `${p.label} is on for every device.`)}>
          <span className="block font-semibold">{p.label}</span>
          <span className="mt-1 block text-xs text-slate-600">{p.help}</span>
        </button>;
      })}
    </div>
    {saved && !current && <p className="mt-2 text-xs text-slate-600">Custom timing (set under Advanced). Pick a preset to replace it.</p>}
    {!admin && saved && <p className="mt-2 text-sm text-slate-500">Only GitHub admin @pclk can change these settings.</p>}
    {admin && <details className="mt-4">
      <summary className="cursor-pointer text-sm font-medium">Advanced</summary>
      <div className="mt-3 space-y-4">{keys.map(key => {
        const field = SYNC_FIELDS[key];
        const invalid = !validSyncField(key, Number(draft[key])) || !draft[key].trim();
        return <div key={key}>
          <label className="flex flex-wrap items-center gap-2 text-sm font-medium" htmlFor={`sync-${key}`}>{field.label} (ms)
            <input id={`sync-${key}`} type="number" min={field.min} max={field.max} step={1} disabled={busy} aria-invalid={invalid} aria-describedby={`sync-${key}-help`} className="field w-28 py-1" value={draft[key]} onChange={e => setDraft(previous => ({ ...previous, [key]: e.target.value }))} />
          </label>
          <p id={`sync-${key}-help`} className="mt-1 text-xs text-slate-600">{field.help} Range: {field.min}–{field.max} ms. Active: {sample?.[key] ?? field.default} ms.</p>
          {invalid && <p className="text-xs text-rose-700">Enter a whole number from {field.min} to {field.max}.</p>}
        </div>;
      })}</div>
      <button type="button" className="btn btn-primary mt-4" disabled={!valid || busy} onClick={() => void put(Object.fromEntries(keys.map(key => [key, Number(draft[key])])), 'Saved for every device.')}>{busy ? 'Saving…' : 'Save for all devices'}</button>
      <p className="mt-2 text-xs text-slate-500">Send delay starts at the first edit; further edits join the batch without postponing it. The receive intervals only matter while a device has no socket to the sync room.</p>
    </details>}
    {sample && <div className="mt-4 text-xs text-slate-600">
      <p>Connection: {sample.realtimeStatus === 'live' ? 'live · changes arrive as they happen' : sample.realtimeStatus === 'disabled' ? 'no sync room · polling' : `${sample.realtimeStatus} · polling`}. Current safety-net poll: {sample.effectivePollMs} ms.</p>
      <p className="mt-2">This tab: send {sample.debounceMs} ms · live ink {sample.liveInkMs ? `${sample.liveInkMs} ms` : 'off'} · reply streaming {sample.bridgeFlushMs} ms. {sample.requests} sync requests and {sample.edits.length} local sync triggers in the last {Math.round((sample.end - sample.start) / 1000)} s. {sample.traceTruncated && 'Trace limit reached; older entries omitted.'}</p>
    </div>}
    {message && <p role="status" className="mt-2 text-xs">{message}</p>}
  </section>;
}
