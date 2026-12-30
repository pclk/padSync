// Which models a lead model may call on as sub-agents, and at what effort (docs/developer/09-chat-and-voice.md). The
// synced prefs are "ai.subagents" for chat and "ai.pipelineSubagents" for course runs. The bridge enforces them
// whatever the lead asks for, and padSync shows it. No imports: the app uses this file as it is
// (src/lib/subagents.ts), like speech-text.ts.

export const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "ultra"];

export interface EffortRange {
  min: string;
  max: string;
}

/** The pref as saved. Unset `models`: the defaults below. */
export interface SubagentPref {
  library?: boolean;
  warm?: boolean;
  autoRoute?: boolean;
  verify?: boolean;
  python?: boolean;
  /** Chat defaults on. Pipeline steps require explicit permission and a list of allowed models. */
  enabled?: boolean;
  /** account id → model id → allowed efforts. A model that isn't listed can't be a sub-agent. */
  models?: Record<string, Record<string, EffortRange>>;
  /** Sub-agents running at once for one lead. */
  maxRunning?: number;
  /** Sub-agents one lead turn may start in all. */
  maxPerTurn?: number;
}

export interface PolicyModel {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
  more?: boolean;
}

export interface PolicyAccount {
  id: string;
  agent: string;
  label: string;
  defaultEffort?: string;
  models: PolicyModel[];
}

/** One model a lead may use, with the efforts it may ask for (low to high). */
export interface AllowedAgent {
  /** "account/model", what the lead passes to spawn_agent. */
  ref: string;
  account: string;
  agent: string;
  accountLabel: string;
  model: string;
  modelLabel: string;
  efforts: string[];
  /** The effort used when the lead names none: the model's default if allowed, else the nearest. */
  defaultEffort?: string;
}

export interface SubagentPolicy {
  enabled: boolean;
  agents: AllowedAgent[];
  maxRunning: number;
  maxPerTurn: number;
}

export const DEFAULT_MAX_RUNNING = 3;
export const DEFAULT_MAX_PER_TURN = 6;
export const MAX_RUNNING_LIMIT = 6;
export const MAX_PER_TURN_LIMIT = 12;

/** A work login ("claude_work", "codex_work", "antigravity_work") is off by default, so its quota is never spent unasked. */
export const isWorkAccount = (id: string) => /(^|_)work$/.test(id);

const rank = (e: string) => EFFORT_ORDER.indexOf(e);

/** A model's efforts within a range, low to high. */
export function effortsIn(efforts: string[], range?: EffortRange): string[] {
  const sorted = [...efforts].filter((e) => rank(e) >= 0).sort((a, b) => rank(a) - rank(b));
  if (!range) return sorted;
  return sorted.filter((e) => rank(e) >= rank(range.min) && rank(e) <= rank(range.max));
}

/** The allowed effort nearest to the one wanted (ties go lower), or undefined when the model has none. */
export function clampEffort(allowed: string[], wanted?: string): string | undefined {
  if (!allowed.length) return undefined;
  if (!wanted || rank(wanted) < 0) return undefined;
  if (allowed.includes(wanted)) return wanted;
  return [...allowed].sort((a, b) => Math.abs(rank(a) - rank(wanted)) - Math.abs(rank(b) - rank(wanted)) || rank(a) - rank(b))[0];
}

/** Chat defaults to every model it offers on personal logins, at any effort. */
export function defaultModels(accounts: PolicyAccount[], disabled: Record<string, string[]> = {}): Record<string, Record<string, EffortRange>> {
  const out: Record<string, Record<string, EffortRange>> = {};
  for (const a of accounts) {
    if (isWorkAccount(a.id)) continue;
    for (const m of a.models) {
      if (m.more || disabled[a.id]?.includes(m.id)) continue;
      const efforts = effortsIn(m.efforts);
      (out[a.id] ??= {})[m.id] = { min: efforts[0] ?? "low", max: efforts.at(-1) ?? "ultra" };
    }
  }
  return out;
}

const clampInt = (v: unknown, fallback: number, max: number) => (typeof v === "number" && Number.isFinite(v) ? Math.max(1, Math.min(max, Math.round(v))) : fallback);

/** The setting applied to the Mac's logins: the models a lead may use now, and its limits. */
export function resolvePolicy(accounts: PolicyAccount[], pref: SubagentPref | null | undefined, disabled: Record<string, string[]> = {}): SubagentPolicy {
  const models = pref?.models ?? defaultModels(accounts, disabled);
  const agents: AllowedAgent[] = [];
  for (const a of accounts) {
    for (const m of a.models) {
      const range = models[a.id]?.[m.id];
      if (!range) continue;
      const efforts = effortsIn(m.efforts, range);
      // A range that leaves none of the model's efforts: the model has efforts, just not these.
      if (m.efforts.length && !efforts.length) continue;
      const preferred = m.defaultEffort ?? a.defaultEffort ?? "medium";
      agents.push({
        ref: `${a.id}/${m.id}`, account: a.id, agent: a.agent, accountLabel: a.label, model: m.id, modelLabel: m.label, efforts,
        ...(efforts.length ? { defaultEffort: clampEffort(efforts, preferred) ?? efforts[0] } : {}),
      });
    }
  }
  return {
    enabled: pref?.enabled !== false && agents.length > 0,
    agents,
    maxRunning: clampInt(pref?.maxRunning, DEFAULT_MAX_RUNNING, MAX_RUNNING_LIMIT),
    maxPerTurn: clampInt(pref?.maxPerTurn, DEFAULT_MAX_PER_TURN, MAX_PER_TURN_LIMIT),
  };
}

/** Never inherit chat's defaults, even when a previous Worker sent chat permissions with a course job. */
export function pipelinePolicy(accounts: PolicyAccount[], settings?: { scope?: "pipeline"; pref: SubagentPref | null }) {
  if (settings?.scope !== "pipeline" || settings.pref?.enabled !== true || !settings.pref.models) return null;
  return resolvePolicy(accounts, settings.pref);
}

/** The allowed agent a lead named: "account/model", or just a model id when only one login has it. */
export function findAgent(policy: SubagentPolicy, ref: string): AllowedAgent | { error: string } {
  const exact = policy.agents.find((a) => a.ref === ref);
  if (exact) return exact;
  const byModel = policy.agents.filter((a) => a.model === ref);
  if (byModel.length === 1) return byModel[0];
  if (byModel.length > 1) return { error: `"${ref}" is on more than one login; name one of ${byModel.map((a) => a.ref).join(", ")}` };
  return { error: `"${ref}" isn't allowed as a sub-agent. Allowed: ${policy.agents.map((a) => a.ref).join(", ") || "none"}` };
}
