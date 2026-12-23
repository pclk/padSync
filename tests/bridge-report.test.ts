import { describe, expect, it } from "vitest";
import { compareMetrics, conceptReport, coverageOf, leadsFor, metricsOf, readingMinutes, sourceReport, type EvalMetrics, type GenerationReport } from "../bridge/report";
import type { PageUnit } from "../bridge/pages";
import type { Composed } from "../bridge/compose";

// What a course run made and took out (bridge/report.ts, docs/course-generation-plan.md 0.1, 1.1, 2.1).

const unit = (id: string, o: Partial<PageUnit> = {}): PageUnit => ({
  id, kind: "passage", concepts: ["C1"], quote: "word ".repeat(100).trim(), sourceId: "s", sourceName: "Notes.pdf", sourcePath: "Week 1/Notes.pdf", sourceClass: "readable", ...o,
} as PageUnit);

describe("coverage", () => {
  it("counts a definition or theorem, an intuition (or a figure or lecture clip), a worked example and practice", () => {
    expect(coverageOf([unit("a", { role: "definition" })])).toEqual({ definition: true, intuition: false, example: false, practice: false });
    expect(coverageOf([unit("a", { role: "theorem" }), unit("f", { kind: "figure" })])).toMatchObject({ definition: true, intuition: true });
    expect(coverageOf([unit("c", { t: 30 })]).intuition).toBe(true);
    expect(coverageOf([unit("p", { kind: "problem" })])).toMatchObject({ example: false, practice: true });
    expect(coverageOf([unit("p", { kind: "problem", solution: "x" })])).toMatchObject({ example: true, practice: true });
    const withExample = { concept: "C1", body: [{ t: "example", id: "p" }], recall: [], problems: [] } as Composed;
    expect(coverageOf([unit("a")], withExample).example).toBe(true);
  });

  it("points at a folded unit of the concept's own first, then the nearest concept that has one", () => {
    const own = [unit("shown", { role: "intuition" }), unit("hidden", { role: "intuition", page: 4 })];
    const near = [{ id: "C0", label: "Sets", units: [unit("e", { concepts: ["C0"], kind: "problem", solution: "s" })] }];
    expect(leadsFor(["intuition", "example", "definition"], { own, shown: new Set(["shown"]), near })).toEqual([
      { role: "intuition", unit: { id: "hidden", sourceName: "Notes.pdf", page: 4 } },
      { role: "example", concept: { id: "C0", label: "Sets" }, unit: { id: "e", sourceName: "Notes.pdf" } },
      { role: "definition" },
    ]);
  });

  it("estimates reading time from what the section prints", () => {
    const byId = new Map([["a", unit("a")]]);
    const w = { concept: "C1", body: [{ t: "say", text: "word ".repeat(100), cite: ["a"] }, { t: "show", id: "a" }], recall: [{ q: "word ".repeat(200), text: "", cite: [] }], problems: [] } as unknown as Composed;
    expect(readingMinutes([unit("a")], w, byId)).toBe(2);
    expect(readingMinutes([unit("a"), unit("b")], undefined, byId)).toBe(1);
  });
});

describe("the report", () => {
  const report = (o: { written?: boolean; rejected?: number; minutes?: number; roles?: string[] } = {}): GenerationReport => {
    const units = (o.roles ?? ["definition", "intuition"]).map((role, i) => unit(`u${i}`, { role }));
    const r = conceptReport({ id: "C1", label: "Relations" }, {
      writing: { concept: "C1", written: o.written ?? true, sources: 3, rest: 1, problems: 0, folded: 2, blocks: { say: 4, show: 3 }, recall: 2, uncited: [], rejected: Array.from({ length: o.rejected ?? 0 }, () => ({ text: "x", why: "y" })), cached: false },
      units, byId: new Map(units.map((u) => [u.id, u])), near: [],
    });
    return { version: 1, weeks: [{ week: 1, concepts: [{ ...r, readingMinutes: o.minutes ?? 6 }], rejected: [] }], sources: [sourceReport({ id: "s", name: "Notes.pdf" }, { units: units.map((u) => ({ kind: u.kind, role: u.role })), dropped: ["Def 1: quote not found in the file"] }, { fresh: true })] };
  };

  it("adds up to the numbers an evaluation compares", () => {
    const m = metricsOf(report({ rejected: 1 }));
    expect(m).toMatchObject({ concepts: 1, written: 1, coverage: { definition: 1, intuition: 1, example: 0, practice: 0 }, dropRate: 0.333, rejected: 1, rest: 1, folded: 2, readingMinutes: { mean: 6, outsideTarget: 0 } });
    // 4 said + 2 recall + 1 rejected claims written.
    expect(m.rejectRate).toBe(0.143);
  });

  it("compares two evaluations and names the concepts that got worse", () => {
    const ev = (r: GenerationReport, calls = 2): EvalMetrics => ({ step: "pages", at: "", metrics: metricsOf(r), report: r, calls: Array.from({ length: calls }, () => ({ label: "x", seconds: 60 })) });
    const same = compareMetrics(ev(report()), ev(report()));
    expect(same.worse).toEqual([]);
    expect(same.lines.every((l) => l.startsWith(" "))).toBe(true);
    const worse = compareMetrics(ev(report()), ev(report({ roles: ["definition"], rejected: 2, minutes: 12 }), 1));
    expect(worse.worse).toEqual([
      "C1 Relations: lost an intuition",
      "C1 Relations: 2 more claims rejected",
      "C1 Relations: reading time 6 → 12 min",
    ]);
    expect(worse.lines.find((l) => l.includes("with an intuition"))).toMatch(/^− /);
    expect(worse.lines.find((l) => l.includes("model calls"))).toMatch(/^\+ /);
  });
});

describe("urgency (plan 3.1)", () => {
  it("orders this week and the coming ones first, then the taught ones most recent first", async () => {
    const { weekUrgency } = await import("../src/lib/urgency");
    const { urgencyOrder } = await import("../bridge/pipeline");
    const now = Date.UTC(2026, 9, 14);
    expect(weekUrgency({ weeks: [{ n: 1, from: "2026-09-28" }, { n: 2, from: "2026-10-05" }, { n: 3, from: "2026-10-12" }, { n: 4, from: "2026-10-19" }, { n: 5 }] }, now)).toEqual([3, 4, 2, 1]);
    expect(weekUrgency({ weeks: [{ n: 1 }] }, now)).toBeUndefined();
    expect(urgencyOrder([1, 2, 3, 5], [3, 4, 2])).toEqual([3, 2, 1, 5]);
    expect(urgencyOrder([2, 1])).toEqual([1, 2]);
  });
});
