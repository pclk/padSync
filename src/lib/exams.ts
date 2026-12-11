import { z } from "zod";
import { askForJson, type Submit } from "./ask-job";
import { getThread, listThreads } from "./chat-api";
import type { BundleFile } from "./context";
import { db } from "./db";
import { RubricCriterionSchema, type QuestionGrade } from "./method-marks";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import { createNotebook, logEvent, putEntities } from "./store";
import type { CardEntity, CardStateEntity, CourseExamFormat, ExamMeta, FolderEntity, NotebookData, NotebookEntity, SectionData } from "./types";

// Exams from a course's whole history (FT-020), timed papers in the course's format (FT-023).
// What goes to the Mac is this course only — its concepts and weeks, what's weak (open gaps,
// cards often forgotten), the Reference headings, recent conversations — trimmed to a budget in
// that order. The paper comes back checked (and against the course's paper format, when timed),
// and becomes a notebook in the course whose sections are its questions. A timed paper keeps its
// clock in the notebook, so a reload or another device doesn't reset it; while it runs, nothing
// reveals answers or gives feedback; time running out submits it. Submitting reports what to revisit.

export const EXAM_BUDGET = 500_000;

type Threads = { list: typeof listThreads; get: typeof getThread };

/** The course's history for an exam, this course only, within the budget (most important first). */
export async function gatherCourseExamContext(courseId: string, threads: Threads = { list: listThreads, get: getThread }, budget = EXAM_BUDGET): Promise<{ files: BundleFile[]; weeks: number[]; weak: string[] }> {
  const course = (await db.entities.get(courseId)) as FolderEntity;
  const c = course.data.course!;
  const nbs = await courseNotebooks(courseId);
  const idList = [courseId, ...nbs.map((n) => n.id)];
  const ids = new Set(idList);
  const [study, cardGroups, stateGroups] = await Promise.all([
    courseStudy(courseId),
    Promise.all(idList.map((id) => db.entities.where("[notebookId+kind]").equals([id, "card"]).toArray())),
    Promise.all(idList.map((id) => db.entities.where("[notebookId+kind]").equals([id, "cardstate"]).toArray())),
  ]);
  const cards = (cardGroups.flat() as CardEntity[]).filter((x) => !x.deleted);
  const states = (stateGroups.flat() as CardStateEntity[]).filter((s) => !s.deleted);
  const lapsed = new Map<string, number>();
  for (const s of states) if (s.data.lapses) lapsed.set(s.parentId, (lapsed.get(s.parentId) ?? 0) + s.data.lapses);
  const weak = [
    ...study.flatMap((r) => r.data.gaps.filter((g) => !g.closedAt).map((g) => `${r.data.concept}: ${g.misconception ? "misconception" : "gap"} — ${g.text}`)),
    ...cards.filter((x) => (lapsed.get(x.id) ?? 0) >= 2).map((x) => `${x.data.concept ?? "?"}: card forgotten ${lapsed.get(x.id)} times — ${x.data.front.slice(0, 140)}`),
  ];
  const weeks = [...new Set((c.concepts ?? []).map((x) => x.week).filter((w): w is number => typeof w === "number"))].sort((a, b) => a - b);
  const profile = { code: c.code, concepts: (c.concepts ?? []).map(({ id, label, week }) => ({ id, label, week })), weeks, stats: c.stats ?? null, format: c.examFormat ?? null };
  const headings: string[] = [];
  for (const nb of nbs) {
    const sections = ((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as { deleted: number; data: SectionData }[]).filter((s) => !s.deleted && s.data.html?.concept);
    if (sections.length) headings.push(`## ${nb.data.title}`, ...sections.map((s) => `- ${s.data.html!.concept} ${s.data.title ?? ""}${s.data.objectives?.length ? ` — ${s.data.objectives.join("; ")}` : ""}`));
  }
  const files: BundleFile[] = [];
  let left = budget;
  const add = (path: string, mime: BundleFile["mime"], text: string) => {
    const t = text.slice(0, Math.max(0, left));
    left -= t.length;
    if (t) files.push({ path, mime, text: t });
  };
  add("course-profile.json", "application/json", JSON.stringify(profile));
  add("weak-areas.json", "application/json", JSON.stringify(weak));
  add("week-summaries.md", "text/markdown", headings.join("\n"));
  const list = (await threads.list({})).threads.filter((t) => ids.has(t.notebookId));
  const turns: { at: string; text: string }[] = [];
  for (const t of list) for (const turn of (await threads.get(t.id)).turns) if (turn.status === "done") turns.push({ at: turn.createdAt, text: `Q: ${turn.question.trim()}\nA: ${turn.output.trim().slice(0, 1500)}` });
  turns.sort((a, b) => b.at.localeCompare(a.at));
  add("recent-discussions.txt", "text/plain", turns.map((t) => t.text).join("\n\n---\n\n"));
  return { files, weeks, weak };
}

const Question = z.object({
  title: z.string().min(1).max(120),
  prompt: z.string().min(1).max(8000),
  marks: z.number().int().min(1).max(50),
  conceptIds: z.array(z.string()).min(1).max(6),
  week: z.number().int().optional(),
  section: z.string().max(80).optional(),
  solution: z.string().min(1).max(12000),
  rubric: z.array(RubricCriterionSchema).min(1).max(10),
});
export const ExamPayload = z.object({ title: z.string().min(1).max(160), questions: z.array(Question).min(1).max(30) });
export type ExamPayload = z.infer<typeof ExamPayload>;

/** The Mac's exam.json, checked: each question's scheme adds up to its marks. */
export function parseExam(text: string): ExamPayload | null {
  try {
    const r = ExamPayload.safeParse(JSON.parse(text));
    if (!r.success) return null;
    return r.data.questions.every((q) => q.rubric.reduce((n, c) => n + c.marks, 0) === q.marks) ? r.data : null;
  } catch { return null; }
}

/** Whether a paper matches the course's format: its question count, sections and marks. */
export function matchesFormat(p: ExamPayload, f: CourseExamFormat): string | null {
  if (p.questions.length !== f.questionCount) return `The paper has ${p.questions.length} questions; the course's has ${f.questionCount}.`;
  for (const s of f.sections ?? []) {
    const qs = p.questions.filter((q) => q.section === s.title);
    if (qs.length !== s.count) return `Section "${s.title}" has ${qs.length} questions; it should have ${s.count}.`;
    if (s.marksEach && qs.some((q) => q.marks !== s.marksEach)) return `Section "${s.title}" questions should be worth ${s.marksEach} marks each.`;
  }
  if (f.totalMarks && p.questions.reduce((n, q) => n + q.marks, 0) !== f.totalMarks) return `The paper's marks don't add up to ${f.totalMarks}.`;
  return null;
}

export const EXAM_QUESTION = (mode: ExamMeta["mode"], f: CourseExamFormat | null, weeks: number[]) => [
  "Write a practice exam for this course from `course-profile.json` (its concepts and weeks), `weak-areas.json` (what the student gets wrong), `week-summaries.md` and `recent-discussions.txt`.",
  `Cover the whole course${weeks.length > 1 ? ` (weeks ${weeks[0]}–${weeks.at(-1)})` : ""}, weighted towards the weak areas but not only them. Original questions in the course's notation; full solutions; a marking scheme per question (M1 method, A1 accuracy, B1 independent marks; criteria marks adding up to the question's).`,
  mode === "timed-mock" && f ? `Match the course's paper exactly: ${f.questionCount} questions${f.sections?.length ? ` in sections ${f.sections.map((s) => `"${s.title}" (${s.count}${s.marksEach ? ` × ${s.marksEach} marks` : ""})`).join(", ")}` : ""}${f.totalMarks ? `, ${f.totalMarks} marks in all` : ""}, for ${f.durationMinutes} minutes.` : "",
  'Write `out/exam.json`: { "title", "questions": [{ "title", "prompt", "marks", "conceptIds", "week", "section"?, "solution", "rubric": [{ "id", "code", "marks", "description", "followThrough"? }] }] }. Maths in LaTeX inside \\( … \\).',
].filter(Boolean).join("\n");

export async function requestExam(courseId: string, mode: ExamMeta["mode"], o: { submit?: Submit; threads?: Threads } = {}): Promise<string> {
  const course = (await db.entities.get(courseId)) as FolderEntity;
  const ctx = await gatherCourseExamContext(courseId, o.threads);
  if (mode === "timed-mock" && !course.data.course?.examFormat) throw new Error("Set the course's paper format first (questions, duration, permitted materials).");
  return askForJson(courseId, EXAM_QUESTION(mode, course.data.course?.examFormat ?? null, ctx.weeks), ctx.files, o.submit);
}

/** The exam as a notebook in the course: a page per question; answers kept for after it's submitted. */
export async function createExamNotebook(course: FolderEntity, p: ExamPayload, mode: ExamMeta["mode"], now = Date.now()): Promise<string> {
  const f = course.data.course?.examFormat;
  if (mode === "timed-mock") {
    if (!f) throw new Error("This course has no paper format.");
    const wrong = matchesFormat(p, f);
    if (wrong) throw new Error(wrong);
  }
  const sections: Omit<SectionData, "order" | "createdAt">[] = p.questions.map((q, i) => ({
    kind: "problem", title: `Q${i + 1}. ${q.title}`, template: "dots", minHeight: 1032, marks: q.marks, ...(mode === "timed-mock" && f ? { timeLimitMinutes: Math.round(f.durationMinutes * (q.marks / p.questions.reduce((n, x) => n + x.marks, 0))) } : {}),
    blocks: [{ type: "markdown", text: q.prompt }, { type: "space", size: "xl" }],
    solution: q.solution, tags: [...q.conceptIds, ...(q.week ? [`w${q.week}`] : [])],
  }));
  const id = await createNotebook(p.title, sections, mode === "timed-mock" ? "Timed paper: answers and feedback after you submit." : "Practice exam.", undefined, undefined, course.id);
  const nb = (await db.entities.get(id)) as NotebookEntity;
  const rows = ((await db.entities.where("[notebookId+kind]").equals([id, "section"]).toArray()) as { id: string; data: SectionData }[]).sort((a, b) => a.data.order - b.data.order);
  const exam: ExamMeta = {
    courseId: course.id, mode, createdAt: now,
    ...(mode === "timed-mock" && f ? { durationMinutes: f.durationMinutes, permittedMaterials: f.permittedMaterials } : {}),
    questions: p.questions.map((q, i) => ({ sectionId: rows[i].id, conceptIds: q.conceptIds, ...(q.week ? { week: q.week } : {}), marks: q.marks, rubric: q.rubric })),
  };
  await putEntities([{ ...nb, data: { ...nb.data, exam } }]);
  return id;
}

// --- The clock and what it locks ----------------------------------------------------------------

import { canRevealFeedback, isActiveTimedExam, remainingExamMs } from "./exam-clock";
export { canRevealFeedback, isActiveTimedExam, remainingExamMs };

async function patchExam(notebookId: string, f: (e: ExamMeta) => ExamMeta) {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
  if (!nb?.data.exam) throw new Error("That notebook isn't an exam.");
  const exam = f(nb.data.exam);
  await putEntities([{ ...nb, data: { ...nb.data, exam } as NotebookData }]);
  return exam;
}

export const startTimedExam = (notebookId: string, now = Date.now()) => patchExam(notebookId, (e) => (e.startedAt ? e : { ...e, startedAt: now }));

/** Submits a timed paper whose time is up (any device may notice first; it's submitted once). */
export async function expireIfDue(notebookId: string, now = Date.now()): Promise<boolean> {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
  const e = nb?.data.exam;
  if (!e || !isActiveTimedExam(e) || remainingExamMs(e, now) > 0) return false;
  await submitExam(notebookId, [], now);
  return true;
}

/** Below this share of a concept's marks, it's to revisit. */
export const REVISIT_BELOW = 0.75;

/**
 * Submits the exam: the time, the grades (none yet is fine: blank or ungraded questions count 0
 * until graded), and what to revisit — concepts below 75% of their marks or with an open
 * misconception, most marks lost first, each linked to its Reference page.
 */
/** What submitting reports (pure; ported in PadModel's Exam.swift): totals and what to revisit. */
export function examSummary(e: ExamMeta, grades: QuestionGrade[], labels: Map<string, string>, misconceived: Set<string>, refs: Map<string, { notebookId: string; sectionId: string }>): NonNullable<ExamMeta["summary"]> {
  const byQ = new Map(grades.map((g) => [g.sectionId, g]));
  const per = new Map<string, { got: number; max: number; week?: number }>();
  for (const q of e.questions) {
    const got = byQ.get(q.sectionId)?.awarded ?? 0;
    for (const c of q.conceptIds) {
      const x = per.get(c) ?? { got: 0, max: 0, week: q.week };
      x.got += got / q.conceptIds.length;
      x.max += q.marks / q.conceptIds.length;
      per.set(c, x);
    }
  }
  const revisit = [...per].filter(([c, x]) => x.got < x.max * REVISIT_BELOW || misconceived.has(c))
    .sort((a, b) => b[1].max - b[1].got - (a[1].max - a[1].got))
    .map(([c, x]) => ({ conceptId: c, label: labels.get(c) ?? c, ...(x.week ? { week: x.week } : {}), reason: x.got < x.max * REVISIT_BELOW ? `${Math.round((x.got / x.max) * 100)}% of its marks` : "an open misconception", ...(refs.get(c) ?? {}) }));
  return { totalAwarded: grades.reduce((n, g) => n + g.awarded, 0), totalMarks: e.questions.reduce((n, q) => n + q.marks, 0), revisit };
}

export async function submitExam(notebookId: string, grades: QuestionGrade[], now = Date.now()) {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity;
  const e = nb.data.exam!;
  const course = (await db.entities.get(e.courseId)) as FolderEntity;
  const labels = new Map((course.data.course?.concepts ?? []).map((c) => [c.id, c.label]));
  const misconceived = new Set((await courseStudy(e.courseId)).filter((r) => r.data.gaps.some((g) => g.misconception && !g.closedAt)).map((r) => r.data.concept));
  const refs = new Map<string, { notebookId: string; sectionId: string }>();
  for (const n of await courseNotebooks(e.courseId)) {
    if (!n.data.doc?.endsWith("/reference")) continue;
    for (const s of (await db.entities.where("[notebookId+kind]").equals([n.id, "section"]).toArray()) as { id: string; deleted: number; data: SectionData }[]) {
      if (!s.deleted && s.data.html?.concept && !refs.has(s.data.html.concept)) refs.set(s.data.html.concept, { notebookId: n.id, sectionId: s.id });
    }
  }
  const summary = examSummary(e, grades, labels, misconceived, refs);
  const exam = await patchExam(notebookId, (x) => ({ ...x, submittedAt: x.submittedAt ?? now, grades, summary }));
  await logEvent(notebookId, null, "exam_submitted", { course: e.courseId, mode: e.mode, awarded: summary.totalAwarded, of: summary.totalMarks, revisit: summary.revisit.length });
  return exam;
}
