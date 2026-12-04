import { z } from "zod";
import { askForJson, type Submit } from "./ask-job";
import { getThread, listThreads } from "./chat-api";
import type { BundleFile } from "./context";
import { courseNotebooks } from "./sources";
import { courseStudy, saveStudy } from "./study";
import { createNotebook, logEvent } from "./store";
import type { DiagnosticSummary, FolderEntity, SectionData } from "./types";

// Short prerequisite diagnostics (FT-025). When a concept's recurring error could come from more
// than one underlying gap (an algebra slip, or setting up a substitution wrong), two or three
// discriminating questions decide which — rather than a problem set aimed at a guess. The Mac
// writes the plan: the competing hypotheses, the questions (each option saying which gap it points
// to, never shown), and an exercise for each hypothesis. Scoring is here, deterministic. The
// outcome goes on the concept's study record, and the exercise for the gap found is made a page.

const Hypothesis = z.object({ id: z.string().min(1).max(40), label: z.string().min(1).max(120), description: z.string().max(600).default(""), conceptId: z.string().max(40).optional() });
const Option = z.object({ id: z.string().min(1).max(20), text: z.string().min(1).max(600), indicates: z.string().min(1).max(40) });
const Question = z.object({ id: z.string().min(1).max(20), prompt: z.string().min(1).max(2000), options: z.array(Option).min(2).max(6), rubric: z.string().max(1000).default("") });
const Exercise = z.object({ title: z.string().min(1).max(120), prompt: z.string().min(1).max(8000), solution: z.string().min(1).max(12000) });
export const DiagnosticPlan = z.object({
  hypotheses: z.array(Hypothesis).min(1).max(4),
  questions: z.array(Question).max(4).default([]),
  exercises: z.record(z.string(), Exercise),
  /** Only one explanation fits the history: no questions, straight to its exercise. */
  singleCause: z.string().optional(),
});
export type DiagnosticPlan = z.infer<typeof DiagnosticPlan>;

/** The plan the Mac wrote, checked; null when it isn't one. Options pointing to unknown hypotheses count for none. */
export function parseDiagnostic(text: string): DiagnosticPlan | null {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return null; }
  const r = DiagnosticPlan.safeParse(raw);
  if (!r.success) return null;
  const ids = new Set(r.data.hypotheses.map((h) => h.id));
  const questions = r.data.questions.map((q) => ({ ...q, options: q.options.map((o) => (ids.has(o.indicates) ? o : { ...o, indicates: "none" })) }));
  if (r.data.hypotheses.length > 1 && questions.length < 2) return null;
  return { ...r.data, questions };
}

export interface DiagnosticResult { diagnosedHypothesisId: string | null; confidence: DiagnosticSummary["confidence"]; votes: Record<string, number> }

/** Which hypothesis the answers point to: clearly (most answers), partly (more than any other), or not at all. */
export function evaluateDiagnosticAnswers(plan: DiagnosticPlan, answers: Record<string, string>): DiagnosticResult {
  if (plan.hypotheses.length === 1) return { diagnosedHypothesisId: plan.hypotheses[0].id, confidence: "high", votes: { [plan.hypotheses[0].id]: 0 } };
  const votes: Record<string, number> = Object.fromEntries(plan.hypotheses.map((h) => [h.id, 0]));
  for (const q of plan.questions) {
    const o = q.options.find((x) => x.id === answers[q.id]);
    if (o && o.indicates in votes) votes[o.indicates]++;
  }
  const ranked = Object.entries(votes).sort((a, b) => b[1] - a[1]);
  const [top, second] = ranked;
  if (!top[1] || top[1] === second?.[1]) return { diagnosedHypothesisId: null, confidence: "inconclusive", votes };
  return { diagnosedHypothesisId: top[0], confidence: top[1] * 2 >= plan.questions.length ? "high" : "mixed", votes };
}

type Threads = { list: typeof listThreads; get: typeof getThread };

