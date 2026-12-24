import { z } from "zod";
import { askForJson, type Submit } from "./ask-job";
import { db } from "./db";
import { stackedInk } from "./page-ink";
import { pageChildren } from "./store";
import { sectionSource } from "./export";
import { DEFAULT_LAYER, layerOf, normalizeView, notebookLayers, getLayerView } from "./layers";
import type { NotebookData, SectionEntity, StrokeEntity, TextBoxEntity } from "./types";
import type { GradedStep, QuestionGrade, RubricCriterion } from "./method-mark-types";

// Method marks for handwritten working (FT-024). Each question has a marking scheme (M1 method,
// A1 accuracy, B1 independent marks); the Mac transcribes the working step by step and marks it,
// giving method marks for a right setup even when a later slip loses the accuracy mark. Code, not
// the model, keeps the arithmetic honest: each mark within its criterion, the total their sum, the
// first incorrect step the lowest one marked wrong. A blank page is 0 without asking anyone.

export type { GradedStep, QuestionGrade, RubricCriterion };

export const RubricCriterionSchema = z.object({
  id: z.string().min(1).max(20),
  code: z.string().regex(/^[MAB]\d$/),
  marks: z.number().int().min(1).max(10),
  description: z.string().min(1).max(400),
  followThrough: z.boolean().optional(),
});

const RawGrade = z.object({
  sectionId: z.string(),
  criteria: z.array(z.object({ id: z.string(), awarded: z.number(), reason: z.string().default("") })).default([]),
  steps: z.array(z.object({ stepNumber: z.number().int(), transcribed: z.string().default(""), status: z.enum(["correct", "error", "missing"]), criterionIds: z.array(z.string()).default([]), explanation: z.string().default("") })).default([]),
  firstErrorStep: z.number().int().nullable().optional(),
  summary: z.string().default(""),
  legibilityWarning: z.string().optional(),
});

/** A grade as the model wrote it, made consistent with the scheme. */
export function normalizeQuestionGrade(raw: unknown, rubric: RubricCriterion[]): QuestionGrade | null {
  const r = RawGrade.safeParse(raw);
  if (!r.success) return null;
  const given = new Map(r.data.criteria.map((c) => [c.id, c]));
  const criteria = rubric.map((c) => {
    const g = given.get(c.id);
    const awarded = Math.max(0, Math.min(c.marks, Math.round(g?.awarded ?? 0)));
    return { id: c.id, code: c.code, awarded, maxMarks: c.marks, reason: g?.reason || (g ? "" : "Not shown in the working.") };
  });
  const maxMarks = rubric.reduce((n, c) => n + c.marks, 0);
  const awarded = Math.min(maxMarks, criteria.reduce((n, c) => n + c.awarded, 0));
  const steps = [...r.data.steps].sort((a, b) => a.stepNumber - b.stepNumber);
  const firstError = steps.find((s) => s.status === "error")?.stepNumber ?? null;
  return {
    sectionId: r.data.sectionId, awarded, maxMarks, firstErrorStep: awarded < maxMarks ? firstError : null, criteria, steps,
    summary: r.data.summary, ...(r.data.legibilityWarning ? { legibilityWarning: r.data.legibilityWarning } : {}),
  };
}

/** A page with no ink and no typed note: 0, every criterion missing. */
export function blankGrade(sectionId: string, rubric: RubricCriterion[]): QuestionGrade {
  return {
    sectionId, awarded: 0, maxMarks: rubric.reduce((n, c) => n + c.marks, 0), firstErrorStep: null, steps: [], summary: "Nothing written.",
    criteria: rubric.map((c) => ({ id: c.id, code: c.code, awarded: 0, maxMarks: c.marks, reason: "Nothing written." })),
  };
}

/** The strokes graded: the page's active handwriting layer only (hidden attempts aren't this one). */
export async function gradedStrokes(section: SectionEntity): Promise<StrokeEntity[]> {
  const strokes = stackedInk(section.id, await pageChildren<StrokeEntity>(section.id, "stroke"));
  const nb = await db.entities.get(section.notebookId);
  const layers = notebookLayers(nb?.data as NotebookData | undefined);
  if (layers.length < 2) return strokes;
  const active = normalizeView(await getLayerView(section.notebookId), layers).activeLayerId ?? DEFAULT_LAYER;
  return strokes.filter((s) => layerOf(s) === active);
}

export async function isBlank(section: SectionEntity): Promise<boolean> {
  const notes = await db.entities.where("[parentId+kind+deleted]").equals([section.id, "textbox", 0]).count();
  return !notes && !(await gradedStrokes(section)).length;
}

