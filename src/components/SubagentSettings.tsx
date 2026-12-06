"use client";

import { useEffect, useState } from "react";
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

const KEY = "ai.subagents";
const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

/**
 * Settings → Models → Sub-agents: which models the chat model may consult, at what effort, and how
 * many at once (docs/developer/09-chat-and-voice.md). The Mac enforces it whatever the chat model asks for.
 */
export function SubagentSettings({ accounts, real, disabled }: { accounts: CatalogAccount[]; real: boolean; disabled: DisabledModels }) {
  const [pref, setPref] = useState<SubagentPref | null>(() => readStored<SubagentPref | null>(`padsync.${KEY}`, null));
  const [error, setError] = useState("");

  useEffect(() => {
    let live = true;
    api
      .getPrefs()
      .then(({ prefs }) => {
        if (!live) return;
        const next = (prefs[KEY] as SubagentPref | undefined) ?? null;
        setPref(next);
        writeStored(`padsync.${KEY}`, next);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  const save = (next: SubagentPref | null) => {
    const before = pref;
    setError("");
    setPref(next);
    writeStored(`padsync.${KEY}`, next);
    api.putPref(KEY, next).catch((e: Error) => {
      setPref(before);
      writeStored(`padsync.${KEY}`, before);
      setError(`Could not save the sub-agent setting: ${e.message}`);
    });
  };

  const enabled = pref?.enabled !== false;
  // Until the student changes a model, the defaults apply (and follow new models the Mac finds).
  const models = pref?.models ?? defaultModels(accounts, disabled);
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

  return (
    <div className="mb-4 rounded-xl border border-slate-200" data-subagents>
      <div className="flex items-center gap-3 border-b border-slate-100 px-3 py-2">
        <span className="min-w-0 flex-1">
          <span className="block text-xs font-semibold uppercase tracking-wide text-slate-500">Sub-agents</span>
          <span className="block text-xs text-slate-500">
            The model you chat with can consult other models (a second opinion, a proof check) and decides with what they return.
          </span>
        </span>
        <input type="checkbox" className="switch shrink-0" aria-label="Let the chat model consult other models" checked={enabled} onChange={(e) => save({ ...pref, enabled: e.target.checked })} />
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
              Per reply
              <select className="field h-8 w-auto py-0" value={pref?.maxPerTurn ?? DEFAULT_MAX_PER_TURN} onChange={(e) => save({ ...pref, maxPerTurn: Number(e.target.value) })}>
                {range(MAX_PER_TURN_LIMIT).map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </label>
            {pref?.models && (
              <button type="button" className="btn btn-ghost btn-sm ml-auto" onClick={() => save({ ...pref, models: undefined })}>
                Reset models
              </button>
            )}
          </div>
          {!real ? (
            <p className="px-3 py-2 text-xs text-slate-500">Start the Mac bridge to choose which of your logins&rsquo; models can be sub-agents.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {accounts.map((a) =>
                a.models
                  .filter((m) => !m.more || models[a.id]?.[m.id])
                  .map((m) => {
                    const r = models[a.id]?.[m.id];
                    const efforts = effortsIn(m.efforts);
                    return (
                      <div key={`${a.id}/${m.id}`} className="flex min-h-11 flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5" data-subagent-model={`${a.id}/${m.id}`}>
                        <label className="flex min-w-0 flex-1 cursor-pointer items-center gap-2">
                          <input
                            type="checkbox"
                            className="switch shrink-0"
                            aria-label={`${a.label} ${m.label} as a sub-agent`}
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
              {!allowedCount && <p className="px-3 py-2 text-xs text-amber-700">No model is allowed, so the chat model can&rsquo;t consult any.</p>}
            </div>
          )}
        </>
      )}
      {error && <p className="px-3 pb-2 text-xs text-rose-700">{error}</p>}
    </div>
  );
}