/** What the Mac gets: the concept's open gaps and the course's conversations about it (no other course's). */
export async function buildDiagnosticContext(courseId: string, concept: string, threads: Threads = { list: listThreads, get: getThread }): Promise<BundleFile[]> {
  const row = (await courseStudy(courseId)).find((r) => r.data.concept === concept);
  const ids = new Set((await courseNotebooks(courseId)).map((n) => n.id));
  const mine = new Set((row?.data.conversations ?? []).map((c) => c.threadId));
  const list = (await threads.list({})).threads.filter((t) => ids.has(t.notebookId) && (!mine.size || mine.has(t.id)));
  const turns: string[] = [];
  let size = 0;
  for (const t of list) for (const turn of (await threads.get(t.id)).turns) {
    if (turn.status !== "done") continue;
    const text = `**Student:** ${turn.question.trim()}\n**Answer:** ${turn.output.trim().slice(0, 3000)}`;
    if ((size += text.length) > 200_000) break;
    turns.push(text);
  }
  const gaps = (row?.data.gaps ?? []).filter((g) => !g.closedAt).map((g) => `- ${g.misconception ? "Misconception" : "Gap"}: ${g.text}`);
  return [
    { path: "gaps.md", mime: "text/markdown", text: `# ${concept}: what keeps going wrong\n${gaps.join("\n") || "(nothing recorded)"}` },
    { path: "conversations.md", mime: "text/markdown", text: turns.join("\n\n---\n\n") },
  ];
}

export const DIAGNOSTIC_QUESTION = [
  "`gaps.md` and `conversations.md` show an error this student keeps making on one concept.",
  "If it could come from two to four different underlying gaps (e.g. algebraic manipulation vs. setting up a substitution), name them as hypotheses and write 2–3 short multiple-choice questions that tell them apart: each option says which hypothesis it would point to (`indicates`: a hypothesis id, or \"none\" for the right answer). Never let a question or option name a hypothesis. For each hypothesis, an exercise targeting that gap with a full solution.",
  "If the history supports only one explanation, give just that hypothesis, `singleCause` (why), no questions, and its exercise.",
  'Write `out/diagnostic.json`: { "hypotheses": [{ "id", "label", "description" }], "questions": [{ "id", "prompt", "options": [{ "id", "text", "indicates" }], "rubric" }], "exercises": { "<hypothesis id>": { "title", "prompt", "solution" } }, "singleCause"? }. Maths in LaTeX inside \\( … \\).',
].join("\n");

/** Asks the Mac for a diagnostic on a concept. Nothing on the study record changes until it's answered. */
export async function requestDiagnostic(courseId: string, concept: string, o: { submit?: Submit; threads?: Threads } = {}): Promise<string> {
  return askForJson(courseId, DIAGNOSTIC_QUESTION, await buildDiagnosticContext(courseId, concept, o.threads), o.submit);
}

/** Saves the outcome on the study record (no duplicate gaps), makes the exercise for the gap found, logs it. */
export async function completeDiagnostic(course: FolderEntity, concept: string, plan: DiagnosticPlan, answers: Record<string, string>, o: { now?: number; choose?: string } = {}) {
  const now = o.now ?? Date.now();
  const result = evaluateDiagnosticAnswers(plan, answers);
  // Inconclusive: the gap the student chose to drill, if they chose; the record still says inconclusive.
  const pick = result.diagnosedHypothesisId ?? o.choose ?? null;
  const chosen = pick ? plan.hypotheses.find((h) => h.id === pick) ?? null : null;
  let nextExercise: DiagnosticSummary["nextExercise"];
  const ex = chosen && plan.exercises[chosen.id];
  if (ex) {
    const section: Omit<SectionData, "order" | "createdAt"> = { kind: "problem", title: ex.title, template: "dots", minHeight: 1032, blocks: [{ type: "markdown", text: `${ex.prompt}\n\n*Practises: ${chosen!.label}*` }, { type: "space", size: "xl" }], solution: ex.solution, revealAfterAttempt: true, tags: ["diagnostic", concept] };
    nextExercise = { notebookId: await createNotebook(`${course.data.name} · ${concept}: ${chosen!.label}`, [section], undefined, undefined, undefined, course.id) };
  }
  const summary: DiagnosticSummary = { id: `dx-${now}`, at: now, hypotheses: plan.hypotheses.map(({ id, label }) => ({ id, label })), diagnosedHypothesisId: result.diagnosedHypothesisId, confidence: result.confidence, ...(nextExercise ? { nextExercise } : {}) };
  await saveStudy(course.id, concept, (d) => {
    const gapText = chosen ? `Prerequisite gap: ${chosen.label}` : null;
    const has = gapText && d.gaps.some((g) => !g.closedAt && g.text === gapText);
    return {
      ...d,
      diagnostics: [...(d.diagnostics ?? []), summary].slice(-20),
      gaps: gapText && !has ? [...d.gaps, { id: `g-dx-${now}`, text: gapText, at: now }] : d.gaps,
    };
  });
  await logEvent(course.id, null, "diagnostic_completed", { concept, diagnosed: result.diagnosedHypothesisId, confidence: result.confidence });
  return { result, summary };
}
