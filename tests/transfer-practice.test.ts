// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { sectionSource } from "@/lib/export";
import { courseStudy } from "@/lib/study";
import { applyTransferAssessment, collectFamiliarContexts, parseAssessment, parseTransferProblem, requestTransferProblem, saveTransferProblem } from "@/lib/transfer-practice";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SectionEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Unfamiliar applications (FT-026): after 2×2 eigenvalue drills, a population-stability problem.

const problem = JSON.stringify({
  title: "Will the beetles die out?", novelDomain: "discrete-time population stability",
  prompt: "A beetle population's (larvae, adults) next year is \\(L x\\) with \\(L = \\begin{pmatrix}0&2\\\\0.3&0.5\\end{pmatrix}\\). Does it grow or die out?",
  solution: "Eigenvalues of L: λ = 1.075…, −0.575…; the dominant |λ| > 1, so it grows.",
  transferCriteria: ["Models the population with the transition matrix", "Uses the dominant eigenvalue's size to decide growth"],
});

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "C", "", { name: "MA1508", createdAt: 0, course: { code: "MA1508" } }, "C"),
    newEntity("notebook", "drills", "", { title: "Eigenvalue drills", createdAt: 0, folderId: "C" }, "drills"),
    newEntity("section", "drills", "", { order: 0, title: "2×2 characteristic polynomials", kind: "problem", tags: ["C4.2"], blocks: [{ type: "markdown", text: "Find the eigenvalues of A." }], template: "plain", createdAt: 0 }, "d1"),
    newEntity("section", "drills", "", { order: 1, title: "2×2 characteristic polynomials", kind: "problem", tags: ["C4.2"], blocks: [{ type: "markdown", text: "Find the eigenvalues of A." }], template: "plain", createdAt: 0 }, "d2"),
    newEntity("notebook", "else", "", { title: "Other course", createdAt: 0, folderId: "D" }, "else"),
    newEntity("section", "else", "", { order: 0, title: "Not this", tags: ["C4.2"], blocks: [], template: "plain", createdAt: 0 }, "x1"),
  ]);
});

describe("a transfer problem", () => {
  it("knows the settings already practised, once each, in this course only", async () => {
    expect(await collectFamiliarContexts("C", "C4.2")).toEqual(["2×2 characteristic polynomials: Find the eigenvalues of A."]);
    const submit = vi.fn(async (_: unknown) => ({ id: "j" }));
    await requestTransferProblem("C", "C4.2", submit);
    const sent = submit.mock.calls[0][0] as { files: { path: string; text: string }[] };
    expect(sent.files.find((f) => f.path === "familiar_contexts.json")!.text).toContain("characteristic polynomials");
  });

  it("becomes a page with the solution and checkpoints hidden from the student's text", async () => {
    expect(parseTransferProblem(JSON.stringify({ ...JSON.parse(problem), transferCriteria: ["one"] }))).toBeNull();
    const id = await saveTransferProblem((await db.entities.get("C")) as FolderEntity, "C4.2", problem);
    const [page] = await liveSections(id);
    expect(page.data.solution).toContain("dominant");
    expect(page.data.transferMeta).toMatchObject({ conceptId: "C4.2", novelDomain: "discrete-time population stability" });
    const shown = await sectionSource(page, false);
    expect(shown).toContain("beetle population");
    expect(shown).not.toContain("dominant |λ|");
    expect(shown).not.toContain("dominant eigenvalue's size");
  });
});

describe("assessing an attempt", () => {
  it("full transfer records nothing; none records a transfer gap once", async () => {
    const id = await saveTransferProblem((await db.entities.get("C")) as FolderEntity, "C4.2", problem);
    const [page] = await liveSections(id);
    const full = parseAssessment(JSON.stringify({ transferred: "full", criteriaResults: [{ criterion: "Uses the dominant eigenvalue", met: true }], feedback: "Set up L and checked |λmax| > 1; one arithmetic slip.", newGaps: [] }))!;
    await applyTransferAssessment("C", page, full, 1);
    expect((await courseStudy("C")).flatMap((r) => r.data.gaps)).toEqual([]);
    const none = parseAssessment(JSON.stringify({ transferred: "none", criteriaResults: [{ criterion: "Uses the dominant eigenvalue", met: false }], feedback: "Iterated by hand; never brought in eigenvalues.", newGaps: ["Doesn't see long-run behaviour as an eigenvalue question"] }))!;
    await applyTransferAssessment("C", page, none, 2);
    await applyTransferAssessment("C", page, none, 3);
    expect((await courseStudy("C"))[0].data.gaps.map((g) => g.text)).toEqual(["Doesn't see long-run behaviour as an eigenvalue question"]);
    expect(parseAssessment("{\"transferred\":\"maybe\"}")).toBeNull();
  });
});

