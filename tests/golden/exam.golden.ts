import { it } from "vitest";
import { canRevealFeedback, isActiveTimedExam, remainingExamMs } from "@/lib/exam-clock";
import { examSummary } from "@/lib/exams";
import type { QuestionGrade } from "@/lib/method-mark-types";
import type { ExamMeta } from "@/lib/types";
import { rng, writeGolden } from "./write";

// Timed papers' clock, lock and submission summary (src/lib/exam-clock.ts, exams.ts), ported in
// ios/Packages/PadModel/Sources/PadModel/Exam.swift.

it("writes exam goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const r = rng(23);
  const now = Date.UTC(2026, 11, 7, 3, 0, 0);
  const exams: ExamMeta[] = [
    { courseId: "c", mode: "practice", createdAt: 1, questions: [] },
    { courseId: "c", mode: "timed-mock", createdAt: 1, durationMinutes: 90, questions: [] },
    { courseId: "c", mode: "timed-mock", createdAt: 1, durationMinutes: 90, startedAt: now - 30 * 60_000, questions: [] },
    { courseId: "c", mode: "timed-mock", createdAt: 1, durationMinutes: 90, startedAt: now - 95 * 60_000, pausedMs: 10 * 60_000, questions: [] },
    { courseId: "c", mode: "timed-mock", createdAt: 1, durationMinutes: 90, startedAt: now - 120 * 60_000, questions: [] },
    { courseId: "c", mode: "timed-mock", createdAt: 1, durationMinutes: 90, startedAt: now - 10 * 60_000, submittedAt: now - 60_000, questions: [] },
    { courseId: "c", mode: "practice", createdAt: 1, startedAt: now - 1000, questions: [] },
  ];
  exams.forEach((e, i) => {
    const rem = remainingExamMs(e, now);
    cases.push({ name: `clock-${i}`, input: { op: "clock", exam: e, now }, output: { remaining: Number.isFinite(rem) ? rem : null, active: isActiveTimedExam(e), reveal: canRevealFeedback(e) } });
  });
  for (let k = 0; k < 12; k++) {
    const concepts = ["C1", "C2", "C3", "C4"];
    const questions = Array.from({ length: 1 + Math.floor(r() * 5) }, (_, i) => ({
      sectionId: `s${i}`, conceptIds: concepts.filter(() => r() < 0.5).slice(0, 3).concat(r() < 0.5 ? [] : ["C1"]).filter((x, j, a) => a.indexOf(x) === j), marks: 1 + Math.floor(r() * 12), ...(r() < 0.6 ? { week: 1 + Math.floor(r() * 10) } : {}),
    })).map((q) => (q.conceptIds.length ? q : { ...q, conceptIds: ["C2"] }));
    const e: ExamMeta = { courseId: "c", mode: "timed-mock", createdAt: 1, questions };
    const grades = questions.filter(() => r() < 0.7).map((q) => ({ sectionId: q.sectionId, awarded: Math.floor(r() * (q.marks + 1)), maxMarks: q.marks, criteria: [], steps: [] }) as unknown as QuestionGrade);
    const labels = new Map([["C1", "Limits"], ["C3", "Series"]]);
    const misconceived = new Set(r() < 0.5 ? ["C4"] : []);
    const refs = new Map([["C1", { notebookId: "ref", sectionId: "r1" }]]);
    cases.push({ name: `summary-${k}`, input: { op: "summary", exam: e, grades: grades.map((g) => ({ sectionId: g.sectionId, awarded: g.awarded })), labels: Object.fromEntries(labels), misconceived: [...misconceived], refs: Object.fromEntries(refs) }, output: examSummary(e, grades, labels, misconceived, refs) });
  }
  writeGolden("exam", { source: "src/lib/exam-clock.ts, src/lib/exams.ts" }, cases);
});
