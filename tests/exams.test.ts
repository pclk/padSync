// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { canRevealFeedback, createExamNotebook, expireIfDue, gatherCourseExamContext, isActiveTimedExam, matchesFormat, parseExam, remainingExamMs, startTimedExam, submitExam } from "@/lib/exams";
import { blankGrade } from "@/lib/method-marks";
import { saveStudy } from "@/lib/study";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { CourseExamFormat, FolderEntity, NotebookEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Course exams (FT-020) and timed papers (FT-023): two courses, three weeks of A with weak areas;
// nothing of B in A's exam; a 6-question timed paper with a formula sheet; feedback only after submitting.

const FORMAT: CourseExamFormat = { durationMinutes: 90, questionCount: 6, totalMarks: 30, permittedMaterials: [{ label: "Formula sheet", kind: "formula-sheet", contentMd: "\\(\\int \\cos u\\,du = \\sin u\\)" }] };
const q = (n: number, concept: string, week: number) => ({ title: `Question ${n}`, prompt: `Prompt ${n}`, marks: 5, conceptIds: [concept], week, solution: `Solution ${n}`, rubric: [{ id: "m1", code: "M1", marks: 2, description: "method" }, { id: "a1", code: "A1", marks: 3, description: "answer" }] });
const paper = { title: "MA1521 mock", questions: [q(1, "C1.1", 1), q(2, "C1.1", 1), q(3, "C2.1", 2), q(4, "C2.1", 2), q(5, "C3.1", 3), q(6, "C3.1", 3)] };
const threads = {
  list: async () => ({ threads: [{ id: "ta", notebookId: "refA", title: "A" }, { id: "tb", notebookId: "refB", title: "B" }] }),
  get: async (id: string) => ({ turns: [{ status: "done", question: id === "ta" ? "why do limits change in substitution?" : "what is osmosis?", output: "…", createdAt: "2026-11-01" }] }),
};

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "A", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521", concepts: [{ id: "C1.1", label: "Limits", week: 1 }, { id: "C2.1", label: "Derivatives", week: 2 }, { id: "C3.1", label: "Substitution", week: 3 }], examFormat: FORMAT } }, "A"),
    newEntity("folder", "B", "", { name: "LSM1301", createdAt: 0, course: { code: "LSM1301", concepts: [{ id: "C9.9", label: "Osmosis", week: 1 }] } }, "B"),
    newEntity("notebook", "refA", "", { title: "Week 3 Reference", createdAt: 0, folderId: "A", doc: "ma1521/w03/reference" }, "refA"),
    newEntity("section", "refA", "", { order: 0, title: "Substitution", blocks: [], template: "plain", createdAt: 0, html: { body: "<p>u-substitution</p>", css: "", concept: "C3.1" } }, "refA-s"),
    newEntity("notebook", "refB", "", { title: "Osmosis notes", createdAt: 0, folderId: "B" }, "refB"),
    newEntity("card", "refB", "", { type: "basic", front: "Osmosis card", back: "", createdAt: 0 }, "cb"),
    newEntity("card", "refA", "", { type: "basic", front: "Change the limits!", back: "", concept: "C3.1", createdAt: 0 }, "ca"),
    newEntity("cardstate", "refA", "ca", { due: 0, lastAt: 0, firstAt: 0, reps: 5, lapses: 3, fsrs: {} }, "ca:0"),
  ]);
  await saveStudy("A", "C3.1", (d) => ({ ...d, gaps: [{ id: "g1", text: "Forgets to change the limits", at: 1, misconception: true }] }));
  await saveStudy("B", "C9.9", (d) => ({ ...d, gaps: [{ id: "g9", text: "Mixes up hypo/hypertonic", at: 1 }] }));
});

