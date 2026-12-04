import { describe, expect, it } from "vitest";
import { pairQuestionSolutions, scratchpadSections, splitProblemSheet, WORKING_SPACE } from "@/lib/problem-sheet";

// FT-035: a tutorial sheet split into its questions, each paired with its worked solution.

const SHEET = [
  { text: "CS1231S Tutorial 5\nAnswer all questions.\nQ1. Show that congruence modulo 3 is an equivalence relation on Z.\nQ2. Let A = {1, 2, 3}.\n(a) List every partition of A.\n(b) How many equivalence relations on A are there?" },
  { text: "Question 3: Prove that the equivalence classes of R partition A.\n4. Is the relation x ≤ y an equivalence relation on the reals? Explain." },
];
// Out of order, labelled differently, and no answer for 4.
const SOLUTIONS = [
  { text: "Tutorial 5 solutions\nQuestion 3. Each element is in its own class, and two classes are equal or disjoint.\nQ1 Reflexive since 3 | 0; symmetric since 3 | (a - b) implies 3 | (b - a); transitive by adding." },
  { text: "2. (a) {{1},{2},{3}}, {{1,2},{3}}, {{1,3},{2}}, {{2,3},{1}}, {{1,2,3}}.\n(b) Five, one for each partition." },
];

describe("problem sheets", () => {
  it("splits the sheet into its questions, keeping sub-parts with their question", () => {
    const qs = splitProblemSheet(SHEET);
    expect(qs.map((q) => [q.label, q.pages])).toEqual([["1", [1]], ["2", [1]], ["3", [2]], ["4", [2]]]);
    expect(qs[1].prompt).toBe("Let A = {1, 2, 3}.\n(a) List every partition of A.\n(b) How many equivalence relations on A are there?");
  });

  it("or splits sub-parts out, each with the question's stem", () => {
    const qs = splitProblemSheet(SHEET, { splitParts: true });
    expect(qs.map((q) => q.label)).toEqual(["1", "2a", "2b", "3", "4"]);
    expect(qs[2].prompt).toBe("Let A = {1, 2, 3}.\n\nHow many equivalence relations on A are there?");
  });

  it("pairs each question with its solution by label, out of order, and leaves one without", () => {
    const drafts = pairQuestionSolutions(splitProblemSheet(SHEET), SOLUTIONS);
    expect(drafts.map((d) => [d.label, d.matchedBy])).toEqual([["1", "label"], ["2", "label"], ["3", "label"], ["4", "none"]]);
    expect(drafts[0].solution).toMatch(/^Reflexive since 3 \| 0/);
    expect(drafts[2].solution).toMatch(/^Each element is in its own class/);
    expect(drafts[1].solution).toMatch(/\(b\) Five, one for each partition\.$/);
    expect(drafts[3].solution).toBeUndefined();
  });

  it("pairs split-out parts with their own answers", () => {
    const drafts = pairQuestionSolutions(splitProblemSheet(SHEET, { splitParts: true }), SOLUTIONS);
    expect(drafts.find((d) => d.label === "2b")?.solution).toMatch(/^Five/);
    expect(drafts.find((d) => d.label === "2a")?.solution).toMatch(/^\{\{1\},\{2\},\{3\}\}/);
  });

  it("falls back to shared wording when the solutions carry no labels", () => {
    const qs = splitProblemSheet([{ text: "Q1. Prove that the sum of two even integers is even and give a short reason." }]);
    const drafts = pairQuestionSolutions(qs, [{ text: "Answers\n1) The sum of two even integers is even and here is a short reason: 2a + 2b = 2(a + b)." }]);
    expect(drafts[0].matchedBy).toBe("label");
    const unlabeled = pairQuestionSolutions(qs, [{ text: "Solutions\n\n(i) The sum of two even integers is even and give a short reason: 2a + 2b = 2(a + b)." }]);
    expect(unlabeled[0].matchedBy).toBe("none"); // nothing split out to pair with
  });

  it("makes writable sections: the question, room to work, the solution kept apart (empty when none)", () => {
    const sections = scratchpadSections(pairQuestionSolutions(splitProblemSheet(SHEET), SOLUTIONS), { attachmentId: "sheet", name: "Tutorial 5.pdf" });
    expect(sections.map((s) => [s.title, s.kind])).toEqual([["Q1", "problem"], ["Q2", "problem"], ["Q3", "problem"], ["Q4", "problem"]]);
    expect(sections[0].blocks).toEqual([{ type: "markdown", text: expect.stringMatching(/^Show that congruence/) }, { type: "space", size: WORKING_SPACE }]);
    // The solution isn't in what the page shows: only behind Reveal.
    expect(JSON.stringify(sections[0].blocks)).not.toMatch(/Reflexive/);
    expect(sections[0].solution).toMatch(/^Reflexive/);
    expect(sections[3].solution).toBe("");
    expect(sections[2].sources).toEqual([{ attachmentId: "sheet", name: "Tutorial 5.pdf", pages: [2] }]);
  });
});
