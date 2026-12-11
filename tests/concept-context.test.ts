import { describe, expect, it } from "vitest";
import { conceptContextBlock, getConceptContextSummary, masteryFrom, statusOf, SOLID } from "@/lib/priority";
import { dialogueMastery } from "@/lib/concept-context";
import { conceptOf, phaseOf, studyFile } from "@/lib/study-file";
import { RECORD_PROMPT } from "@/lib/study";
import type { CourseConcept, StudyData } from "@/lib/types";

// study.md's Concept Context (src/lib/concept-context.ts, re-exported by priority.ts): the student's
// standing on a concept and its foundations, read-only for the study partner.

const TREE: CourseConcept[] = [
  { id: "C2", label: "Sets", week: 2 },
  { id: "C3", label: "Functions", week: 3 },
  { id: "C5", label: "Relations", week: 5 },
  { id: "C5.1", label: "Equivalence relations", parent: "C5", related: ["C2", "C3", "C9"] },
  { id: "C9", label: "Graphs", week: 9 },
];
const rec = (concept: string, extra: Partial<StudyData> = {}): StudyData => ({ concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0, ...extra });
const gap = (id: string, text: string, closedAt?: number) => ({ id, text, at: 1, ...(closedAt ? { closedAt } : {}) });

describe("getConceptContextSummary", () => {
  it("calls a concept with neither cards nor dialogues cold", () => {
    const s = getConceptContextSummary("C5.1", TREE, new Map(), () => null);
    expect(s.status).toBe("cold");
    expect(s.mastery).toBeNull();
    expect(s.openGaps).toEqual([]);
  });

  it("splits low from solid at 0.65", () => {
    expect(statusOf(SOLID - 0.01)).toBe("low");
    expect(statusOf(SOLID)).toBe("solid");
    expect(getConceptContextSummary("C5.1", TREE, {}, (id) => (id === "C5.1" ? 0.4 : 0.9)).status).toBe("low");
    expect(getConceptContextSummary("C5.1", TREE, {}, () => 0.9).status).toBe("solid");
  });

  it("finds a weak parent and weak earlier-week related concepts, never later-week ones", () => {
    const m: Record<string, number> = { "C5.1": 0.9, C5: 0.3, C2: 0.5, C3: 0.95, C9: 0.1 };
    const s = getConceptContextSummary("C5.1", TREE, {}, (id) => m[id] ?? null);
    expect(s.weakPrereqs.map((p) => p.id)).toEqual(["C5", "C2"]);
    expect(s.weakPrereqs[0]).toEqual({ id: "C5", label: "Relations", mastery: 0.3, openGapCount: 0 });
  });

  it("counts a solid prerequisite with open gaps as weak, and lists the concept's own open gaps", () => {
    const studies = new Map([
      ["C3", rec("C3", { gaps: [gap("g1", "domain vs codomain"), gap("g2", "old", 5)] })],
      ["C5.1", rec("C5.1", { gaps: [gap("g1", "transitivity"), gap("g2", "closed", 9), gap("g3", "partitions")] })],
    ]);
    const s = getConceptContextSummary("C5.1", TREE, studies, () => 0.9);
    expect(s.weakPrereqs).toEqual([{ id: "C3", label: "Functions", mastery: 0.9, openGapCount: 1 }]);
    expect(s.openGaps).toEqual(["transitivity", "partitions"]);
  });

  it("works without weeks or a known concept", () => {
    const flat: CourseConcept[] = [{ id: "A", label: "a" }, { id: "B", label: "b", parent: "A", related: ["A"] }];
    expect(getConceptContextSummary("B", flat, {}, () => null).weakPrereqs.map((p) => p.id)).toEqual(["A"]);
    const unknown = getConceptContextSummary("Z9", flat, {}, () => null);
    expect(unknown).toMatchObject({ label: "Z9", weakPrereqs: [], status: "cold" });
  });

  it("blends card recall with the dialogues' verdict, as priority does", () => {
    const studies = { "C5.1": rec("C5.1", { phases: { recite: 1 }, satisfied: { ai: true } }) };
    const said = dialogueMastery(studies["C5.1"])!;
    expect(said).toBeCloseTo(0.6);
    const m = masteryFrom(studies, { "C5.1": 0.5 })("C5.1");
    expect(m).toEqual({ mastery: 0.6 * 0.5 + 0.4 * said, fsrsRecall: 0.5, dialogueMastery: said });
    expect(masteryFrom(studies)("C2")).toEqual({ mastery: null, fsrsRecall: null, dialogueMastery: null });
  });

  it("renders a compact read-only block", () => {
    const block = conceptContextBlock(getConceptContextSummary("C5.1", TREE, {}, (id) => (id === "C5.1" ? { mastery: 0.42, fsrsRecall: 0.5, dialogueMastery: 0.3 } : null)));
    expect(block.split("\n")[0]).toBe("## Concept Context");
    expect(block).toContain("- This concept: low, mastery 42% (cards 50%, dialogues 30%)");
    expect(block).toContain("C5 Relations (not studied yet)");
    expect(block).toContain("- Open gaps on it: none");
  });
});