describe("the course's history for an exam", () => {
  it("covers A's weeks and weak areas, and nothing of B", async () => {
    const ctx = await gatherCourseExamContext("A", threads as never);
    const all = ctx.files.map((f) => f.text).join("\n");
    expect(ctx.weeks).toEqual([1, 2, 3]);
    expect(ctx.weak.join("\n")).toMatch(/Forgets to change the limits/);
    expect(ctx.weak.join("\n")).toMatch(/forgotten 3 times — Change the limits!/);
    expect(all).toContain("why do limits change");
    for (const b of ["osmosis", "Osmosis", "hypertonic", "LSM1301", "C9.9"]) expect(all).not.toContain(b);
  });

  it("stays within the budget, the most important first", async () => {
    const ctx = await gatherCourseExamContext("A", threads as never, 300);
    expect(ctx.files.reduce((n, f) => n + f.text!.length, 0)).toBeLessThanOrEqual(300);
    expect(ctx.files[0].path).toBe("course-profile.json");
  });
});

describe("a timed paper", () => {
  it("matches the course's format, or is refused", () => {
    const p = parseExam(JSON.stringify(paper))!;
    expect(matchesFormat(p, FORMAT)).toBeNull();
    expect(matchesFormat({ ...p, questions: p.questions.slice(1) }, FORMAT)).toMatch(/5 questions/);
    expect(parseExam(JSON.stringify({ ...paper, questions: [{ ...q(1, "C1.1", 1), marks: 4 }] }))).toBeNull(); // scheme ≠ marks
  });

  it("runs on a clock kept in the notebook, withholds feedback, expires into a submission, then reports what to revisit", async () => {
    const course = (await db.entities.get("A")) as FolderEntity;
    const id = await createExamNotebook(course, parseExam(JSON.stringify(paper))!, "timed-mock", 0);
    const nb = async () => ((await db.entities.get(id)) as NotebookEntity).data.exam!;
    expect((await liveSections(id)).map((s) => s.data.marks)).toEqual([5, 5, 5, 5, 5, 5]);
    expect((await nb()).permittedMaterials).toEqual(FORMAT.permittedMaterials);
    expect(canRevealFeedback(await nb())).toBe(false);
    const T = 1_780_000_000_000;
    await startTimedExam(id, T);
    // "Reload": read back from storage; the same clock.
    db.close(); await db.open();
    const e = await nb();
    expect(isActiveTimedExam(e)).toBe(true);
    expect(remainingExamMs(e, T + 30 * 60_000)).toBe(60 * 60_000);
    expect(await expireIfDue(id, T + 89 * 60_000)).toBe(false);
    expect(canRevealFeedback(await nb())).toBe(false);
    // Time's up: submitted, blank questions at 0, feedback unlocked.
    expect(await expireIfDue(id, T + 90 * 60_000)).toBe(true);
    const done = await nb();
    expect(done.submittedAt).toBe(T + 90 * 60_000);
    expect(isActiveTimedExam(done)).toBe(false);
    expect(canRevealFeedback(done)).toBe(true);

    // Graded: full marks on weeks 1–2, nothing on substitution.
    const sections = await liveSections(id);
    const grades = sections.map((s, i) => (i < 4 ? { ...blankGrade(s.id, []), awarded: 5, maxMarks: 5 } : blankGrade(s.id, [])));
    const exam = await submitExam(id, grades, T + 100 * 60_000);
    expect(exam.submittedAt).toBe(T + 90 * 60_000); // submitted once
    expect(exam.summary).toMatchObject({ totalAwarded: 20, totalMarks: 30 });
    expect(exam.summary!.revisit).toEqual([{ conceptId: "C3.1", label: "Substitution", week: 3, reason: "0% of its marks", notebookId: "refA", sectionId: "refA-s" }]);
  });

  it("a practice exam shows feedback any time", async () => {
    const id = await createExamNotebook((await db.entities.get("A")) as FolderEntity, parseExam(JSON.stringify({ ...paper, questions: paper.questions.slice(0, 2) }))!, "practice");
    expect(canRevealFeedback(((await db.entities.get(id)) as NotebookEntity).data.exam)).toBe(true);
  });
});
