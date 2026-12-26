// A course pipeline run's AI steps (docs/developer/10-courses-and-pipeline.md, "Watching a run"): one card per
// model call the Mac makes for a course, sent as it streams (bridge/steps.ts), stored beside a chat's
// sub-agent cards (worker/src/api/jobs.ts job_subtasks) and shown on the Sources page
// (src/components/sources/PipelineRun.tsx). Principle 4: nothing the AI does for a course is out of
// sight — what it was given, what it's thinking, what it wrote, and what code kept of it.

import type { Subtask } from "./chat-types";

/** What kind of work a step is, for grouping (in the order a run does them). */
export const RUN_PHASES = ["concepts", "assign", "plan", "coverage", "outline", "maths", "breakdown", "clips", "write", "summary", "check", "personal", "judge"] as const;
export type RunPhase = (typeof RUN_PHASES)[number];

export const PHASE_LABELS: Record<RunPhase, string> = {
  concepts: "Concept tree",
  assign: "Assigning weeks",
  plan: "Planning sources",
  coverage: "Checking coverage",
  outline: "Mapping textbooks",
  maths: "Reading maths",
  breakdown: "Picking passages",
  clips: "Tidying lecture clips",
  write: "Writing",
  summary: "Week summaries",
  check: "Checking against sources",
  personal: "For you",
  judge: "Judging quality",
};

/** A step's state in the vocabulary's words (L-038, L-269). The Mac app's are in MacRunWords. */
export const STATUS_LABELS: Record<Subtask["status"], string> = {
  queued: "Waiting",
  running: "Running",
  done: "Finished",
  error: "Failed",
  cancelled: "Stopped",
};

/** The most of each stored per step; the Mac keeps the end of what streams, the start of what it wrote. */
export const MAX_STEP_THINKING = 12_000;
export const MAX_STEP_OUTPUT = 12_000;
export const MAX_STEP_OUTCOME = 6_000;

/** A step (id a1, a2…), or a sub-agent a step consulted (a12t1: no phase, thinking or inputs). */
export interface RunStep extends Subtask {
  phase?: RunPhase;
  source?: { id: string; name: string };
  /** Its thinking as it streams (the end, when long). */
  thinking?: string;
  /** What it was given: file names and sizes. */
  inputs?: { name: string; chars: number }[];
  /** What code made of what it wrote: kept, dropped and why (Markdown). */
  outcome?: string;
}

/** The step a sub-agent card belongs to ("a12t1" → "a12"), or null for a step itself. */
export function stepParent(id: string): string | null {
  const m = /^(a\d+)t\d+$/.exec(id);
  return m ? m[1] : null;
}

/** Merges a delta of changed cards into what's known (by id; the newer wins). */
export function mergeSteps(prev: RunStep[], incoming: RunStep[]): RunStep[] {
  if (!incoming.length) return prev;
  const byId = new Map(prev.map((s) => [s.id, s]));
  for (const s of incoming) byId.set(s.id, s);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || num(a.id) - num(b.id));
}

const num = (id: string) => Number(/\d+/.exec(id)?.[0] ?? 0);

export interface StepGroup {
  phase: RunPhase | "other";
  label: string;
  steps: (RunStep & { subagents: RunStep[] })[];
  running: number;
  failed: number;
  /** First start to last end (or now, while running), ms. */
  ms: number;
}

/**
 * The run's steps in groups by phase, in the order the run reached them: a phase that comes back
 * later (the next week's writing after this week's check) continues its earlier group rather
 * than opening a new one, so the list reads as the pipeline's stages.
 */
export function groupSteps(steps: RunStep[], now = Date.now()): StepGroup[] {
  const subs = new Map<string, RunStep[]>();
  for (const s of steps) {
    const p = stepParent(s.id);
    if (p) subs.set(p, [...(subs.get(p) ?? []), s]);
  }
  const groups = new Map<string, StepGroup>();
  for (const s of steps) {
    if (stepParent(s.id)) continue;
    const phase = s.phase ?? "other";
    const g = groups.get(phase) ?? { phase, label: phase === "other" ? "Other" : PHASE_LABELS[phase], steps: [], running: 0, failed: 0, ms: 0 };
    g.steps.push({ ...s, subagents: subs.get(s.id) ?? [] });
    groups.set(phase, g);
  }
  for (const g of groups.values()) {
    g.running = g.steps.filter((s) => s.status === "queued" || s.status === "running").length;
    g.failed = g.steps.filter((s) => s.status === "error").length;
    const starts = g.steps.map((s) => s.startedAt ?? s.createdAt);
    const ends = g.steps.map((s) => s.endedAt ?? (s.status === "running" || s.status === "queued" ? now : s.startedAt ?? s.createdAt));
    g.ms = Math.max(0, Math.max(...ends) - Math.min(...starts));
  }
  return [...groups.values()];
}

/** "12s", "3m 05s", "1h 02m". */
export function duration(ms: number): string {
  const t = Math.max(0, Math.round(ms / 1000));
  if (t < 60) return `${t}s`;
  if (t < 3600) return `${Math.floor(t / 60)}m ${String(t % 60).padStart(2, "0")}s`;
  return `${Math.floor(t / 3600)}h ${String(Math.floor((t % 3600) / 60)).padStart(2, "0")}m`;
}

/** The last non-empty line of streamed text, for a running step's one-line live view. */
export function lastLine(text: string | undefined, max = 160): string {
  const lines = (text ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const l = lines.at(-1) ?? "";
  return l.length > max ? `…${l.slice(-max)}` : l;
}

/** Changed steps of a job since `since` (ms on the server's clock); `at` is the cursor for the next ask. */
export async function fetchRunSteps(jobId: string, since = 0): Promise<{ steps: RunStep[]; at: number }> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/steps?since=${since}`, { cache: "no-store" });
  if (res.status === 404) return { steps: [], at: since };
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as { steps: RunStep[]; at: number };
}
