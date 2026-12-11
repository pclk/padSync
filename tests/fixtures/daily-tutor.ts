import type { DailyInputs } from "@/lib/daily-session";
import type { CardData, CardEntity, CardStateEntity, FolderEntity, StudyData, StudyEntity } from "@/lib/types";

// The tutoring fixture for Today's plan (src/lib/daily-session.ts, ported in PadModel/Today.swift):
// two courses, 14 concepts across every case the diagnostic and practice slots read — cold (no
// record), low mastery, 2+ open gaps, diagnosed in the last 7 days, solid from cards, satisfied by
// the AI, a follow-up due on a fresh and a stale record, a heavy card load (> 30 due), and an exam
// within 14 days. tests/golden/today.golden.ts writes its plans to the shared golden JSON that
// TodayTests.swift replays; tests/daily-session.test.ts checks the schedules by hand.

export const NOW = Date.UTC(2026, 9, 1, 2, 0, 0); // 1 Oct 2026, 10:00 in Singapore
const DAY = 86_400_000;

const gap = (id: string, closed = false) => ({ id, text: `gap ${id}`, at: NOW - 9 * DAY, ...(closed ? { closedAt: NOW - DAY } : {}) });
const record = (concept: string, d: Partial<StudyData>): StudyData => ({ concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: NOW - DAY, ...d });
const row = (course: string, d: StudyData): StudyEntity => ({ id: `study-${course}-${d.concept}`, kind: "study", notebookId: course, parentId: "", hlc: "", deleted: 0, dirty: 0, data: d }) as StudyEntity;
const followUp = (id: string, dueAt: number) => ({ id, gapId: "g1", gapText: "gap", correctedAt: NOW - 5 * DAY, dueAt, intervalDays: 3, status: "scheduled" as const, attempts: [] });
const diagnosed = (at: number) => ({ id: `d${at}`, at, hypotheses: [], diagnosedHypothesisId: null, confidence: "mixed" as const });

export interface TutorVariant { name: string; dueCards?: number; examInDays?: number | null; recall?: boolean; clock?: number }