/** The working as a picture: the graded strokes and the typed notes, painted on white. */
export async function renderWorkingForGrading(section: SectionEntity): Promise<string> {
  const { paintStrokes } = await import("@/ink/render");
  const { strokeBox, unionBox } = await import("@/ink/geometry");
  const strokes = await gradedStrokes(section);
  const notes = (await db.entities.where("[parentId+kind+deleted]").equals([section.id, "textbox", 0]).toArray()) as TextBoxEntity[];
  const box = unionBox([...strokes.map(strokeBox), ...notes.map((t) => ({ minX: t.data.x, minY: t.data.y, maxX: t.data.x + t.data.w, maxY: t.data.y + t.data.fontSize * 1.4 * (t.data.text.split("\n").length + 1) }))]) ?? { minX: 0, minY: 0, maxX: 800, maxY: 200 };
  const scale = Math.min(1.5, 2200 / Math.max(1, box.maxY - box.minY + 40));
  const c = document.createElement("canvas");
  c.width = Math.ceil((box.maxX - box.minX + 40) * scale);
  c.height = Math.ceil((box.maxY - box.minY + 40) * scale);
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "white";
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.scale(scale, scale);
  ctx.translate(20 - box.minX, 20 - box.minY);
  paintStrokes(ctx, strokes);
  ctx.textBaseline = "top";
  for (const t of notes) {
    ctx.fillStyle = t.data.color || "#111";
    ctx.font = `${t.data.fontSize}px sans-serif`;
    t.data.text.split("\n").forEach((line, i) => ctx.fillText(line, t.data.x, t.data.y + i * t.data.fontSize * 1.4));
  }
  return c.toDataURL("image/jpeg", 0.85).split(",")[1];
}

export const GRADE_QUESTION = [
  "Each question `qNN` has its prompt (`qNN-prompt.md`), the student's handwritten working (`qNN-work.jpg`) and its marking scheme (`qNN-rubric.json`: M = method, A = accuracy, B = independent marks).",
  "For each: transcribe the working as numbered steps; mark each step correct, error or missing, with the criteria it bears on. Award method (M) marks for a correct setup, formula or substitution even if a later sign or arithmetic slip loses an accuracy (A) mark; follow-through criteria can still be earned after a slip. Give `firstErrorStep`: the first step marked error. If you can't read a line, set `legibilityWarning` quoting it instead of guessing.",
  'Write `out/grades.json`: [{ "sectionId", "criteria": [{ "id", "awarded", "reason" }], "steps": [{ "stepNumber", "transcribed", "status", "criterionIds", "explanation" }], "firstErrorStep", "summary", "legibilityWarning"? }].',
].join("\n");

/** Grades the written questions: blank ones at once, the rest by the Mac. Returns the job (null if all blank) and the blank grades. */
export async function gradeExamWorking(notebookId: string, questions: { sectionId: string; rubric: RubricCriterion[] }[], submit?: Submit, onProgress?: (done: number, total: number) => void): Promise<{ jobId: string | null; blank: QuestionGrade[] }> {
  const files: unknown[] = [];
  const blank: QuestionGrade[] = [];
  for (const [i, q] of questions.entries()) {
    onProgress?.(i, questions.length);
    const section = (await db.entities.get(q.sectionId)) as SectionEntity | undefined;
    if (!section || (await isBlank(section))) { blank.push(blankGrade(q.sectionId, q.rubric)); continue; }
    const n = String(i + 1).padStart(2, "0");
    files.push({ path: `q${n}-prompt.md`, mime: "text/markdown", text: `sectionId: ${q.sectionId}\n\n${await sectionSource(section, false)}` });
    files.push({ path: `q${n}-work.jpg`, mime: "image/jpeg", base64: await renderWorkingForGrading(section) });
    files.push({ path: `q${n}-rubric.json`, mime: "application/json", text: JSON.stringify(q.rubric) });
  }
  onProgress?.(questions.length, questions.length);
  return { jobId: files.length ? await askForJson(notebookId, GRADE_QUESTION, files, submit) : null, blank };
}

/** The Mac's grades.json, each made consistent with its question's scheme. */
export function parseGrades(text: string, questions: { sectionId: string; rubric: RubricCriterion[] }[]): QuestionGrade[] {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return []; }
  const list = Array.isArray(raw) ? raw : [];
  return questions.flatMap((q) => {
    const g = list.find((x) => (x as { sectionId?: string })?.sectionId === q.sectionId);
    const n = g ? normalizeQuestionGrade(g, q.rubric) : null;
    return n ? [n] : [];
  });
}
