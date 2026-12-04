// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { buildDiagnosticContext, completeDiagnostic, evaluateDiagnosticAnswers, parseDiagnostic, requestDiagnostic } from "@/lib/diagnostics";
import { courseStudy, saveStudy } from "@/lib/study";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Short prerequisite diagnostics (FT-025): integration errors that could be algebra (signs,
// simplifying) or substitution set-up. Two or three questions decide; inconclusive says so.

const plan = JSON.stringify({
  hypotheses: [{ id: "algebra", label: "Algebraic manipulation", description: "sign and simplification slips" }, { id: "subst", label: "Setting up u-substitution", description: "du and limits" }],
  questions: [
    { id: "q1", prompt: "Simplify \\(-(x-3)^2\\).", options: [{ id: "a", text: "\\(-x^2+6x-9\\)", indicates: "none" }, { id: "b", text: "\\(-x^2-6x-9\\)", indicates: "algebra" }, { id: "c", text: "\\(x^2-6x+9\\)", indicates: "algebra" }] },
    { id: "q2", prompt: "For \\(\\int 2x\\cos(x^2)dx\\) with \\(u = x^2\\), du is…", options: [{ id: "a", text: "\\(2x\\,dx\\)", indicates: "none" }, { id: "b", text: "\\(dx\\)", indicates: "subst" }] },
    { id: "q3", prompt: "With \\(u = x^2\\), \\(\\int_0^2\\) becomes…", options: [{ id: "a", text: "\\(\\int_0^4\\)", indicates: "none" }, { id: "b", text: "\\(\\int_0^2\\)", indicates: "subst" }, { id: "c", text: "made up", indicates: "ghost" }] },
  ],
  exercises: { algebra: { title: "Signs and squares", prompt: "Expand and simplify…", solution: "…" }, subst: { title: "Set up the substitution", prompt: "Choose u and rewrite…", solution: "…" } },
});

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "C", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521" } }, "C"),
    newEntity("notebook", "nb", "", { title: "Week 8", createdAt: 0, folderId: "C" }, "nb"),
  ]);
  await saveStudy("C", "C8.2", (d) => ({ ...d, gaps: [{ id: "g1", text: "Gets the wrong sign integrating by substitution", at: 1, misconception: true }], conversations: [{ threadId: "t1", notebookId: "nb", sectionId: "s", phase: "recite", turns: 2, at: 1 }] }));
});

describe("the plan", () => {
  it("has competing hypotheses and 2–4 questions; an unknown hypothesis counts for none", () => {
    const p = parseDiagnostic(plan)!;
    expect(p.hypotheses.map((h) => h.id)).toEqual(["algebra", "subst"]);
    expect(p.questions).toHaveLength(3);
    expect(p.questions[2].options[2].indicates).toBe("none");
    expect(parseDiagnostic("{")).toBeNull();
    expect(parseDiagnostic(JSON.stringify({ hypotheses: [{ id: "a", label: "A" }, { id: "b", label: "B" }], questions: [], exercises: {} }))).toBeNull();
  });

  it("is asked for with this course's gaps and conversations only", async () => {
    const threads = { list: async () => ({ threads: [{ id: "t1", notebookId: "nb", title: "x" }, { id: "t2", notebookId: "other", title: "y" }] }), get: async (id: string) => ({ turns: [{ status: "done", question: id === "t1" ? "why is my sign wrong?" : "other course", output: "…" }] }) };
    const files = await buildDiagnosticContext("C", "C8.2", threads as never);
    expect(files.find((f) => f.path === "gaps.md")!.text).toContain("wrong sign");
    expect(files.find((f) => f.path === "conversations.md")!.text).toContain("why is my sign wrong?");
    expect(files.find((f) => f.path === "conversations.md")!.text).not.toContain("other course");
    const submit = vi.fn(async () => ({ id: "job" }));
    expect(await requestDiagnostic("C", "C8.2", { submit, threads: threads as never })).toBe("job");
    // Asking changes nothing on the record.
    expect((await courseStudy("C"))[0].data.diagnostics).toBeUndefined();
  });
});

describe("the answers", () => {
  const p = () => parseDiagnostic(plan)!;
  it("point to algebra, or to substitution, or to neither", () => {
    expect(evaluateDiagnosticAnswers(p(), { q1: "b", q2: "a", q3: "a" })).toMatchObject({ diagnosedHypothesisId: "algebra", confidence: "mixed" });
    expect(evaluateDiagnosticAnswers(p(), { q1: "a", q2: "b", q3: "b" })).toMatchObject({ diagnosedHypothesisId: "subst", confidence: "high" });
    expect(evaluateDiagnosticAnswers(p(), { q1: "b", q2: "b", q3: "a" })).toMatchObject({ diagnosedHypothesisId: null, confidence: "inconclusive" });
    expect(evaluateDiagnosticAnswers(p(), { q1: "a", q2: "a", q3: "a" }).confidence).toBe("inconclusive");
  });

  it("saves the gap found and makes its exercise; again, no duplicate gap", async () => {
    const course = (await db.entities.get("C")) as FolderEntity;
    const { summary } = await completeDiagnostic(course, "C8.2", p(), { q1: "a", q2: "b", q3: "b" }, { now: 1000 });
    expect(summary.diagnosedHypothesisId).toBe("subst");
    const [page] = await liveSections(summary.nextExercise!.notebookId);
    expect(page.data.title).toBe("Set up the substitution");
    expect(page.data.revealAfterAttempt).toBe(true);
    await completeDiagnostic(course, "C8.2", p(), { q1: "a", q2: "b", q3: "b" }, { now: 2000 });
    const d = (await courseStudy("C"))[0].data;
    expect(d.gaps.filter((g) => g.text === "Prerequisite gap: Setting up u-substitution")).toHaveLength(1);
    expect(d.diagnostics!.map((x) => x.diagnosedHypothesisId)).toEqual(["subst", "subst"]);
  });

  it("when inconclusive, records it so and drills the gap the student chooses", async () => {
    const course = (await db.entities.get("C")) as FolderEntity;
    const { summary } = await completeDiagnostic(course, "C8.2", p(), { q1: "b", q2: "b" }, { choose: "algebra", now: 3000 });
    expect(summary.confidence).toBe("inconclusive");
    expect((await liveSections(summary.nextExercise!.notebookId))[0].data.title).toBe("Signs and squares");
  });
});
