// Changing a week's saved lesson: Revise sends the Mac what to change and gets back only that;
// Rewrite has every section written again (docs/developer/10-courses-and-pipeline.md, "Revise, or
// rewrite from scratch"). Both wait for your review. The browser and the Mac app share this.
import { courseKeys, dropChange, read, startPipeline, type RunRecord } from "./course-jobs";
import { rewriteForecast, type LessonUsage } from "./pipeline-estimate";
import { noteFor, setWritingNote, topicWeek, type Struggle } from "./struggle";
import { db } from "./db";
import type { FolderEntity } from "./types";

const pages = (folder: FolderEntity, week: number, change: Parameters<typeof startPipeline>[2]) => {
  if (!Number.isInteger(week)) throw new Error("Choose a week.");
  return startPipeline(folder, "pages", { weeksToRender: [week], commentary: true, ...change });
};

/** Changes what `instruction` asks for in a week's lesson, or in one topic's section of it. */
export async function reviseLesson(folder: FolderEntity, week: number, instruction: string, concept?: string) {
  const asked = instruction.trim().slice(0, 4000);
  if (!asked) throw new Error("Say what to change in the lesson.");
  return await pages(folder, week, { revise: { instruction: asked, ...(concept ? { concepts: [concept] } : {}) } });
}

/** Writes a week's lesson again from nothing. `textbook`: choose the textbook's parts again too. */
export const rewriteLesson = async (folder: FolderEntity, week: number, textbook: boolean) => await pages(folder, week, { rewrite: { textbook } });

/** Revises a topic's section for what students who read it still found hard. */
export async function improveTopic(folder: FolderEntity, s: Struggle) {
  if (s.week === undefined) throw new Error("This topic has changed.");
  const note = noteFor(s);
  const job = await reviseLesson(folder, s.week, note, s.concept);
  await setWritingNote(folder.id, s.concept, note, job);
  return job;
}

/** Takes that revision back, unless a later change was made on top of it. */
export async function undoImprove(folder: FolderEntity, s: Struggle) {
  const job = folder.data.course?.writingNotes?.[s.concept]?.job;
  await setWritingNote(folder.id, s.concept, null);
  if (job) await dropChange(folder.id, job);
  if (s.week === undefined) return;
  return await pages((await db.entities.get(folder.id)) as FolderEntity, s.week, {});
}

export interface LessonChoice { week: number; topics: { id: string; label: string }[]; usage: string; textbook: string }

/** The weeks with a Lesson page to change: their topics, and what writing each again should use. */
export function lessonChoices(folder: FolderEntity, docs: (string | undefined)[]): LessonChoice[] {
  const course = folder.data.course!, concepts = course.concepts ?? [];
  const keys = courseKeys(folder.id);
  const known = read<Record<number, LessonUsage>>(keys.lessonUsage, {});
  const runs = read<RunRecord[]>(keys.runs, []);
  const weeks = new Set(docs.flatMap((d) => { const m = /\/w(\d+)\/reference$/.exec(d ?? ""); return m ? [Number(m[1])] : []; }));
  return [...weeks].sort((a, b) => a - b).map((week) => {
    const { lesson, textbook } = rewriteForecast(week, known, runs);
    return { week, topics: concepts.filter((c) => topicWeek(course, c.id) === week).map((c) => ({ id: c.id, label: c.label })), usage: lesson, textbook };
  });
}
