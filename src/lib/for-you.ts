// The For-you blocks on a course's Reference (docs/course-generation-plan.md 2.3): what each studied concept's
// record has open goes to the Mac with every page job (bridge/compose.ts writeForYou), and when a
// dialogue changes it, the affected weeks are rendered again, at most every REFRESH_MS per course
// and only while nothing else for the course is queued. The Mac writes only the For-you blocks (the
// rest comes from its cache), and a page whose only change is that block applies without a preview
// (src/lib/pipeline.ts onlyPersonal).

import { db } from "./db";
import { activeCourseJobs, courseProcessing, startPipeline } from "./course-jobs";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import type { FolderEntity, StudyEntity } from "./types";

export const REFRESH_MS = 6 * 3_600_000;
const MAX_OPEN = 8;

/** Mirrors bridge/compose.ts StudyOpen. */
export interface StudyOpen {
  gaps: { text: string; misconception?: boolean; at: number }[];
  questions: { text: string; at: number }[];
}

/** What's open per concept, for concepts that have anything open. */
export function studyOpen(rows: StudyEntity[]): Record<string, StudyOpen> {
  const out: Record<string, StudyOpen> = {};
  for (const r of rows) {
    if (r.deleted) continue;
    const gaps = r.data.gaps.filter((g) => !g.closedAt).slice(-MAX_OPEN).map((g) => ({ text: g.text.slice(0, 300), ...(g.misconception ? { misconception: true } : {}), at: g.at }));
    const questions = r.data.questions.filter((q) => !q.closedAt).slice(-MAX_OPEN).map((q) => ({ text: q.text.slice(0, 300), at: q.at }));
    if (gaps.length || questions.length) out[r.data.concept] = { gaps, questions };
  }
  return out;
}

const sig = (o: StudyOpen | undefined) => (o ? JSON.stringify([o.gaps.map((g) => [g.text, !!g.misconception]).sort(), o.questions.map((q) => q.text).sort()]) : "");
const key = (courseId: string) => `padsync.foryou.${courseId}`;

interface Seen { at: number; concepts: Record<string, string> }

function readSeen(courseId: string): Seen {
  try {
    return JSON.parse(localStorage.getItem(key(courseId)) ?? "") as Seen;
  } catch {
    return { at: 0, concepts: {} };
  }
}

/** The weeks whose For-you blocks are out of date: a concept's open items changed, and its week has pages. */
export function staleWeeks(course: FolderEntity, open: Record<string, StudyOpen>, seen: Seen, renderedWeeks: Set<number>): number[] {
  const week = new Map((course.data.course?.concepts ?? []).map((c) => [c.id, c.week]));
  const ids = new Set([...Object.keys(open), ...Object.keys(seen.concepts)]);
  const out = new Set<number>();
  for (const id of ids) {
    if (sig(open[id]) === (seen.concepts[id] ?? "")) continue;
    // A concept's week is its own, or its nearest ancestor's.
    let w = week.get(id);
    for (let p = id; w === undefined && p.includes("."); ) {
      p = p.slice(0, p.lastIndexOf("."));
      w = week.get(p);
    }
    if (w !== undefined && renderedWeeks.has(w)) out.add(w);
  }
  return [...out].sort((a, b) => a - b);
}

/** After a dialogue changed a course's record: render again the weeks whose For-you is out of date (rate-limited). */
export async function maybeRefreshForYou(courseId: string, now = Date.now()): Promise<number[]> {
  const course = (await db.entities.get(courseId)) as FolderEntity | undefined;
  if (!course?.data.course?.concepts?.length || activeCourseJobs(courseId).length || !courseProcessing(courseId).commentary) return [];
  const seen = readSeen(courseId);
  if (now - seen.at < REFRESH_MS) return [];
  const open = studyOpen(await courseStudy(courseId));
  const rendered = new Set((await courseNotebooks(courseId)).flatMap((n) => {
    const m = /\/w(\d+)\/reference$/.exec(n.data.doc ?? "");
    return m ? [Number(m[1])] : [];
  }));
  const weeks = staleWeeks(course, open, seen, rendered);
  if (!weeks.length) return [];
  await startPipeline(course, "pages", { weeksToRender: weeks }, { background: true });
  try {
    localStorage.setItem(key(courseId), JSON.stringify({ at: now, concepts: Object.fromEntries(Object.entries(open).map(([id, o]) => [id, sig(o)])) } satisfies Seen));
  } catch {
    // Private mode: the next record tries again, still at most what the Mac's cache allows.
  }
  return weeks;
}