describe("study.md with the Concept Context", () => {
  const course = { data: { name: "CS1231S", course: { code: "CS1231S", concepts: TREE } } } as never;
  const ref = { data: { title: "Reference", doc: "cs/w05/reference" } } as never;
  const section = { data: { title: "Eq", html: { body: "", css: "", concept: "C5.1" } } } as never;

  it("puts the block right after the title, before the phase's guide", () => {
    const text = studyFile(ref, section, course, null)!.text!;
    const lines = text.split("\n");
    expect(lines[0]).toBe("# Studying C5.1 Equivalence relations: Read & Recite");
    expect(lines[2]).toBe("## Concept Context");
    expect(text.indexOf("## Concept Context")).toBeLessThan(text.indexOf("Check the Concept Context first"));
  });

  it("never crashes without a record, studies, weeks or a course tree", () => {
    const bare = { data: { name: "X" } } as never;
    expect(studyFile(ref, section, bare, null)?.text).toContain("## Concept Context");
    expect(studyFile(ref, section, course, null, { studies: [undefined as never, rec("")], recall: {} })?.text).toContain("cold");
  });

  it("uses the course's records and card recall", () => {
    const text = studyFile(ref, section, course, rec("C5.1", { gaps: [gap("g1", "transitivity")] }), { studies: [rec("C2", { gaps: [gap("g1", "subset")] })], recall: { "C5.1": 0.8, C5: 0.8, C2: 0.9, C3: 0.9 } })!.text!;
    expect(text).toContain("- This concept: solid, mastery 80% (cards 80%)");
    expect(text).toContain("C2 Sets (mastery 90%, 1 open gap)");
    expect(text).toContain("- Open gaps on it: 1 (listed under Open gaps)");
  });

  it("lifts the ban on explaining: one step, then a check question", () => {
    const text = studyFile(ref, section, course, null)!.text!;
    expect(text).not.toMatch(/Never explain the concept yourself/);
    expect(text).toMatch(/explain one small step clearly/);
    expect(text).toMatch(/hedging or guessing vaguely/);
  });

  it("coaches a problem page about a concept", () => {
    const problem = { data: { kind: "problem", title: "Q1", tags: ["diagnostic", "C3"] } } as never;
    expect(conceptOf(problem)).toBe("C3");
    expect(phaseOf(ref, problem)).toBe("problem");
    expect(studyFile(ref, problem, course, null)!.text).toMatch(/^# Studying C3 Functions: Problem Coaching/);
    expect(conceptOf({ data: { kind: "problem", transferMeta: { conceptId: "C9" } } } as never)).toBe("C9");
    expect(conceptOf({ data: { kind: "problem", followUp: { concept: "C2" } } } as never)).toBe("C2");
    expect(conceptOf({ data: { kind: "problem", tags: ["practice"] } } as never)).toBeNull();
    expect(conceptOf({ data: { tags: ["C3"] } } as never)).toBeNull();
  });
});

describe("the study record's reading", () => {
  it("won't call a hedged or prompted explanation satisfied", () => {
    expect(RECORD_PROMPT).toMatch(/Never set satisfied to true/);
    expect(RECORD_PROMPT).toMatch(/hedging/);
    expect(RECORD_PROMPT).toMatch(/core logical warrant/);
  });
});
