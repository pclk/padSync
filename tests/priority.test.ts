import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { importance, mastery, priorities, urgency } from "@/lib/priority";
import { newCard, promptsOf, scheduler, stateId } from "@/lib/cards";
import { newEntity } from "@/lib/store";
import type { CardEntity, CardStateData, CardStateEntity, CourseData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn() }));

// Priority (src/lib/priority.ts): importance × urgency × (1 − mastery).

const DAY = 86_400_000;
const NOW = Date.parse("2026-09-20T09:00:00");

const course: CourseData = {
  code: "CS1231S",
  concepts: [
    { id: "C4", label: "Sets", week: 4 },
    { id: "C5", label: "Relations", week: 5 },
    { id: "C5.1", label: "Equivalence relations", parent: "C5" },
    { id: "C9", label: "Graphs", week: 9 },
  ],
  weeks: [{ n: 4, from: "2026-09-01" }, { n: 5, from: "2026-09-08" }, { n: 9, from: "2026-10-12" }],
  stats: {
    C4: { passages: 4, problems: 2, pastYear: 0, marks: 0, lecture: 600, figures: 0 },
    "C5.1": { passages: 6, problems: 6, pastYear: 2, marks: 10, lecture: 1200, figures: 1 },
    C9: { passages: 2, problems: 1, pastYear: 0, marks: 0, lecture: 0, figures: 0 },
  },
  assessments: [
    { key: "midterm", title: "Midterm", kind: "exam", start: "2026-10-04T10:00+08:00" },
    { key: "final", title: "Final", kind: "exam", start: "2026-11-28" },
    { key: "ps3", title: "PS3 due", kind: "deadline", start: "2026-09-22" },
  ],
};

describe("importance", () => {
  it("weighs past-year marks, problems, lecture time and reading, a parent counting its children", () => {
    const imp = importance(course);
    expect(imp.get("C5.1")).toBe(1);
    expect(imp.get("C5")).toBe(1);
    expect(imp.get("C4")!).toBeGreaterThan(imp.get("C9")!);
    expect(imp.get("C9")!).toBeGreaterThan(0);
  });

  it("is neutral before any source is processed", () => {
    expect(importance({ ...course, stats: undefined }).get("C4")).toBe(0.5);
  });
});

describe("urgency", () => {
  it("comes from the next exam after the concept is taught (deadlines don't count)", () => {
    expect(urgency(course.concepts![2], course, NOW)).toMatchObject({ next: { title: "Midterm", days: 14 } });
    expect(urgency(course.concepts![2], course, NOW).urgency).toBeCloseTo(1 / 3);
    // Graphs come after the midterm: the final is next for them.
    expect(urgency(course.concepts![3], course, NOW).next).toMatchObject({ title: "Final" });
    expect(urgency(course.concepts![0], { ...course, assessments: [] }, NOW)).toEqual({ urgency: 0.1 });
  });
});

describe("mastery and priority", () => {
  it("is the cards' recall now, and puts what you'd forget before what you know", async () => {
    const known = newCard("nb", "", { type: "basic", front: "Q", back: "A", concept: "C4" });
    const fresh = newCard("nb", "", { type: "cloze", front: "{{c1::a}} {{c2::b}}", concept: "C5.1" });
    const state = (cardId: string, n: number, data: Partial<CardStateData>): CardStateEntity =>
      newEntity<"cardstate", CardStateData>("cardstate", "nb", cardId, { due: NOW + 30 * DAY, lastAt: NOW - DAY, firstAt: NOW - 60 * DAY, reps: 6, lapses: 0, fsrs: { stability: 60, stabilityFast: 50, difficulty: 3, state: 2 }, ...data }, stateId(cardId, n));
    const states = new Map([[stateId(known.id, 0), state(known.id, 0, {})], [stateId(fresh.id, 1), state(fresh.id, 1, { fsrs: { stability: 1, stabilityFast: 1, difficulty: 7, state: 2 }, lastAt: NOW - 10 * DAY })]]);
    const m = await mastery(course, [known, fresh], states, NOW);
    expect(m.get("C4")!.mastery).toBeGreaterThan(0.95);
    // One cloze prompt never answered counts 0; the other is mostly forgotten.
    expect(m.get("C5.1")!.mastery).toBeLessThan(0.4);
    expect(m.get("C5")).toEqual(m.get("C5.1"));
    expect(m.has("C9")).toBe(false);

    const list = await priorities(course, [known, fresh], states, NOW);
    expect(list.map((p) => [p.id, p.level])).toEqual([["C5", "high"], ["C5.1", "medium"], ["C9", "medium"], ["C4", "low"]]);
  });
});

