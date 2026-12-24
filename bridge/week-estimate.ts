// A local, read-only look at the work a Sources week would do. No queue, PDF
// extraction, uploads or model calls. A missing cache entry is never a free run.
import type { CatalogAccount } from "./catalog.ts";
import { cleanOptions } from "./lib.ts";
import { liveRoute, pipelineChoices, type Choice } from "./pipeline-fallback.ts";
import { runPipeline, type PipelineRequest, type WeekWork } from "./pipeline.ts";
import type { PipelineUsage } from "./pipeline-tokens.ts";

type Run = { jobId: string; tokenUsage?: PipelineUsage; revision?: { week: number; topic: string } };
interface History {
  history?: { lesson: number; textbook: number };
  runs: Run[];
  last?: { jobId: string; steps: { title: string; status: string; phase?: string }[] };
}

const number = (n: number) => n.toLocaleString("en-US");
const total = (u: { input: number; output: number }) => u.input + u.output;
const complete = (u?: PipelineUsage): u is PipelineUsage =>
  !!u && u.calls > 0 && u.calls === u.reported && !u.cacheAmbiguous && !u.fallbackModels?.length;
const about = (n: number) => {
  const unit = n >= 10000 ? 1000 : n >= 1000 ? 100 : 1;
  return "Est. " + number(Math.round(n / unit) * unit) + " tokens";
};

// Older bridges combined lesson and picture checks. Only use a legacy total if
// the completed call log accounts for every single call as a textbook image task.
function bookSample({ runs, last }: History) {
  for (const { jobId, tokenUsage: u } of runs) {
    if (!complete(u)) continue;
    if (u.bookChecks?.parts) return u.bookChecks;
    if (last?.jobId !== jobId || u.phases.check?.calls !== u.calls || last.steps.length !== u.calls) continue;
    let parts = 0;
    for (const step of last.steps) {
      const match = /^Week \d+: look over (\d+) textbook cuttings?( again)?,/.exec(step.title);
      if (step.status !== "done" || step.phase !== "check" ||
        (!match && !/^Week \d+: cut p[\d, p]+ from the textbook again/.test(step.title))) { parts = 0; break; }
      if (match && !match[2]) parts += Number(match[1]);
    }
    if (parts) return { parts, input: u.input, output: u.output };
  }
}

export function weekPrices(week: number, work: WeekWork, previous: History) {
  const { checked, unchecked, pick, unknown, missing } = work;
  const sample = bookSample(previous);
  const checks = !unchecked ? 0 : sample && total(sample) * unchecked / sample.parts;
  const { lesson, textbook } = previous.history ?? {};
  const cost = (n: number | undefined, detail: string, unavailable = "Token estimate unavailable") =>
    ({ label: n === undefined ? unavailable : n === 0 ? "0 AI tokens expected" : about(n), detail });
  const checkText = unchecked ? [
    unchecked + " textbook excerpts need image checks.",
    sample ? "Based on " + number(total(sample)) + " tokens for " + sample.parts + " excerpts (" +
      number(sample.input) + " input, " + number(sample.output) + " output). Repairs can change the total."
      : "The cost depends on how many images need to be cropped and checked again.",
  ].join(" ") : checked ? "Checks for " + checked + " textbook excerpts are saved." : "";
  const uncertain = unknown || pick || missing.length > 0;
  const warning = unknown ? "Some saved material could not be verified." :
    pick ? "Textbook selections may need to be made and checked." :
    missing.length ? "Some writing or checks are missing or out of date." : "";
  const join = (...lines: string[]) => lines.filter(Boolean).join(" ");
  const rebuild = cost(uncertain ? undefined : checks,
    join(!unknown && !missing.length ? "The saved lesson can be reused." : "", checkText, warning), unchecked ? unchecked + " excerpts need checks" : "Tokens vary with missing work");
  const basis = lesson ? "Week " + week + " writing, summary and lesson checks used " + number(lesson) + " tokens." :
    "No measured writing cost for this week yet.";
  const rewrite = cost(!uncertain && lesson && checks !== undefined ? lesson + checks : undefined,
    join(basis, checkText, warning));
  const reselect = cost(undefined, join(basis, textbook ? "Selecting excerpts used " + number(textbook) + " tokens." : "",
    "New selections may need image checks. Their cost is unknown until the excerpts are chosen."),
    lesson && textbook ? about(lesson + textbook) + " + image checks" : "Tokens vary with new excerpts");
  const revise = (topic: string) => {
    const run = previous.runs.find(r => r.revision?.week === week && r.revision.topic === topic && complete(r.tokenUsage));
    const usage = run?.tokenUsage;
    const edits = usage && total(usage) - (usage.bookChecks ? total(usage.bookChecks) : 0);
    return cost(!uncertain && edits && checks !== undefined ? edits + checks : undefined,
      join(edits ? "The last edit at this scope used " + number(edits) + " tokens before textbook checks." :
        "No past edit at this scope. Usage depends on the request, relevant slides and changed passages.",
      checkText, warning), unchecked ? "Edit + " + unchecked + " image checks" : "Tokens vary by request");
  };
  return { week, rebuild, rewrite, reselect, revise: revise(""),
    topics: [...new Set(previous.runs.flatMap(r => r.revision?.week === week && r.revision.topic ? [r.revision.topic] : []))]
      .map(id => ({ id, ...revise(id) })), otherTopic: revise("*") };
}

export function reviewerKey(route: ReturnType<typeof liveRoute>, req: { roles?: PipelineRequest["roles"]; policy?: { separateReview?: boolean } }) {
  return JSON.stringify((route.byRole?.reviewer ?? route.choices).map(c =>
    [c.agent, c.options.account, c.options.model, c.options.effort, req.roles?.reviewer?.effort, req.policy?.separateReview]));
}

export async function estimateWeek(root: string, input: History & {
  job: Choice & { files: { text: string }[] }; accounts: CatalogAccount[]; disabled: Record<string, string[]>; fallback: boolean;
}) {
  const { job, accounts, disabled } = input;
  const req = JSON.parse(job.files[0].text) as PipelineRequest & { fallbacks?: unknown };
  const week = req.weeksToRender?.[0];
  if (week === undefined || !Number.isSafeInteger(week)) throw new Error("Choose a week.");
  const primary = { agent: job.agent, options: cleanOptions(job.agent, job.options) };
  const choices = pipelineChoices(primary, req.fallbacks, accounts, disabled);
  const route = liveRoute(primary, choices, req.policy?.mechanicalModel, !!req.policy?.separateReview, undefined, accounts, disabled, req.roles);
  const estimate: WeekWork = { missing: [], checked: 0, unchecked: 0, pick: false, unknown: input.fallback || !!route.error || !!route.unavailable?.reviewer };
  // No tool can generate a missing file. Even a caught extractor error must rule out a zero estimate.
  const unavailable = async (): Promise<never> => { estimate.unknown = true; throw new Error("Not saved"); };
  const result = await runPipeline(req, {
    root, estimate, reviewer: reviewerKey(route, req), agent: unavailable, extract: unavailable,
    progress: () => {}, pictures: { send: unavailable },
    books: { outline: unavailable, text: unavailable, lines: unavailable, clips: unavailable, sheets: unavailable, ruled: unavailable },
  });
  if (result.deferredWeeks.length || result.warnings.length || !req.pictures ||
      req.weekScope && !req.weekScope.includes(week)) estimate.unknown = true;
  return weekPrices(week, estimate, input);
}