export function tutorInputs(v: TutorVariant): { input: DailyInputs; now: number } {
  const now = v.clock ?? NOW;
  const examIn = v.examInDays === undefined ? 10 : v.examInDays;
  const ma: FolderEntity = { id: "ma1521", kind: "folder", notebookId: "ma1521", parentId: "", hlc: "", deleted: 0, dirty: 0, data: { name: "MA1521", createdAt: 0, course: {
    code: "MA1521",
    concepts: [
      { id: "C1", label: "Limits", week: 1 }, { id: "C2", label: "Continuity", week: 2, related: ["C1"] }, { id: "C3", label: "Derivatives", week: 3 },
      { id: "C3.1", label: "Chain rule", parent: "C3", related: ["C2"] }, { id: "C4", label: "Integrals", week: 4 }, { id: "C5", label: "Series", week: 5 },
      { id: "C6", label: "Taylor", week: 6, related: ["C3", "C5"] }, { id: "C7", label: "ODEs", week: 7 },
    ],
    weeks: [1, 2, 3, 4, 5, 6, 7].map((n) => ({ n, from: new Date(Date.UTC(2026, 7, 10 + 7 * (n - 1))).toISOString().slice(0, 10) })),
    stats: {
      C1: { passages: 4, problems: 3, pastYear: 1, marks: 6, lecture: 900, figures: 1 }, C2: { passages: 6, problems: 5, pastYear: 2, marks: 12, lecture: 1200, figures: 0 },
      "C3.1": { passages: 3, problems: 6, pastYear: 2, marks: 10, lecture: 600, figures: 2 }, C4: { passages: 5, problems: 2, pastYear: 0, marks: 0, lecture: 1500, figures: 1 },
      C5: { passages: 2, problems: 2, pastYear: 1, marks: 8, lecture: 300, figures: 0 }, C6: { passages: 7, problems: 4, pastYear: 3, marks: 15, lecture: 1800, figures: 3 },
    },
    assessments: [
      ...(examIn === null ? [] : [{ key: "mid", title: "Midterm", kind: "exam" as const, start: new Date(now + examIn * DAY).toISOString() }]),
      { key: "q2", title: "Quiz 2", kind: "quiz" as const, start: "2026-11-20" },
    ],
  } } } as FolderEntity;
  const cs: FolderEntity = { id: "cs1231s", kind: "folder", notebookId: "cs1231s", parentId: "", hlc: "", deleted: 0, dirty: 0, data: { name: "CS1231S", createdAt: 0, course: {
    code: "CS1231S",
    concepts: [
      { id: "C1", label: "Logic", week: 1 }, { id: "C2", label: "Proofs", week: 2, related: ["C1"] }, { id: "C3", label: "Sets", week: 3 },
      { id: "C4", label: "Relations", week: 4, related: ["C3"] }, { id: "C5", label: "Functions", week: 5 }, { id: "C6", label: "Graphs", week: 6 },
    ],
    weeks: [{ n: 1, from: "2026-08-10" }, { n: 3, from: "2026-08-24" }, { n: 4, from: "2026-08-31" }],
    stats: { C2: { passages: 3, problems: 4, pastYear: 1, marks: 5, lecture: 600, figures: 0 }, C3: { passages: 2, problems: 1, pastYear: 0, marks: 0, lecture: 300, figures: 0 }, C4: { passages: 5, problems: 6, pastYear: 2, marks: 9, lecture: 900, figures: 1 }, C6: { passages: 1, problems: 1, pastYear: 0, marks: 0, lecture: 0, figures: 0 } },
    assessments: [{ key: "final", title: "Final", kind: "exam" as const, start: "2026-11-28" }],
  } } } as FolderEntity;
  const study: Record<string, StudyEntity[]> = {
    ma1521: [
      // C1 low: recited, one gap open.
      row("ma1521", record("C1", { phases: { recite: NOW - 3 * DAY }, gaps: [gap("g1")] })),
      // C2: three open gaps, never diagnosed — the diagnostic.
      row("ma1521", record("C2", { phases: { recite: NOW - 2 * DAY }, gaps: [gap("g1"), gap("g2"), gap("g3"), gap("g4", true)] })),
      // C3.1: two open gaps but diagnosed 3 days ago — not again yet; still the gap to work on.
      row("ma1521", record("C3.1", { phases: { recite: NOW - 4 * DAY }, gaps: [gap("g1"), gap("g2")], diagnostics: [diagnosed(NOW - 3 * DAY)] })),
      // C4 solid from the dialogues, recently updated, with a follow-up due: not practice yet.
      row("ma1521", record("C4", { phases: { recite: 1, review: 2 }, satisfied: { user: 3, ai: true }, updatedAt: NOW - DAY, followUps: [followUp("fu-c4", NOW - DAY)] })),
      // C5 satisfied by the AI, stale record, follow-up due: practice.
      row("ma1521", record("C5", { phases: { recite: 1 }, satisfied: { ai: true }, updatedAt: NOW - 6 * DAY, followUps: [followUp("fu-c5", NOW - 2 * DAY)] })),
      // C6 solid from cards (recall), no follow-ups.
      row("ma1521", record("C6", { phases: { recite: 1 }, updatedAt: NOW - DAY })),
      // C7 has no record: cold. (C3 is a parent with no record either.)
    ],
    cs1231s: [
      // C1 diagnosed 10 days ago with two gaps: eligible again (but lower priority than MA's C2).
      row("cs1231s", record("C1", { phases: { recite: 1 }, gaps: [gap("g1"), gap("g2")], diagnostics: [diagnosed(NOW - 10 * DAY)] })),
      // C2 satisfied fully: practice candidate.
      row("cs1231s", record("C2", { phases: { recite: 1, review: 2 }, satisfied: { user: 4, ai: true }, updatedAt: NOW - 2 * DAY })),
      // C4 reopened by new material, no gaps.
      row("cs1231s", record("C4", { phases: { recite: 1 }, reopened: { at: NOW - DAY, what: "new slides" } })),
      // C5 low with one gap and a deleted twin row.
      row("cs1231s", record("C5", { phases: { recite: 1 }, gaps: [gap("g1")] })),
      { ...row("cs1231s", record("C6", { gaps: [gap("g1"), gap("g2"), gap("g3")] })), deleted: 1 } as StudyEntity,
    ],
  };
  const recall: DailyInputs["recall"] = v.recall === false ? undefined : {
    ma1521: { C1: 0.5, C2: 0.3, C3: 0.62, "C3.1": 0.62, C4: 0.8, C5: 0.4, C6: 0.92, C7: 0.1 },
    cs1231s: { C2: 0.7, C3: 0.95, C4: 0.66 },
  };
  const cards: CardEntity[] = [];
  const states = new Map<string, CardStateEntity>();
  for (let i = 0; i < (v.dueCards ?? 4); i++) {
    const id = `k${String(i).padStart(3, "0")}`;
    cards.push({ id, kind: "card", notebookId: i % 2 ? "ma1521" : "cs1231s", parentId: "", hlc: "", deleted: 0, dirty: 0, data: { type: "basic", front: "Q", back: "A", createdAt: NOW - i } as CardData } as CardEntity);
    states.set(`${id}:0`, { id: `${id}:0`, kind: "cardstate", notebookId: "x", parentId: id, hlc: "", deleted: 0, dirty: 0, data: { due: now - DAY, lastAt: now - 3 * DAY, firstAt: now - 9 * DAY, reps: 2, lapses: 0, fsrs: {} } } as CardStateEntity);
  }
  return {
    now,
    input: {
      courses: [ma, cs], notebooks: { ma1521: [{ id: "n-ma-ref" }], cs1231s: [] }, study, cards, states,
      conceptSections: { "n-ma-ref": [{ id: "s-c1", concept: "C1" }, { id: "s-c31", concept: "C3.1" }, { id: "s-c2", concept: "C2" }] },
      ...(recall ? { recall } : {}),
    },
  };
}

export const TUTOR_VARIANTS: TutorVariant[] = [
  { name: "base" },
  { name: "heavy-cards", dueCards: 31 },
  { name: "no-exam", examInDays: null },
  { name: "exam-tomorrow", examInDays: 1 },
  { name: "dialogues-only", recall: false },
  { name: "a-week-later", clock: NOW + 7 * 86_400_000 },
];
