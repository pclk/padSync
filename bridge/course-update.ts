// A single CLI invocation can outlast a chat turn. No saved credentials or
// additional permissions. Every action still goes through the desktop.
import type { ToolResult } from "./harness.ts";

type Call = (name: string, args: Record<string, unknown>) => Promise<ToolResult>;
type Reviews = { topics?: string; readingPlan?: string; updates: { jobId: string }[] };
type State = { topics: number; active: { jobId: string; parentJobId?: string }[]; reviews: Reviews };
type Status = State & { status: string; collecting: boolean; error?: string; notes?: string };
type Options = { courseId: string; approveTopics?: boolean; approvePlan?: boolean; applyChanges?: boolean };

export async function updateCourse(call: Call, opts: Options, report: (job: string) => void) {
  const { courseId } = opts;
  const jobs: string[] = [];
  const request = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const read = async (extra: Record<string, unknown>) => {
      const r = await call(name, { courseId, ...args, ...extra });
      if (r.isError) throw new Error(name + ": " + r.text);
      return JSON.parse(r.text);
    };
    let page = await read({});
    if (typeof page?.fragment !== "string") return page;
    let json = page.fragment;
    while (page.nextOffset != null) {
      if (page.nextOffset !== json.length) throw new Error("Result changed. Check course state.");
      page = await read({ offset: page.nextOffset });
      if (typeof page.fragment !== "string") throw new Error("Result changed. Check course state.");
      json += page.fragment;
    }
    return JSON.parse(json);
  };
  const deadline = Date.now() + 6 * 3600_000;
  const run = async (name: string, args = {}) => {
    const { jobId } = await request<{ jobId: string }>(name, args);
    if (!jobId) throw new Error("Missing job receipt. Check the course before retrying.");
    const pending = [jobId];
    while (pending.length) {
      const current = pending.shift()!;
      if (jobs.includes(current)) continue;
      jobs.push(current);
      report(current);
      for (;;) {
        if (Date.now() >= deadline) throw new Error("Update still in progress. Check job " + current);
        const state = await request<Status>("get_job_status", { jobId: current, waitSeconds: 12 });
        if (state.collecting) continue;
        if (state.status !== "done") throw new Error(current + " " + (state.error || state.status));
        for (const next of state.active) {
          if (!next.parentJobId || !jobs.includes(next.parentJobId)) throw new Error("A separate job started. Check the course before continuing.");
          pending.push(next.jobId);
        }
        break;
      }
    }
    return jobId;
  };
  const finish = async (state: string) => ({ courseId, state, jobs, verification: await request("verify_results") });
  const summary = () => request<State>("get_course");
  const before = await summary();
  const reviews = before.reviews;
  // Never adopt an unrelated review, even when unattended approval was requested.
  if (before.active.length || reviews.topics || reviews.readingPlan || reviews.updates.length)
    return finish("already_busy_or_awaiting_review");
  const scanId = await run("scan_sources");
  const scan = await request<{ found: boolean; complete?: boolean; files: unknown[] }>("get_job_status", { jobId: scanId, view: "result" });
  if (!scan?.found || scan.complete === false) return finish("incomplete_scan");
  if (!scan.files.length) return finish("no_files");
  if (!(await summary()).topics) {
    const jobId = await run("propose_topics");
    if ((await summary()).reviews.topics !== jobId || !opts.approveTopics) return finish("review_topics");
    await request("approve_topics", { jobId, decision: "approve" });
    if (!(await summary()).topics) return finish("no_topics");
  }
  const estimate = await request<{ files: string[] }>("estimate_cost");
  if (!estimate.files.length) return finish("no_eligible_files");
  const jobId = await run("process_files");
  const plan = (await summary()).reviews.readingPlan;
  if (plan) {
    if (!opts.approvePlan || plan !== jobId) return finish("review_reading_plan");
    await run("review_reading_plan", { jobId: plan, decision: "approve" });
  }
  for (const update of (await summary()).reviews.updates) {
    if (!opts.applyChanges || !jobs.includes(update.jobId)) return finish("review_changes");
    const { signature } = await request<{ signature: string }>("preview_changes", { jobId: update.jobId });
    await request("apply_changes", { jobId: update.jobId, decision: "apply", signature });
  }
  return finish("collected");
}
