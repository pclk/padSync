import type { CourseJob, CourseJobProgress, RunRecord } from "./course-jobs";
import type { PipelineJob, PipelineStep } from "./pipeline";

export type RemoteRun = PipelineJob & { question: string; options?: { pipelineStep?: PipelineStep } };
export type FinishedStatus = "done" | "error" | "cancelled";

export async function fetchPipelineRuns(courseId: string, signal?: AbortSignal): Promise<RemoteRun[]> {
  const response = await fetch("/api/jobs?notebookId=" + encodeURIComponent(courseId), { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load run history.");
  const { jobs }: { jobs: (RemoteRun & { kind: string })[] } = await response.json();
  return jobs.filter(job => job.kind === "pipeline");
}

// Only older jobs need the original English title.
function legacyStep(title = ""): PipelineStep {
  if (title.startsWith("Plan source reading")) return "plan";
  if (title.startsWith("Assign source weeks")) return "assign";
  if (title.startsWith("Propose")) return "concepts";
  if (title.startsWith("Process")) return "process";
  return "pages";
}

export function pipelineRuns(
  history: RunRecord[], jobs: (CourseJob & Partial<CourseJobProgress>)[], remote: RemoteRun[],
  chosen?: string, finished?: ReadonlyMap<string, FinishedStatus>,
) {
  const records = new Map(history.map(run => [run.jobId, run]));
  for (const job of jobs) {
    if (job.kind !== "scan" && !records.has(job.id)) records.set(job.id, { jobId: job.id, kind: job.kind, at: job.at });
  }
  for (const job of remote) {
    if (!records.has(job.id)) records.set(job.id, {
      jobId: job.id, kind: job.options?.pipelineStep ?? legacyStep(job.question), at: Date.parse(job.createdAt) || 0,
    });
  }
  const runs = [...records.values()].sort((a, b) => b.at - a.at).map(record => {
    const local = jobs.find(job => job.id === record.jobId);
    const server = remote.find(job => job.id === record.jobId);
    // Workspace updates can finish a run while the course list still says running
    // and the device that started it is applying the result.
    const status = finished?.get(record.jobId) ?? server?.status ?? (local ? "running" : "done");
    const live = status === "running" || status === "queued" || (status === "uploading" && !!local);
    return {
      ...record, status, observed: !local && live, live, title: server?.question || record.kind,
      queued: live && (local?.status ? local.status !== "running" : status === "queued"),
      output: server?.error || local?.output || server?.output,
    };
  });
  const selected = runs.find(run => run.jobId === chosen) ?? runs.find(run => run.live && !run.observed)
    ?? runs.find(run => run.live) ?? runs[0];
  return { runs, selected };
}
