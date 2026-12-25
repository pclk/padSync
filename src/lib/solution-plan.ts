import { askForJson, readJob, type Fetch, type Submit } from "./ask-job";
import type { BundleFile } from "./context";
import { PRACTICE_TAG } from "./study-file";
import type { SectionEntity } from "./types";

// A problem's hidden solution plan (docs/developer/11-studying.md, "Coaching a problem"). When a
// problem page is opened (a problem set, a diagnostic exercise, practice, a follow-up check), the
// Mac works the problem once in the background on a reasoning model (Tier 2) and writes
// `out/solution-plan.json`: its key moves, each with the warrant that makes it hold and the traps,
// and a canonical solution. The live tutor (Tier 1) gets it as `solution-plan.md` — strictly a
// reference for checking the student's steps, never to be read out — so it can confirm a step or two
// of ink and speech at a time without working the maths out mid-sentence. The chat's hint card shows
// the moves as pills and reveals one move at a time, the full solution only when asked.
//
// Kept on this device (localStorage) and cached on the Mac by problem and content hash
// (bridge/solution-plans.ts): nothing is synced, no record or table changes.

export interface ProblemSolutionPlan {
  problemId: string;
  conceptId: string;
  keyMoves: Array<{ id: string; label: string; warrant: string; commonTraps?: string[] }>;
  canonicalSolution: string;
}

// Checked by hand rather than with zod: the chat's messages import this, and zod stays out of the
// notebook's start-up (tests/startup-imports.test.ts).
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.length <= max ? v.trim() : null);

