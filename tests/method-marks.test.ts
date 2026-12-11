// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { blankGrade, gradeExamWorking, isBlank, normalizeQuestionGrade, parseGrades, type RubricCriterion } from "@/lib/method-marks";
import { newEntity, putEntities } from "@/lib/store";
import type { SectionEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Method marks (FT-024): a correct setup (M1, M1) then a sign error in step 3 losing A1.

const rubric: RubricCriterion[] = [
  { id: "m1", code: "M1", marks: 1, description: "Chooses u = x² and du = 2x dx" },
  { id: "m2", code: "M1", marks: 1, description: "Rewrites the integral in u with new limits" },
  { id: "a1", code: "A1", marks: 1, description: "Correct value" },
];
const raw = {
  sectionId: "q1",
  criteria: [{ id: "m1", awarded: 1, reason: "Right substitution" }, { id: "m2", awarded: 1, reason: "Limits changed correctly" }, { id: "a1", awarded: 0, reason: "Sign error in step 3 gives −sin 4" }],
  steps: [
    { stepNumber: 1, transcribed: "u = x², du = 2x dx", status: "correct", criterionIds: ["m1"], explanation: "" },
    { stepNumber: 2, transcribed: "∫₀⁴ cos u du", status: "correct", criterionIds: ["m2"], explanation: "" },
    { stepNumber: 3, transcribed: "= −sin u |₀⁴", status: "error", criterionIds: ["a1"], explanation: "∫cos u = +sin u" },
    { stepNumber: 4, transcribed: "= −sin 4", status: "error", criterionIds: ["a1"], explanation: "follows the slip" },
  ],
  firstErrorStep: 4,
  summary: "Method right; a sign slip.",
};

describe("a grade", () => {
  it("keeps the method marks, loses the accuracy mark, and points at the first wrong step", () => {
    const g = normalizeQuestionGrade(raw, rubric)!;
    expect([g.awarded, g.maxMarks, g.firstErrorStep]).toEqual([2, 3, 3]);
    expect(g.criteria.map((c) => [c.code, c.awarded])).toEqual([["M1", 1], ["M1", 1], ["A1", 0]]);
    expect(g.criteria[2].reason).toMatch(/Sign error/);
  });

  it("holds the model to the scheme: no 3 out of 2, no missing criterion", () => {
    const g = normalizeQuestionGrade({ ...raw, criteria: [{ id: "m1", awarded: 3 }, { id: "zz", awarded: 5 }] }, rubric)!;
    expect(g.criteria.map((c) => c.awarded)).toEqual([1, 0, 0]);
    expect(g.awarded).toBe(1);
    expect(g.criteria[1].reason).toBe("Not shown in the working.");
    expect(normalizeQuestionGrade({ nope: 1 }, rubric)).toBeNull();
  });

  it("passes on a legibility warning, and full marks have no first error", () => {
    const g = normalizeQuestionGrade({ ...raw, criteria: rubric.map((c) => ({ id: c.id, awarded: c.marks })), legibilityWarning: "line 2: 'cos' or 'cot'?" }, rubric)!;
    expect(g.legibilityWarning).toMatch(/cos/);
    expect(g.firstErrorStep).toBeNull();
    expect(parseGrades(JSON.stringify([raw]), [{ sectionId: "q1", rubric }])[0].awarded).toBe(2);
  });
});

describe("grading a paper", () => {
  beforeEach(async () => {
    await db.entities.clear();
    await putEntities([
      newEntity("notebook", "nb", "", { title: "Exam", createdAt: 0 }, "nb"),
      newEntity("section", "nb", "", { order: 0, kind: "problem", title: "Q1", blocks: [{ type: "markdown", text: "Find ∫₀² 2x cos(x²) dx" }], template: "plain", createdAt: 0 }, "q1"),
      newEntity("section", "nb", "", { order: 1, kind: "problem", title: "Q2", blocks: [], template: "plain", createdAt: 0 }, "q2"),
    ]);
  });

  it("gives a blank page 0 at once without asking the Mac", async () => {
    expect(await isBlank((await db.entities.get("q2")) as SectionEntity)).toBe(true);
    const submit = vi.fn();
    const seen: string[] = [];
    const r = await gradeExamWorking("nb", [{ sectionId: "q2", rubric }], submit, (done, total) => seen.push(`${done}/${total}`));
    expect(r).toEqual({ jobId: null, blank: [blankGrade("q2", rubric)] });
    // Each page as it's captured, then the hand-off (performance plan 2.6).
    expect(seen).toEqual(["0/1", "1/1"]);
    expect(r.blank[0].criteria.every((c) => c.awarded === 0)).toBe(true);
    expect(submit).not.toHaveBeenCalled();
  });

  it("counts a typed note as an attempt", async () => {
    await putEntities([newEntity("textbox", "nb", "q1", { x: 0, y: 0, w: 300, text: "u = x²", fontSize: 18, color: "#111" })]);
    expect(await isBlank((await db.entities.get("q1")) as SectionEntity)).toBe(false);
  });
});
