// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { sectionSource } from "@/lib/export";
import { courseStudy } from "@/lib/study";
import { applyTransferAssessment, collectFamiliarContexts, parseAssessment, parseTransferProblem, requestTransferProblem, saveTransferProblem } from "@/lib/transfer-practice";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity } from "@/lib/types";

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
