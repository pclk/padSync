import { useEffect, useMemo, useState } from 'react';
import { getSyncTiming, setSyncConfig } from '@/lib/sync';
import { clearLags, lagStats, type LagKind, type LagStats } from '@/lib/lags';
import { forecastUsage, STUDY } from '@/lib/usage-forecast';
import { Icon } from './Icons';
import { SettingRow, SettingsSection, StatusPill } from './SettingsUI';
import { DEFAULT_SYNC_CONFIG, SYNC_CHOICES, SYNC_FIELDS, SYNC_PRESETS, presetOf, validSyncField, normalizeSyncConfig, type ChoiceField, type SyncConfig, type SyncPreset } from '@/lib/sync-policy';

// Settings → Performance: a preset, or each timing on its own as a few choices, with what each choice costs
// (a share of the $5 Workers plan for one person, lib/usage-forecast.ts) and the lags this device measured
// (lib/lags.ts). Only the admin can change them; they apply to every device at once.

const keys = Object.keys(SYNC_FIELDS) as (keyof SyncConfig)[];
const presets = Object.keys(SYNC_PRESETS) as SyncPreset[];
const choices = Object.keys(SYNC_CHOICES) as ChoiceField[];
const ADVANCED: (keyof SyncConfig)[] = ['visiblePollMs', 'hiddenPollMs', 'retryBaseMs'];
const draftOf = (config: SyncConfig) => Object.fromEntries(keys.map(key => [key, String(config[key])])) as Record<keyof SyncConfig, string>;
const pct = (share: number) => (share < 0.01 ? '<1%' : `${Math.round(share * 100)}%`);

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
  const config = saved ?? DEFAULT_SYNC_CONFIG;
  const current = saved && presetOf(saved);
  const locked = !admin || busy || !saved;
  const forecast = useMemo(() => forecastUsage(config), [config]);

  return <SettingsSection id="performance" description="How quickly ink, scrolling and chat replies reach your other devices. Faster sends more requests; the forecast below shows what that costs.">
    <SettingRow title="Notebook connection" hint="The web editor uses the server. For a local connection, choose Automatic in the Mac app under Settings → Performance and on iPad under Settings → Sync. Saved edits and chat always use the server.">
      <StatusPill tone="off">Server only</StatusPill>
    </SettingRow>
    <div>
      <div role="radiogroup" aria-label="Performance preset" className="grid gap-2 sm:grid-cols-3">
        {presets.map(name => {
          const p = SYNC_PRESETS[name];
          const on = current === name;
          const share = forecastUsage({ ...config, ...p.config }).limit.share;
          return <button key={name} type="button" role="radio" aria-checked={on} disabled={locked}
            className={`flex flex-col justify-start rounded-xl border p-3.5 text-left text-sm transition ${on ? 'border-brand-500 bg-brand-50 text-slate-900 ring-1 ring-brand-500' : 'border-slate-200 hover:border-slate-300 hover:bg-slate-50'} disabled:cursor-default disabled:opacity-70`}
            onClick={() => void put(p.config, `${p.label} is on for every device.`)}>
            <span className="flex w-full items-center justify-between gap-2 font-semibold">{p.label}{on ? <Icon name="check" className="text-brand-600" /> : <span className="text-xs font-medium tabular-nums text-slate-400">{pct(share)}</span>}</span>
            <span className="mt-1 block text-xs leading-relaxed text-slate-600">{p.help}</span>
          </button>;
        })}
      </div>
      {saved && !current && <p className="mt-3 text-xs text-slate-600">Custom: your own mix of the choices below. Pick a preset to replace it.</p>}
      {!admin && saved && <p className="mt-3 text-xs text-slate-500">Only GitHub admin @pclk can change these settings.</p>}
      {message && <p role="status" className="mt-3 text-xs">{message}</p>}
    </div>

    {choices.map(field => <ChoiceRow key={field} field={field} config={config} disabled={locked} onPick={(v, label) => void put({ [field]: v }, `${SYNC_CHOICES[field].label}: ${label}, for every device.`)} />)}

    <UsageForecast forecast={forecast} />
    <MeasuredLags />

    {sample && <div className="space-y-1.5 text-xs text-slate-600">
      <p className="flex flex-wrap items-center gap-2"><StatusPill tone={sample.realtimeStatus === 'live' ? 'ok' : 'off'}>{sample.realtimeStatus === 'live' ? 'Live' : sample.realtimeStatus === 'disabled' ? 'No sync room' : sample.realtimeStatus[0].toUpperCase() + sample.realtimeStatus.slice(1)}</StatusPill>
        {sample.realtimeStatus === 'live' ? 'Changes arrive as they happen.' : 'Polling.'} Current safety-net poll: {sample.effectivePollMs} ms.</p>
      <p>This tab: {sample.requests} sync requests and {sample.edits.length} local sync triggers in the last {Math.round((sample.end - sample.start) / 1000)} s. {sample.traceTruncated && 'Trace limit reached; older entries omitted.'}</p>
    </div>}

    {admin && <details className="group">
      <summary className="-my-2 flex min-h-11 cursor-pointer list-none items-center gap-1.5 font-medium text-slate-800">
        <Icon name="chevronRight" className="text-slate-400 transition-transform group-open:rotate-90" />Advanced
      </summary>
      <div className="mt-3 space-y-4">{[...ADVANCED, ...keys.filter(k => !ADVANCED.includes(k))].map(key => {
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

/** One timing as a few choices, each with the plan share it would come to with everything else as it is. */
function ChoiceRow({ field, config, disabled, onPick }: { field: ChoiceField; config: SyncConfig; disabled: boolean; onPick: (value: number, label: string) => void }) {
  const c = SYNC_CHOICES[field];
  const custom = !c.options.some(([v]) => v === config[field]);
  return <SettingRow title={c.label} hint={custom ? `${c.help} Now ${config[field]} ms, set under Advanced.` : c.help}>
    <div role="radiogroup" aria-label={c.label} className="segmented shrink-0">
      {c.options.map(([value, label]) => {
        const on = config[field] === value;
        const share = forecastUsage({ ...config, [field]: value }).limit.share;
        return <button key={value} type="button" role="radio" aria-checked={on} disabled={disabled} onClick={() => !on && onPick(value, label)}
          title={share == null ? undefined : `About ${pct(share)} of the plan per person with this choice`}
          className="flex-col! items-center! gap-0! px-2.5! py-1! disabled:cursor-default">
          <span>{label}</span>
          {share != null && <span className="text-xs font-normal tabular-nums text-slate-400">{pct(share)}</span>}
        </button>;
      })}
    </div>
  </SettingRow>;
}

function UsageForecast({ forecast }: { forecast: ReturnType<typeof forecastUsage> }) {
  const { limit, resources } = forecast;
  const tone = limit.share < 0.5 ? 'bg-emerald-500' : limit.share < 0.85 ? 'bg-amber-500' : 'bg-rose-500';
  const people = Math.max(1, Math.floor(1 / Math.max(limit.share, 1e-6)));
  return <div className="space-y-3">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <p className="font-medium text-slate-800">Forecast usage</p>
      <p className="text-xs text-slate-500">of the $5 Workers Paid plan, per person</p>
    </div>
    <div className="rounded-xl border border-slate-200 p-3.5">
      <div className="flex items-baseline gap-2">
        <span className="text-2xl font-semibold tabular-nums text-slate-900">{pct(limit.share)}</span>
        <span className="text-xs text-slate-500">· {limit.label.toLowerCase()} run out first · about {people > 99 ? '100+' : people} {people === 1 ? 'person' : 'people'} per plan</span>
      </div>
      <Bar share={limit.share} tone={tone} />
      <dl className="mt-3 grid gap-x-6 gap-y-1.5 text-xs sm:grid-cols-2">
        {resources.map(r => <div key={r.key} className="flex min-w-0 items-center gap-2">
          <dt className="min-w-0 flex-1 truncate text-slate-500">{r.label}</dt>
          <dd className="w-10 text-right font-medium tabular-nums text-slate-700">{pct(r.share)}</dd>
          <span className="h-1 w-10 shrink-0 overflow-hidden rounded-full bg-slate-100 sm:w-14"><span className="block h-full rounded-full bg-slate-400" style={{ width: `${Math.min(100, r.share * 100)}%` }} /></span>
        </div>)}
      </dl>
    </div>
    <p className="text-xs leading-relaxed text-slate-500">
      Estimated for someone studying {STUDY.hoursPerDay} hours a day for a month with an iPad and a Mac: about {STUDY.strokesPerHour} strokes and {STUDY.editsPerHour} erases or moves an hour, regular scrolling, and {STUDY.aiQuestionsPerDay} AI questions a day. Lecture videos stream through the bridge&rsquo;s tunnel and don&rsquo;t count.
    </p>
  </div>;
}

function Bar({ share, tone }: { share: number; tone: string }) {
  return <span className="mt-2 block h-2 overflow-hidden rounded-full bg-slate-100"><span className={`block h-full rounded-full ${tone}`} style={{ width: `${Math.max(1, Math.min(100, share * 100))}%` }} /></span>;
}

const LAGS: [LagKind, string, string][] = [
  ['ink', 'Live strokes', 'A point drawn on the iPad until it shows here'],
  ['follow', 'Scroll follow', 'The iPad scrolling until this device hears where it went'],
  ['save', 'Saving', 'An edit here until the sync room has it'],
  ['edit', 'Edits from other devices', 'A saved edit elsewhere until it is here (by that device’s clock)'],
];

/** The lags this device measured in the last day; the notebook records them while it is open. */
function MeasuredLags() {
  const [stats, setStats] = useState<Partial<Record<LagKind, LagStats | null>>>({});
  useEffect(() => {
    const read = () => setStats(Object.fromEntries(LAGS.map(([k]) => [k, lagStats(k)])));
    read();
    const timer = setInterval(read, 5000);
    return () => clearInterval(timer);
  }, []);
  const any = LAGS.some(([k]) => stats[k]);
  return <div className="space-y-3">
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <p className="font-medium text-slate-800">Measured lags</p>
      {any ? <button type="button" className="text-xs font-medium text-brand-600 hover:underline" onClick={() => { clearLags(); setStats({}); }}>Reset</button> : null}
    </div>
    <div className="overflow-hidden rounded-xl border border-slate-200">
      <div className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] gap-x-2 border-b border-slate-100 bg-slate-50 px-3.5 py-1.5 text-xs font-medium uppercase tracking-wide text-slate-400">
        <span>On this device, last 24 h</span><span className="text-right">Typical</span><span className="whitespace-nowrap text-right">Slow 5%</span>
      </div>
      {LAGS.map(([k, label, hint]) => {
        const s = stats[k];
        return <div key={k} className="grid grid-cols-[minmax(0,1fr)_4rem_4rem] items-center gap-x-2 border-b border-slate-100 px-3.5 py-2 last:border-0">
          <span className="min-w-0">
            <span className="block text-sm text-slate-800">{label}</span>
            <span className="block text-xs leading-snug text-slate-500">{hint}</span>
          </span>
          <span className="text-right text-sm font-medium tabular-nums text-slate-800">{s ? ms(s.median) : '—'}</span>
          <span className="text-right text-sm tabular-nums text-slate-500">{s ? ms(s.p95) : '—'}</span>
        </div>;
      })}
    </div>
    {!any && <p className="text-xs text-slate-500">Nothing measured yet. Open a notebook on this device while you write or scroll on the iPad, then come back.</p>}
  </div>;
}

const ms = (v: number) => (v < 1000 ? `${v} ms` : `${(v / 1000).toFixed(1)} s`);