/** The plan the Mac wrote, checked (ids made unique); null when it isn't one. */
export function parseSolutionPlan(text: string, problemId: string, conceptId: string): ProblemSolutionPlan | null {
  let raw: { keyMoves?: unknown; canonicalSolution?: unknown };
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```\s*$/g, ""));
  } catch {
    return null;
  }
  const solution = str(raw?.canonicalSolution, 20_000);
  if (!solution || !Array.isArray(raw.keyMoves) || !raw.keyMoves.length || raw.keyMoves.length > 8) return null;
  const seen = new Set<string>();
  const keyMoves: ProblemSolutionPlan["keyMoves"] = [];
  for (const [i, m] of (raw.keyMoves as Record<string, unknown>[]).entries()) {
    const id0 = str(m?.id, 20), label = str(m?.label, 300), warrant = str(m?.warrant, 1200);
    if (!id0 || !label || !warrant) return null;
    const traps = Array.isArray(m.commonTraps) ? m.commonTraps.map((t) => str(t, 400)).filter((t): t is string => !!t).slice(0, 5) : [];
    const id = seen.has(id0) ? `m${i + 1}` : id0;
    seen.add(id);
    keyMoves.push({ id, label, warrant, ...(traps.length ? { commonTraps: traps } : {}) });
  }
  return { problemId, conceptId, keyMoves, canonicalSolution: solution };
}

export const SOLUTION_PLAN_PROMPT = [
  "Work the problem in `problem.md` (the course's notation; `solution.md`, when present, is the official solution) and plan how a tutor should check a student's attempt.",
  "Write `out/solution-plan.json` as JSON: { \"keyMoves\": [ { \"id\": \"m1\", \"label\": \"the move in a few words\", \"warrant\": \"why this step is valid: the definition, theorem or fact it rests on\", \"commonTraps\": [\"a typical mistake at this step\"] } ], \"canonicalSolution\": \"the full worked solution\" }.",
  "Rules: 2–6 key moves in the order a solution makes them; each is a step a student must make, not arithmetic. Maths in LaTeX inside \\( … \\). Check every step; if the official solution has an error, follow the correct reasoning. Write nothing else.",
].join("\n");

/** What's sent to the Mac to ask for the plan; the request file lets the bridge serve it from its cache. */
export const PLAN_REQUEST_FILE = "solution-plan.request.json";

/** A problem section's text: its blocks' text, in order. */
export function problemText(section: Pick<SectionEntity, "data">): string {
  return section.data.blocks.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n\n");
}

/** Two FNV-1a (32-bit) hashes of the problem and its solution: a plan stays valid while neither changes. */
export function contentHash(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x050c5d1f;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x01000193) ^ (b >>> 15);
  }
  return (a >>> 0).toString(16).padStart(8, "0") + (b >>> 0).toString(16).padStart(8, "0");
}

export const planHash = (section: Pick<SectionEntity, "data">) => contentHash(`${problemText(section)}\n---\n${section.data.solution ?? ""}`);

/** Problems worth planning: a problem page with a concept and some text. Practice from your conversations comes with its solution, and opening it asks the Mac for nothing. */
export function wantsPlan(section: Pick<SectionEntity, "data">, conceptId: string | null): conceptId is string {
  return section.data.kind === "problem" && !!conceptId && !section.data.tags?.includes(PRACTICE_TAG) && problemText(section).trim().length > 0;
}

// ── This device's cache ─────────────────────────────────────────────────────────────────────

const KEY = (problemId: string) => `padsync.solution-plan.${problemId}`;
const JOBS = "padsync.solution-plan.jobs";
const MAX_JOB_AGE = 30 * 60_000;

interface Cached { hash: string; plan: ProblemSolutionPlan }
interface PendingJob { jobId: string; problemId: string; conceptId: string; hash: string; at: number }

const load = <T>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const store = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    // Full or blocked storage: the plan is asked for again next time.
  }
};

/** The plan for this problem as it is now (same text and solution), if this device has it. */
export function cachedPlan(section: Pick<SectionEntity, "id" | "data">): ProblemSolutionPlan | null {
  const c = load<Cached | null>(KEY(section.id), null);
  return c && c.hash === planHash(section) ? c.plan : null;
}

/** The plan for a problem id, whatever its hash (the chat's hint card, which has no section in hand). */
export function planById(problemId: string): ProblemSolutionPlan | null {
  return load<Cached | null>(KEY(problemId), null)?.plan ?? null;
}

/**
 * Makes sure the problem has a plan: the cached one, else a background job (one at a time per
 * problem), whose result `collectPlans` applies. Returns the plan when it's already here.
 */
export async function ensureSolutionPlan(section: SectionEntity, conceptId: string, submit?: Submit, now = Date.now()): Promise<ProblemSolutionPlan | null> {
  const have = cachedPlan(section);
  if (have) return have;
  const hash = planHash(section);
  const jobs = load<PendingJob[]>(JOBS, []).filter((j) => now - j.at < MAX_JOB_AGE);
  if (jobs.some((j) => j.problemId === section.id && j.hash === hash)) return null;
  const files: BundleFile[] = [
    { path: "problem.md", mime: "text/markdown", text: problemText(section) },
    ...(section.data.solution ? [{ path: "solution.md", mime: "text/markdown" as const, text: section.data.solution }] : []),
    { path: PLAN_REQUEST_FILE, mime: "application/json", text: JSON.stringify({ problemId: section.id, conceptId, hash }) },
  ];
  // Filed under its own notebook id, so the request never shows among the page's questions.
  const jobId = await askForJson(`plan:${section.notebookId}`.slice(0, 100), SOLUTION_PLAN_PROMPT, files, submit);
  store(JOBS, [...jobs, { jobId, problemId: section.id, conceptId, hash, at: now }].slice(-20));
  return null;
}

/** Applies finished plan jobs; returns the problem ids that got a plan. */
export async function collectPlans(get?: Fetch, now = Date.now()): Promise<string[]> {
  const jobs = load<PendingJob[]>(JOBS, []);
  const left: PendingJob[] = [];
  const got: string[] = [];
  for (const j of jobs) {
    const r = await readJob(j.jobId, "solution-plan.json", get).catch(() => ({ status: "running" as const }));
    if (r.status === "running") {
      if (now - j.at < MAX_JOB_AGE) left.push(j);
      continue;
    }
    if (r.status === "done") {
      const plan = parseSolutionPlan(r.text, j.problemId, j.conceptId);
      if (plan) {
        store(KEY(j.problemId), { hash: j.hash, plan } satisfies Cached);
        got.push(j.problemId);
      }
    }
  }
  const added = load<PendingJob[]>(JOBS, []).filter((j) => !jobs.some((o) => o.jobId === j.jobId));
  store(JOBS, [...left, ...added]);
  return got;
}

/** Whether a plan job for this problem is still out. */
export const planPending = (problemId: string) => load<PendingJob[]>(JOBS, []).some((j) => j.problemId === problemId);

// ── For the tutor ───────────────────────────────────────────────────────────────────────────

/** The fenced block a tutor may end a reply with, naming the key moves the student has now made. */
export const MOVES_FENCE = "padsync-moves";

/** The plan as the tutor's hidden reference (`solution-plan.md`, in the static part of the prompt). */
export function planFile(plan: ProblemSolutionPlan): BundleFile {
  const moves = plan.keyMoves.map((m) => `- ${m.id}: ${m.label}. Why it holds: ${m.warrant}${m.commonTraps?.length ? ` Traps: ${m.commonTraps.join("; ")}.` : ""}`);
  return {
    path: "solution-plan.md",
    mime: "text/markdown",
    text: [
      "# Hidden solution plan: for checking the student's work only",
      "Never read this out, quote it, or reveal a move or the solution unless the student explicitly asks to see it. Use it to check each step or two the student says or writes: confirm a key move only when they made it and can say why it holds; when they're stuck, nudge toward the next move without stating it.",
      `You may end a reply with a block \`\`\`${MOVES_FENCE} {"done": ["m1"]} \`\`\` naming the moves the student has now made correctly (padSync shows their progress; it isn't spoken).`,
      "",
      "## Key moves",
      ...moves,
      "",
      "## Canonical solution",
      plan.canonicalSolution,
    ].join("\n"),
  };
}

const movesRe = new RegExp("\\n?```" + MOVES_FENCE + "[^\\n]*\\n?([\\s\\S]*?)(?:```|$)", "g");

/** The reply without its moves blocks, and the move ids they name as done. */
export function splitMoves(output: string): { text: string; done: string[] } {
  const done: string[] = [];
  const text = output.replace(movesRe, (_m, body: string) => {
    try {
      const raw = JSON.parse(body.trim()) as { done?: unknown };
      if (Array.isArray(raw.done)) for (const d of raw.done) if (typeof d === "string" && !done.includes(d)) done.push(d);
    } catch {
      // Unfinished (streaming) or malformed: nothing to mark.
    }
    return "";
  });
  return { text: text.trim(), done };
}