// PS-102: states grouped by card once; the same numbers as scanning them all for each card.
describe("mastery at scale", () => {
  /** The previous mastery(): every state scanned for every card. */
  async function reference(c: CourseData, cards: CardEntity[], states: Map<string, CardStateEntity>, now: number) {
    const sched = await scheduler();
    const curve = (sched as unknown as { model: { forgettingCurve(m: unknown, days: number): number } }).model.forgettingCurve;
    const recall = new Map<string, number[]>();
    const count = new Map<string, number>();
    for (const card of cards) {
      const id = card.data.concept;
      if (!id || card.data.suspended) continue;
      count.set(id, (count.get(id) ?? 0) + 1);
      const rs = [...states.values()].filter((st) => st.parentId === card.id && !st.deleted).map((st) => {
        const r = curve(st.data.fsrs, Math.max(0, (now - st.data.lastAt) / DAY));
        return Number.isFinite(r) ? Math.min(1, Math.max(0, r)) : 0;
      });
      while (rs.length < promptsOf(card.data).length) rs.push(0);
      recall.set(id, [...(recall.get(id) ?? []), ...rs]);
    }
    return { recall, count };
  }
  const concepts = ["C4", "C5", "C5.1", "C9", "Other"];
  function fixture(n: number) {
    let seed = 11;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const cards: CardEntity[] = [];
    const states = new Map<string, CardStateEntity>();
    for (let i = 0; i < n; i++) {
      const cloze = rand() < 0.3;
      const card = newCard("nb", "", { type: cloze ? "cloze" : "basic", front: cloze ? "{{c1::a}} {{c2::b}} {{c3::c}}" : "Q", back: "A", concept: concepts[Math.floor(rand() * concepts.length)], ...(rand() < 0.05 ? { suspended: true } : {}) });
      cards.push(card);
      for (const k of cloze ? [1, 2, 3] : [0]) {
        if (rand() < 0.1) continue; // never answered
        const st = newEntity<"cardstate", CardStateData>("cardstate", "nb", card.id, { due: NOW, lastAt: NOW - Math.floor(rand() * 40) * DAY, firstAt: NOW - 90 * DAY, reps: 3, lapses: 0, fsrs: { stability: 1 + rand() * 60, stabilityFast: 1, difficulty: 1 + rand() * 9, state: 2 } }, stateId(card.id, k));
        if (rand() < 0.05) st.deleted = 1;
        states.set(st.id, st);
      }
    }
    return { cards, states };
  }

  it("gives the same mastery and priorities as scanning every state per card", async () => {
    const { cards, states } = fixture(600);
    const m = await mastery(course, cards, states, NOW);
    const { recall, count } = await reference(course, cards, states, NOW);
    const parent = { C4: ["C4"], C5: ["C5", "C5.1"], "C5.1": ["C5.1"], C9: ["C9"] } as Record<string, string[]>;
    for (const [id, kids] of Object.entries(parent)) {
      const rs = kids.flatMap((k) => recall.get(k) ?? []);
      expect(m.get(id)).toEqual({ mastery: rs.reduce((a, b) => a + b, 0) / rs.length, cards: kids.reduce((k, c) => k + (count.get(c) ?? 0), 0) });
    }
    expect(m.has("Other")).toBe(false);
  });

  it("ranks 10,000 cards and 9,000 states in milliseconds", async () => {
    const { cards, states } = fixture(10_000);
    const trimmed = new Map([...states].slice(0, 9_000));
    await priorities(course, cards, trimmed, NOW);
    const runs: number[] = [];
    for (let i = 0; i < 9; i++) {
      const t = performance.now();
      await priorities(course, cards, trimmed, NOW);
      runs.push(performance.now() - t);
    }
    const median = runs.sort((a, b) => a - b)[4];
    console.log(`priorities over 10,000 cards and 9,000 states: median ${median.toFixed(1)} ms`);
    expect(median).toBeLessThan(50);
  });
});