describe("cue broadening", () => {
  const base = { concept: "C4.2", label: "Eigenvalues", mastery: 0.4, openGaps: [], followUps: [], related: [{ id: "C3.1", label: "Determinants" }], prerequisites: [{ id: "C4", label: "Linear maps" }], attempts: [] };

  it("withholds the concept's name only once it is solid", async () => {
    const { transferQuestion } = await import("@/lib/transfer-practice");
    expect(transferQuestion(base)).not.toMatch(/don't name it/);
    const q = transferQuestion({ ...base, mastery: 0.7 });
    expect(q).toMatch(/don't name it \("C4\.2" or "Eigenvalues"\)/);
    expect(q).toContain("practice_context.json");
  });

  it("weaves in related concepts after clean successes, and varies the surface after a miss", async () => {
    const { transferRules } = await import("@/lib/transfer-practice");
    const won = transferRules({ ...base, mastery: 0.8, attempts: [{ title: "Population", outcome: "full" }, { title: "Springs", outcome: "full" }] }).join("\n");
    expect(won).toContain("C3.1 Determinants");
    expect(won).toContain("C4 Linear maps");
    const missed = transferRules({ ...base, openGaps: ["thinks eigenvalues need symmetry"], attempts: [{ title: "Springs", outcome: "partial" }] }).join("\n");
    expect(missed).toMatch(/isomorphic variant on a fresh surface/);
    expect(missed).toContain("thinks eigenvalues need symmetry");
    expect(missed).not.toContain("C3.1 Determinants");
    expect(transferRules({ ...base, examMode: true }).join("\n")).toMatch(/past-paper/);
  });

  it("sends the student's standing, with related and prerequisite labels and past outcomes", async () => {
    const f = (await db.entities.get("C")) as FolderEntity;
    await putEntities([{ ...f, data: { ...f.data, course: { code: "C", concepts: [{ id: "C4", label: "Linear maps", week: 4 }, { id: "C3.1", label: "Determinants", week: 3 }, { id: "C4.2", label: "Eigenvalues", parent: "C4", related: ["C3.1"] }] } } }]);
    const id = await saveTransferProblem((await db.entities.get("C")) as FolderEntity, "C4.2", problem);
    const sec = (await db.entities.where("[notebookId+kind]").equals([id, "section"]).first()) as SectionEntity;
    await applyTransferAssessment("C", sec, parseAssessment(JSON.stringify({ transferred: "partial", criteriaResults: [], feedback: "", newGaps: [] }))!, 5);
    const submit = vi.fn(async (body: unknown) => (void body, { id: "j" }));
    await requestTransferProblem("C", "C4.2", submit, { recall: 0.9 });
    const sent = submit.mock.calls[0][0] as { question: string; files: { path: string; text: string }[] };
    const ctx = JSON.parse(sent.files.find((x) => x.path === "practice_context.json")!.text);
    expect(ctx.related).toEqual([{ id: "C3.1", label: "Determinants" }]);
    expect(ctx.prerequisites.map((p: { id: string }) => p.id)).toEqual(["C4", "C3.1"]);
    expect(ctx.attempts).toEqual([{ title: sec.data.title, outcome: "partial" }]);
    expect(ctx.mastery).toBe(0.9);
    expect(sent.question).toMatch(/isomorphic variant/);
  });
});

describe("corpus-first practice", () => {
  it("opens the course's own untried problem before asking for a new one", async () => {
    const { findPracticeProblem } = await import("@/lib/transfer-practice");
    const { createNotebook } = await import("@/lib/store");
    expect(await findPracticeProblem("C", "C9.9")).toBeNull();
    const prob = (title: string, extra: Record<string, unknown> = {}) => ({ kind: "problem" as const, title, template: "dots" as const, minHeight: 800, blocks: [{ type: "markdown" as const, text: title }], tags: ["C9.9"], ...extra });
    const sheet = await createNotebook("Tutorial 9", [prob("T9 Q1"), prob("T9 Q2", { marks: 6 })], undefined, undefined, undefined, "C");
    const made = await createNotebook("Generated", [prob("New setting", { transferMeta: { conceptId: "C9.9", familiarContexts: [], novelDomain: "x", transferCriteria: [] } })], undefined, undefined, undefined, "C");
    const [q1, q2] = await liveSections(sheet);
    expect((await findPracticeProblem("C", "C9.9"))?.sectionId).toBe(q1.id);
    expect((await findPracticeProblem("C", "C9.9", { examMode: true }))?.sectionId).toBe(q2.id);
    // Written on: tried already.
    await putEntities([newEntity("stroke", sheet, q1.id, { pts: [0, 0, 1], color: "#000", width: 2, tool: "pen" } as never), newEntity("stroke", sheet, q2.id, { pts: [0, 0, 1], color: "#000", width: 2, tool: "pen" } as never)]);
    const left = await findPracticeProblem("C", "C9.9");
    expect(left?.notebookId).toBe(made);
  });
});
