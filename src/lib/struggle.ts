// Pages to improve (course generation plan 4.1, 4.2): the concepts whose Reference sections aren't working,
// judged by what happened after students read them: gaps and misconceptions their Recite dialogues
// recorded, and cards they don't recall. Rewriting one revises its section for what was hard
// (src/lib/lesson-changes.ts): only the blocks that need it change, checked against the sources. The
// same numbers, concept ids and counts only, can be exported to weigh an evaluation.

import { courseNotebooks } from "./sources";
import { mastery } from "./priority";
import { patchCourse } from "./pipeline";
import type { CardEntity, CardStateEntity, CourseData, FolderEntity, StudyEntity } from "./types";

export interface Struggle {
  concept: string;
  label: string;
  week?: number;
  /** Higher is worse; a concept is listed from STRUGGLE_MIN. */
  score: number;
  gaps: number;
  openGaps: number;
  misconceptions: number;
  /** Mean card recall now (0–1), when it has at least MIN_CARDS cards. */
  recall?: number;
  cards: number;
  /** What was hard, for the rewrite's note: the gaps' own words, newest first. */
  hard: string[];
  rewritten?: number;
}

export const STRUGGLE_MIN = 3;
const MIN_CARDS = 3;
const RECALL_OK = 0.6;

/** The week a topic is taught in: its own, or its nearest parent's. */
export const topicWeek = (course: CourseData, id: string) => {
  const by = new Map((course.concepts ?? []).map((c) => [c.id, c]));
  for (let c = by.get(id); c; c = c.parent ? by.get(c.parent) : undefined) if (c.week !== undefined) return c.week;
  return undefined;
};

/**
 * Each concept's struggle: every gap a dialogue recorded (open ones twice), each misconception once
 * more, and, with enough cards, ten points per 1.0 of recall below 60%.
 */
export function struggles(course: CourseData, study: StudyEntity[], recall: Map<string, { mastery: number; cards: number }>, renderedWeeks?: Set<number>): Struggle[] {
  const out: Struggle[] = [];
  for (const c of course.concepts ?? []) {
    const row = study.find((s) => !s.deleted && s.data.concept === c.id);
    const gaps = row?.data.gaps ?? [];
    const open = gaps.filter((g) => !g.closedAt);
    const mis = gaps.filter((g) => g.misconception).length;
    const r = recall.get(c.id);
    const lowRecall = r && r.cards >= MIN_CARDS ? Math.max(0, RECALL_OK - r.mastery) * 10 : 0;
    const score = Math.round((gaps.length + open.length + mis + lowRecall) * 10) / 10;
    const week = topicWeek(course, c.id);
    if (renderedWeeks && (week === undefined || !renderedWeeks.has(week))) continue;
    out.push({
      concept: c.id, label: c.label, ...(week !== undefined ? { week } : {}), score,
      gaps: gaps.length, openGaps: open.length, misconceptions: mis,
      ...(r && r.cards >= MIN_CARDS ? { recall: Math.round(r.mastery * 100) / 100 } : {}), cards: r?.cards ?? 0,
      hard: [...gaps].sort((a, b) => b.at - a.at).slice(0, 5).map((g) => `${g.misconception ? "thought " : ""}${g.text}`),
      ...(course.writingNotes?.[c.id] ? { rewritten: course.writingNotes[c.id].at } : {}),
    });
  }
  return out.filter((s) => s.score >= STRUGGLE_MIN).sort((a, b) => b.score - a.score || a.concept.localeCompare(b.concept));
}

/** Why it's listed, in a line. */
export function struggleLine(s: Struggle): string {
  return [
    s.gaps && `${s.gaps} gap${s.gaps === 1 ? "" : "s"} in dialogues${s.openGaps ? ` (${s.openGaps} open)` : ""}`,
    s.misconceptions && `${s.misconceptions} misconception${s.misconceptions === 1 ? "" : "s"}`,
    s.recall !== undefined && s.recall < RECALL_OK && `card recall ${Math.round(s.recall * 100)}% over ${s.cards} cards`,
  ].filter(Boolean).join(" · ");
}

/** The note the Mac writes with: what students who read the section still found hard (their gaps' words). */
export function noteFor(s: Struggle): string {
  return `Students who read this section still found these hard: ${s.hard.map((h) => `“${h}”`).join("; ")}. Make these points clear from the sources.`.slice(0, 1200);
}

/** Sets (or, with null, takes away) a concept's rewrite note. `job`: the revision that writes with it; without one the next page job does. */
export async function setWritingNote(courseId: string, concept: string, note: string | null, job?: string, now = Date.now()) {
  await patchCourse(courseId, (c) => {
    const { [concept]: _old, ...rest } = c.writingNotes ?? {};
    void _old;
    return { ...c, writingNotes: note ? { ...rest, [concept]: { note, at: now, ...(job ? { job } : {}) } } : rest };
  });
}

/** The course's struggles, for the panel. */
export async function courseStruggles(folder: FolderEntity, study: StudyEntity[], cards: CardEntity[], states: Map<string, CardStateEntity>, now = Date.now()) {
  const course = folder.data.course;
  if (!course?.concepts?.length) return [];
  const rendered = new Set((await courseNotebooks(folder.id)).flatMap((n) => {
    const m = /\/w(\d+)\/reference$/.exec(n.data.doc ?? "");
    return m ? [Number(m[1])] : [];
  }));
  return struggles(course, study, await mastery(course, cards, states, now), rendered);
}

/** The signal an evaluation can weigh by (plan 4.2): concept ids and scores only, nothing a student wrote. */
export function exportSignal(code: string, list: Struggle[]) {
  return { course: code, exportedAt: new Date().toISOString().slice(0, 10), concepts: Object.fromEntries(list.map((s) => [s.concept, s.score])) };
}
