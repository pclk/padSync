import type { ExamMeta } from "./types";

// A timed paper's clock and what it locks (FT-023), without the rest of src/lib/exams.ts (which
// brings zod): the notebook editor asks these at startup.

export const remainingExamMs = (e: ExamMeta, now: number) => (e.startedAt && e.durationMinutes ? Math.max(0, e.startedAt + e.durationMinutes * 60_000 + (e.pausedMs ?? 0) - now) : Infinity);
/** A timed paper being sat: answers, hints and AI help stay away. */
export const isActiveTimedExam = (e: ExamMeta | undefined) => !!e && e.mode === "timed-mock" && !!e.startedAt && !e.submittedAt;
/** Solutions and feedback: only once submitted (a practice exam: any time). */
export const canRevealFeedback = (e: ExamMeta | undefined) => !e || e.mode === "practice" || !!e.submittedAt;
