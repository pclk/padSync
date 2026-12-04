import { db } from "./db";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import { createNotebook } from "./store";
import type { CardEntity, FolderEntity, SectionData, SectionEntity } from "./types";

// A handwritten review worksheet from past mistakes (FT-041). Mistakes come from cards made from
// handwriting (FT-018: the picture of the earlier working, where it was), and open misconceptions in
// the study record. Each becomes its own page — the question and clean room to redo it — with the
// earlier correction kept hidden until you've tried again and ask to compare, so revealing one
// never spoils another.

export interface MistakeItem {
  id: string;
  title: string;
  concept?: string;
  /** The question to redo, without the earlier answer. */
  prompt: string;
  priorWorkCrop?: string;
  priorSectionRef?: { notebookId: string; sectionId: string };
  referenceSolution?: string;
  mistakeNote?: string;
  recordedAt: number;
}

/** The course's past mistakes, newest first. */
export async function collectCourseMistakes(courseId: string): Promise<MistakeItem[]> {
  const ids = new Set([courseId, ...(await courseNotebooks(courseId)).map((n) => n.id)]);
  const cards = ((await db.entities.where("kind").equals("card").toArray()) as CardEntity[]).filter((c) => !c.deleted && ids.has(c.notebookId) && c.data.mistakeRef && c.data.front.trim());
  const items: MistakeItem[] = [];
  for (const c of cards) {
    const ref = c.data.mistakeRef!;
    const section = (await db.entities.get(ref.sectionId)) as SectionEntity | undefined;
    items.push({
      id: `card:${c.id}`,
      title: section?.data.title ?? "Earlier mistake",
      ...(c.data.concept ? { concept: c.data.concept } : {}),
      prompt: c.data.front,
      priorWorkCrop: ref.cropSrc,
      priorSectionRef: { notebookId: ref.notebookId, sectionId: ref.sectionId },
      referenceSolution: c.data.back,
      ...(c.data.why ? { mistakeNote: c.data.why } : {}),
      recordedAt: ref.createdAt,
    });
  }
  for (const s of await courseStudy(courseId)) {
    for (const g of s.data.gaps.filter((x) => x.misconception && !x.closedAt)) {
      items.push({ id: `gap:${s.id}:${g.id}`, title: s.data.concept, concept: s.data.concept, prompt: `Explain, with a worked example: ${g.text}`, mistakeNote: g.text, recordedAt: g.at });
    }
  }
  return items.sort((a, b) => b.recordedAt - a.recordedAt);
}

/** One page per mistake: the question, room to redo it; the earlier correction and answer hidden. */
export function worksheetSections(items: MistakeItem[]): Omit<SectionData, "order" | "createdAt">[] {
  return items.map((m, i) => ({
    kind: "problem",
    title: `${i + 1}. ${m.title}`,
    template: "grid",
    minHeight: 1032,
    blocks: [{ type: "markdown", text: m.prompt }, { type: "space", size: "xl" }],
    ...(m.referenceSolution ? { solution: m.referenceSolution } : {}),
    revealAfterAttempt: true,
    priorCorrection: {
      ...(m.priorWorkCrop ? { cropSrc: m.priorWorkCrop } : {}),
      ...(m.priorSectionRef ? { sectionRef: m.priorSectionRef } : {}),
      ...(m.mistakeNote ? { note: m.mistakeNote } : {}),
    },
  }));
}

/** Makes the worksheet notebook in the course from the chosen mistakes. */
export async function buildMistakeWorksheet(course: FolderEntity, items: MistakeItem[], now = Date.now()): Promise<string> {
  if (!items.length) throw new Error("Choose at least one past mistake.");
  const date = new Date(now).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return createNotebook(`${course.data.name} · Mistake review (${date})`, worksheetSections(items), "Redo each one from scratch, then compare with your earlier correction.", undefined, undefined, course.id);
}

/** Whether a page has been attempted: some ink or a typed note on it. */
export async function attempted(sectionId: string): Promise<boolean> {
  return (await db.entities.where("[parentId+kind+deleted]").anyOf([[sectionId, "stroke", 0], [sectionId, "textbox", 0]]).count()) > 0;
}
