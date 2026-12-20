import type { ClaimedJob, JobOptions } from "./lib.ts";
import type { AllowedAgent, SubagentPolicy } from "./subagent-policy.ts";

export function demanding(question: string) {
  return question.length > 450 || /\b(prove|proof|derive|verify|debug|evaluate|solve|compare|analy[sz]e|justify|counterexample)\b/i.test(question);
}

const times = new Map<string, number>();
export function observeLatency(ref: string, ms: number) {
  if (ms > 0 && Number.isFinite(ms)) times.set(ref, Math.round((times.get(ref) ?? ms) * .7 + ms * .3));
}
export function latency(ref: string) { return times.get(ref); }

export function chooseModel(policy: SubagentPolicy, job: ClaimedJob, options: JobOptions, left: (account: string) => number | undefined, review = false) {
  if (!policy.enabled) return;
  const hard = review || demanding(job.question);
  const eligible = policy.agents.filter(a => !job.subagents?.disabled[a.account]?.includes(a.model)
    && (left(a.account) ?? 100) >= 5
    && (!review || (options.model ? a.model !== options.model : a.agent !== job.agent))
    && (!options.webSearch || a.agent !== "antigravity"));
  const score = (a: AllowedAgent) => {
    const fast = /mini|flash|haiku|nano|instant/i.test(a.model);
    const strong = /opus|pro\b|large|thinking/i.test(a.model);
    const fit = hard ? (fast ? -40 : strong ? 20 : 10) : fast ? 25 : 0;
    const delay = Math.min(30, (latency(a.ref) ?? 4000) / 500);
    return fit + (left(a.account) ?? 50) * .35 - delay + (review && a.agent !== job.agent ? 15 : 0);
  };
  return eligible.sort((a, b) => score(b) - score(a))[0];
}

export function warmEligible(job: ClaimedJob, o: JobOptions) {
  return job.kind === "chat" && job.agent === "codex" && job.subagents?.pref?.warm
    && !job.options?.followup && !o.dialogue && !o.allowCode && !o.webSearch
    && !job.files?.some(f => f.path !== "README.md") && !job.uploads?.length && !job.image && !job.context?.trim() && !job.subagents.pref.library;
}
