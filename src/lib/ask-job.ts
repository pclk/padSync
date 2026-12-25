import type { BundleFile } from "./context";
import { pipelineJobModel } from "./task-models";

// A job for the Mac's AI that writes a JSON file in `out/` (practice, diagnostics, transfer
// problems, assessments): asked once, then read back when it finishes.

export type Submit = (body: unknown) => Promise<{ id: string }>;
export const submitJob: Submit = async (body) => {
  const r = await fetch("/api/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.job?.id) throw new Error(d.error ?? "Couldn't reach the Mac. Check your connection and that padSync's bridge is running.");
  return { id: d.job.id };
};

/** The bridge gives only a job that came with files an `out/` to write in. */
const NO_FILES: BundleFile = { path: "README.md", mime: "text/markdown", text: "No other files come with this question." };

/** Asks for `question` with `files`; the answer is expected in `out/<name>`. */
export async function askForJson(notebookId: string, question: string, files: unknown[], submit: Submit = submitJob): Promise<string> {
  const model = await pipelineJobModel();
  return (await submit({ kind: "ask", notebookId, agent: model.agent, options: { ...model.options, allowEdits: true }, question, files: files.length ? files : [NO_FILES] })).id;
}

/** An invalid answer cannot be fixed by retrying a local save. */
export class InvalidJobResult extends Error {}

export type JobRead = { status: "running" } | { status: "done"; text: string } | { status: "failed"; error: string };
export type Fetch = (jobId: string) => Promise<{ ok: boolean; job?: { status: string; error?: string; resultFiles?: { path: string; text?: string }[] } }>;
export const fetchJob: Fetch = async (jobId) => {
  const r = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`).catch(() => null);
  return { ok: !!r?.ok, ...(r?.ok ? await r.json().catch(() => ({})) : {}) };
};

/** Where a job is: still running, done with `out/<name>`'s text, or failed. */
export async function readJob(jobId: string, name: string, get: Fetch = fetchJob): Promise<JobRead> {
  const r = await get(jobId);
  if (!r.ok || !r.job || !["done", "error", "cancelled"].includes(r.job.status)) return { status: "running" };
  const file = r.job.resultFiles?.find((f) => f.path.endsWith(name));
  if (r.job.status !== "done" || !file?.text) return { status: "failed", error: r.job.error || `The Mac didn't write ${name}.` };
  return { status: "done", text: file.text };
}
