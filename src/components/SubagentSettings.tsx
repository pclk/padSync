import { useEffect, useState } from "react";
import { LiveUsageChip } from "./UsageMeter";
import * as api from "@/lib/chat-api";
import type { CatalogAccount, DisabledModels } from "@/lib/chat-types";
import { readStored, writeStored } from "@/lib/chat-ui";
import {
  DEFAULT_MAX_PER_TURN,
  DEFAULT_MAX_RUNNING,
  MAX_PER_TURN_LIMIT,
  MAX_RUNNING_LIMIT,
  defaultModels,
  effortsIn,
  isWorkAccount,
  type EffortRange,
  type SubagentPref,
} from "@/lib/subagents";

const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/** Chat and course runs share the controls, but each saves its own list of logins, models and limits. */
export function SubagentSettings({ accounts, real, disabled, pipeline = false }: {
  accounts: CatalogAccount[]; real: boolean; disabled: DisabledModels; pipeline?: boolean;
}) {
  const key = pipeline ? "ai.pipelineSubagents" : "ai.subagents";
  const [pref, setPref] = useState<SubagentPref | null>(() => readStored<SubagentPref | null>(`padsync.${key}`, null));
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .getPrefs()
      .then(({ prefs }) => {
        if (!live) return;
        const next = (prefs[key] as SubagentPref | undefined) ?? null;
        setPref(next);
        writeStored(`padsync.${key}`, next);
        setLoading(false);
      })
      .catch(() => { if (live) setError("Could not load permissions. Reopen these settings to try again."); });
    return () => {
      live = false;
    };
  }, [key]);

  const save = (value: SubagentPref) => {
    const next = pipeline ? { ...value, enabled: value.enabled === true, models: value.models ?? {} } : value;
    const before = pref;
    setError("");
    setSaving(true);
    setPref(next);
    api.putPref(key, next).then(() => writeStored(`padsync.${key}`, next)).catch((e: Error) => {
      setPref(before);
      setError(`Could not save which models may be consulted: ${e.message}`);
    }).finally(() => setSaving(false));
  };

  const enabled = pipeline ? pref?.enabled === true : pref?.enabled !== false;
  const models = pref?.models ?? (pipeline ? {} : defaultModels(accounts, disabled));
  const setModel = (account: string, model: string, r: EffortRange | null) => {
    const next = structuredClone(models);
    if (r) (next[account] ??= {})[model] = r;
    else if (next[account]) {
      delete next[account][model];
      if (!Object.keys(next[account]).length) delete next[account];
    }
    save({ ...pref, models: next });
  };
  const allowedCount = Object.values(models).reduce((n, m) => n + Object.keys(m).length, 0);

  const bridge = real ? accounts.find(a => a.bridge)?.bridge : undefined;
  return (
    <fieldset disabled={loading || saving} className="min-w-0" aria-label={pipeline ? "Pipeline consultations" : "Chat consultations"}>
    {!pipeline && <div className="mb-4 overflow-hidden rounded-xl border border-slate-200">
      <div className="space-y-2 bg-slate-50 px-3 py-3">
        <h3 className="text-sm font-semibold text-slate-800">AI on your Mac</h3>
        {!bridge ? <p className="text-xs text-slate-500">Waiting for a capability report from the Mac.</p> : <>
          <div className="flex flex-wrap gap-1.5">
            {(["speech", "lectern", "canvas", "panopto", "calendar"] as const).map(key =>
              <span key={key} className={`rounded-md px-2 py-1 text-xs ${bridge[key] ? "bg-emerald-100 text-emerald-900" : "bg-slate-200 text-slate-600"}`}>
                {key[0].toUpperCase() + key.slice(1)} · {bridge[key] ? "configured" : "off"}
              </span>)}
          </div>
          <div className="space-y-1 text-xs text-slate-600">
            {accounts.map(a => <div className="flex flex-wrap items-center justify-between gap-x-2" key={a.id}>
              <span>{a.label}</span>
              <LiveUsageChip account={a.id} />
              <span>{a.models.length} models{a.bridge?.web && " · web"}{a.bridge?.warm && " · warm chat"}
                {a.bridge?.firstTextMs != null && ` · ${(a.bridge.firstTextMs / 1000).toFixed(1)} s to first text`}</span>
            </div>)}
          </div>
        </>}
        <p className="text-xs text-slate-500">Last reported configuration. Plan readings appear when available. For a background study pack, attach material and send <code>/study topic</code>. For cited research, turn on Web search and send <code>/research topic</code>.</p>
      </div>
      {([
        ["library", "Search across courses", "Share relevant excerpts from synced notebook text, local notes and cached course material with the chat model.", bridge?.library],
        ["python", "Sandboxed Python", "Offer SymPy, NumPy and plots when Run code is on. Downloads packages on first use.", bridge?.python],
        ["warm", "Keep Codex ready", "Reuse the Mac process for plain text chats with Web search and Run code off. These replies use no tools or edits. Turn off course search first.", accounts.some(a => a.bridge?.warm)],
        ["autoRoute", "Choose a model automatically", "Overrides the typed chat model using difficulty, plan headroom and response time. May use any allowed account below.", !!bridge],
        ["verify", "Check difficult answers", "Ask a different allowed model to review complex questions before showing the answer. Uses additional quota.", !!bridge],
      ] as const).map(([key, label, hint, available]) => {
        const needsAgents = key !== "warm";
        const blocked = !available || (needsAgents && (!enabled || !allowedCount));
        return <label key={key} className="flex items-center gap-3 border-t border-slate-100 px-3 py-2">
          <span className="min-w-0 flex-1"><span className="block text-sm font-medium text-slate-800">{label}</span>
            <span className="block text-xs text-slate-500">{hint} {blocked && (available ? "Needs at least one other model allowed below." : "Not available on your Mac.")}</span>
          </span>
          <input type="checkbox" aria-label={label} className="switch shrink-0" disabled={blocked && !pref?.[key]} checked={!!pref?.[key]} onChange={e => save({ ...pref, [key]: e.target.checked })} />
        </label>;
      })}
    </div>}
    <div className="mb-4 rounded-xl border border-slate-200" data-subagents={pipeline ? undefined : true}>
      <div className="flex items-center gap-3 border-b border-slate-100 px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-semibold uppercase tracking-wide text-slate-500">
            {pipeline ? "Other models for the pipeline" : "Other models consulted"}
          </span>
          <span className="block text-xs text-slate-500">
            {pipeline
              ? "Allow topic planning and claim checks to share inputs with the models you choose. Uses extra quota. Saves immediately for new jobs in all courses, independently of chat."
              : "The model you chat with can consult other models (a second opinion, a proof check) and decides with what they return."}
          </span>
        </span>
        <input type="checkbox" className="switch shrink-0" aria-label={pipeline ? "Let the pipeline consult other models" : "Let the chat model consult other models"} checked={enabled} onChange={(e) => save({ ...pref, enabled: e.target.checked })} />
      </div>
      {enabled && (
        <>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b border-slate-100 px-3 py-2 text-sm text-slate-700">
            <label className="flex items-center gap-2">
              At once
              <select className="field h-8 w-auto py-0" value={pref?.maxRunning ?? DEFAULT_MAX_RUNNING} onChange={(e) => save({ ...pref, maxRunning: Number(e.target.value) })}>
                {range(MAX_RUNNING_LIMIT).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-2">
              {pipeline ? "Per step" : "Per reply"}
              <select className="field h-8 w-auto py-0" value={pref?.maxPerTurn ?? DEFAULT_MAX_PER_TURN} onChange={(e) => save({ ...pref, maxPerTurn: Number(e.target.value) })}>
                {range(MAX_PER_TURN_LIMIT).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {pref?.models && (!pipeline || allowedCount > 0) && (
              <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={() => save({ ...pref, models: undefined })}>
                {pipeline ? "Clear selection" : "Reset models"}
              </button>
            )}
          </div>
          {!real ? (
            <p className="px-3 py-2 text-xs text-slate-500">Start AI on your Mac to choose which of your logins&rsquo; models can be consulted.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {accounts.map((a) =>
                a.models
                  .filter((m) => pipeline || !m.more || models[a.id]?.[m.id])
                  .map((m) => {
                    const r = models[a.id]?.[m.id];
                    const efforts = effortsIn(m.efforts);
                    return (
                      <div key={`${a.id}/${m.id}`} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5" data-subagent-model={`${a.id}/${m.id}`}>
                        <label className="flex min-w-36 flex-1 cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            className="switch shrink-0"
                            aria-label={`${pipeline ? "Let the pipeline consult" : "Consult"} ${a.label} ${m.label}`}
                            checked={!!r}
                            onChange={(e) => setModel(a.id, m.id, e.target.checked ? { min: efforts[0] ?? "low", max: efforts.at(-1) ?? "ultra" } : null)}
                          />
                          <span className="min-w-0">
                            <span className="block truncate text-sm text-slate-800">{m.label}</span>
                            <span className="block truncate text-xs text-slate-400">
                              {a.label}
                              {isWorkAccount(a.id) ? " · work login, off unless you turn it on" : ""}
                            </span>
                          </span>
                        </label>
                        {r && efforts.length > 1 && (
                          <span className="flex items-center gap-1 text-xs text-slate-500">
                            Effort
                            <select
                              className="field h-8 w-auto py-0 text-xs"
                              aria-label={`${m.label} lowest effort`}
                              value={efforts.includes(r.min) ? r.min : efforts[0]}
                              onChange={(e) => setModel(a.id, m.id, { min: e.target.value, max: efforts.indexOf(r.max) < efforts.indexOf(e.target.value) ? e.target.value : r.max })}
                            >
                              {efforts.map((x) => <option key={x}>{x}</option>)}
                            </select>
                            to
                            <select
                              className="field h-8 w-auto py-0 text-xs"
                              aria-label={`${m.label} highest effort`}
                              value={efforts.includes(r.max) ? r.max : efforts.at(-1)}
                              onChange={(e) => setModel(a.id, m.id, { min: efforts.indexOf(r.min) > efforts.indexOf(e.target.value) ? e.target.value : r.min, max: e.target.value })}
                            >
                              {efforts.map((x) => <option key={x}>{x}</option>)}
                            </select>
                          </span>
                        )}
                      </div>
                    );
                  }),
              )}
              {!allowedCount && <p className="px-3 py-2 text-xs text-amber-700">Choose at least one model to allow consultations.</p>}
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="px-3 pb-2 text-xs text-rose-700">{error}</p>}
    </div>
    </fieldset>
  );
}
