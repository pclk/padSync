'use client';
import { useEffect, useState } from 'react';
import { getSyncTiming, setSyncConfig } from '@/lib/sync';
import { Icon } from './Icons';
import { SettingsSection, StatusPill } from './SettingsUI';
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
  return <SettingsSection id="performance" description="How quickly ink and chat replies reach your other devices. Faster sends more requests; all three stay well within the Cloudflare plan.">
    <div>
      <div role="radiogroup" aria-label="Performance preset" className="grid gap-2 sm:grid-cols-3">
        {presets.map(name => {
          const p = SYNC_PRESETS[name];
          const on = current === name;
          return <button key={name} type="button" role="radio" aria-checked={on} disabled={!admin || busy || !saved}
            className={`flex flex-col justify-start rounded-xl border p-3.5 text-left text-sm transition ${on ? 'border-brand-500 bg-brand-50 text-slate-900 ring-1 ring-brand-500' : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'} disabled:cursor-default disabled:opacity-70`}
            onClick={() => void put(p.config, `${p.label} is on for every device.`)}>
            <span className="flex w-full items-center justify-between gap-2 font-semibold">{p.label}{on && <Icon name="check" className="text-brand-600" />}</span>
            <span className="mt-1 block text-xs leading-relaxed text-slate-600">{p.help}</span>
          </button>;
        })}
      </div>
      {saved && !current && <p className="mt-3 text-xs text-slate-600">Custom timing (set under Advanced). Pick a preset to replace it.</p>}
      {!admin && saved && <p className="mt-3 text-xs text-slate-500">Only GitHub admin @pclk can change these settings.</p>}
      {message && <p role="status" className="mt-3 text-xs">{message}</p>}
    </div>
    {sample && <div className="space-y-1.5 text-xs text-slate-600">
      <p className="flex flex-wrap items-center gap-2"><StatusPill tone={sample.realtimeStatus === 'live' ? 'ok' : 'off'}>{sample.realtimeStatus === 'live' ? 'Live' : sample.realtimeStatus === 'disabled' ? 'No sync room' : sample.realtimeStatus[0].toUpperCase() + sample.realtimeStatus.slice(1)}</StatusPill>
        {sample.realtimeStatus === 'live' ? 'Changes arrive as they happen.' : 'Polling.'} Current safety-net poll: {sample.effectivePollMs} ms.</p>
      <p>This tab: send {sample.debounceMs} ms · live ink {sample.liveInkMs ? `${sample.liveInkMs} ms` : 'off'} · reply streaming {sample.bridgeFlushMs} ms. {sample.requests} sync requests and {sample.edits.length} local sync triggers in the last {Math.round((sample.end - sample.start) / 1000)} s. {sample.traceTruncated && 'Trace limit reached; older entries omitted.'}</p>
    </div>}
    {admin && <details className="group">
      <summary className="-my-2 flex min-h-11 cursor-pointer list-none items-center gap-1.5 font-medium text-slate-800">
        <Icon name="chevronRight" className="text-slate-400 transition-transform group-open:rotate-90" />Advanced
      </summary>
      <div className="mt-3 space-y-4">{keys.map(key => {
        const field = SYNC_FIELDS[key];
        const invalid = !validSyncField(key, Number(draft[key])) || !draft[key].trim();
        return <div key={key}>
          <label className="flex flex-wrap items-center justify-between gap-2 text-sm font-medium text-slate-800" htmlFor={`sync-${key}`}>{field.label} (ms)
            <input id={`sync-${key}`} type="number" min={field.min} max={field.max} step={1} disabled={busy} aria-invalid={invalid} aria-describedby={`sync-${key}-help`} className="field w-28 py-1" value={draft[key]} onChange={e => setDraft(previous => ({ ...previous, [key]: e.target.value }))} />
          </label>
          <p id={`sync-${key}-help`} className="mt-1 text-xs text-slate-600">{field.help} Range: {field.min}–{field.max} ms. Active: {sample?.[key] ?? field.default} ms.</p>
          {invalid && <p className="text-xs text-rose-700">Enter a whole number from {field.min} to {field.max}.</p>}
        </div>;
      })}</div>
      <button type="button" className="btn btn-primary mt-4" disabled={!valid || busy} onClick={() => void put(Object.fromEntries(keys.map(key => [key, Number(draft[key])])), 'Saved for every device.')}>{busy ? 'Saving…' : 'Save for all devices'}</button>
      <p className="mt-2 text-xs text-slate-500">Send delay starts at the first edit; further edits join the batch without postponing it. The receive intervals only matter while a device has no socket to the sync room.</p>
    </details>}
  </SettingsSection>;
}
