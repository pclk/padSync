import { describe, expect, it } from "vitest";
import { compareMetrics, conceptReport, coverageOf, leadsFor, metricsOf, readingMinutes, sourceReport, type EvalMetrics, type GenerationReport } from "../bridge/report";
import type { PageUnit } from "../bridge/pages";
import type { Composed } from "../bridge/compose";

// What a course run made and took out (bridge/report.ts, course generation plan 0.1, 1.1, 2.1).

const unit = (id: string, o: Partial<PageUnit> = {}): PageUnit => ({
  id, kind: "passage", concepts: ["C1"], quote: "word ".repeat(100).trim(), sourceId: "s", sourceName: "Notes.pdf", sourcePath: "Week 1/Notes.pdf", sourceClass: "readable", ...o,
} as PageUnit);

describe("coverage", () => {
  it("counts a definition or theorem, an intuition (or a figure or lecture clip), a worked example and practice", () => {
    expect(coverageOf([unit("a", { role: "definition" })])).toEqual({ definition: true, intuition: false, example: false, practice: false });
    expect(coverageOf([unit("a", { role: "theorem" }), unit("f", { kind: "figure" })])).toMatchObject({ definition: true, intuition: true });
    expect(coverageOf([unit("c", { t: 30 })]).intuition).toBe(true);
    expect(coverageOf([unit("p", { kind: "problem" })])).toMatchObject({ example: false, practice: false });
    expect(coverageOf([unit("p", { kind: "problem", solution: "x" })])).toMatchObject({ example: true, practice: true });
    // A solution the page shows as a picture is one too: the page it is on, or its question's own, already there.
    const pictured = (o: Partial<PageUnit>) => coverageOf([unit("p", { kind: "problem", page: 1, ...o })]).example;
    expect([pictured({ solutionPage: 5, slide: "img" }), pictured({ solutionPage: 1, image: "img" })]).toEqual([true, true]);
    expect([pictured({ solutionPage: 5 }), pictured({ solutionPage: 5, image: "img" }), pictured({ slide: "img" })]).toEqual([false, false, false]);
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

  const ev = (r: GenerationReport, calls = 2): EvalMetrics => ({ step: "pages", at: "", metrics: metricsOf(r), report: r, calls: Array.from({ length: calls }, () => ({ label: "x", seconds: 60 })) });
  it("compares two evaluations and names the concepts that got worse", () => {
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

  it("flags an omitted written concept even when a new one replaces it, ordered by struggle", () => {
    const a = report(), b = report({ roles: ["definition"] });
    const c = a.weeks[0].concepts[0];
    a.weeks[0].concepts.push({ ...c, concept: "C2", label: "Sets" });
    b.weeks[0].concepts.push({ ...c, concept: "C3", label: "Functions" });
    b.weeks[0].concepts[0].uncited.push("References missing");
    const diff = compareMetrics(ev(a), ev(b), { C2: 4 });
    expect(diff.worse).toEqual([
      "C2 Sets: missing from candidate (previously written) [struggle 4]",
      "C1 Relations: lost an intuition",
      "C1 Relations: uncited sentences 0 → 1",
    ]);
    expect(diff.lines).toContain("  Added C3 Functions");
  });

  it("distinguishes intentional scope changes from an entire week failing to render", () => {
    const a = report();
    a.weeks.push({ week: 2, concepts: [{ ...a.weeks[0].concepts[0], concept: "C2", label: "Sets" }], rejected: [] });
    const both = { ...ev(a), weeksToRender: [2, 1] };
    const one = { ...ev(report()), weeksToRender: [1] };
    const different = compareMetrics(both, one);
    expect(different.worse).toEqual([]);
    expect(different.issues.join(" ")).toContain("--weeks 1");
    expect(compareMetrics(both, one, undefined, [1])).toMatchObject({ issues: [], worse: [], baseline: { metrics: { written: 1 } } });
    expect(compareMetrics(both, { ...one, weeksToRender: [1, 2], deferredWeeks: [2] }).worse)
      .toEqual(["C2 Sets: missing from candidate (previously written)"]);
    expect(() => compareMetrics({ ...one, course: "A" }, { ...one, course: "B" })).toThrow("Different courses");
    expect(() => compareMetrics(both, { ...both, step: "process" })).toThrow("Different steps");
    expect(() => compareMetrics(both, one, undefined, [2])).toThrow("Shared weeks");
  });

  it("separates elapsed time from concurrent calls and never treats partial measurements as savings", () => {
    const r = report();
    r.sources[0].fresh = false;
    r.weeks[0].rejected.push({ text: "Overview", why: "unfounded" });
    const tokenUsage = { input: 700, output: 200, cached: 100, calls: 2, reported: 2, phases: {} };
    const a = { ...ev(r), tokenUsage, elapsedMs: 63000 };
    const b = { ...ev(r, 1), tokenUsage: { ...tokenUsage, reported: 1 } };
    const diff = compareMetrics(a, b);
    expect(diff.baseline.metrics).toMatchObject({ rejected: 1, rejectRate: 0, dropRate: null });
    expect(diff.baseline.usage).toEqual({ elapsedSeconds: 63, modelSeconds: 120, calls: 2, reported: 2, tokens: 900 });
    expect(diff.candidate.usage).toEqual({ elapsedSeconds: null, modelSeconds: null, calls: 2, reported: 1, tokens: null });
    expect(compareMetrics(a, { ...a, tokenUsage: { ...tokenUsage, cacheAmbiguous: true } }).candidate.usage.tokens).toBeNull();
    const bridge = { ...a, calls: undefined, tokenUsage: { ...tokenUsage, phaseMs: { write: 7250 },
      phases: { write: { input: 700, output: 200, calls: 2 } } } };
    expect(compareMetrics(a, bridge).candidate.usage.modelSeconds).toBe(7.3);
    bridge.tokenUsage.phases.write.calls = 1;
    expect(compareMetrics(a, bridge).candidate.usage.modelSeconds).toBeNull();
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
