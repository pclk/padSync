// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { buildCourseDifficultyBundle, NOT_ENOUGH, parsePractice, practiceSections, savePractice, startPractice } from "@/lib/inferred-practice";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));
vi.mock("react-router", async (actual) => ({ ...(await actual<typeof import("react-router")>()), useNavigate: () => vi.fn() }));

// Practice from difficulties inferred from conversation (FT-019): Course A's chats keep confusing
// converse and contrapositive; Course B's are about something else. Only A's conversations go, no
// difficulty is tagged by hand, the problems become pages whose solution waits for an attempt.

const turn = (n: number, q: string, a = "…") => ({ jobId: `j${n}`, turn: n, question: q, output: a, status: "done", createdAt: `2026-11-0${n}T10:00:00.000Z` });
const threads = {
  list: vi.fn(async () => ({ threads: [{ id: "ta", notebookId: "nbA", title: "Logic" }, { id: "tb", notebookId: "nbB", title: "Cells" }, { id: "tx", notebookId: "", title: "Loose" }], bridgeSeenAt: null })),
  get: vi.fn(async (id: string) => ({
    turns: id === "ta" ? [turn(1, "Isn't 'if P then Q' the same as 'if Q then P'?"), turn(2, "So I can prove the converse instead?"), turn(3, "Why is my induction step proving Q→P wrong?")]
      : id === "tb" ? [turn(1, "What does mitochondria do?")] : [turn(1, "Unrelated")],
  })),
};

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "A", "", { name: "CS1231S", createdAt: 0, course: { code: "CS1231S", concepts: [{ id: "C2.1", label: "Implications" }] } }, "A"),
    newEntity("folder", "B", "", { name: "LSM1301", createdAt: 0, course: { code: "LSM1301" } }, "B"),
    newEntity("notebook", "nbA", "", { title: "Week 2", createdAt: 0, folderId: "A" }, "nbA"),
    newEntity("notebook", "nbB", "", { title: "Week 1", createdAt: 0, folderId: "B" }, "nbB"),
  ]);
});

describe("the conversations sent", () => {
  it("are only this course's, newest first, with no difficulty tagged", async () => {
    const b = await buildCourseDifficultyBundle("A", threads as never);
    const history = b.files.find((f) => f.path === "conversation-history.md")!.text!;
    expect(b.turns).toBe(3);
    expect(history).toContain("Isn't 'if P then Q' the same");
    expect(history).not.toContain("mitochondria");
    expect(history).not.toContain("Unrelated");
    expect(history.indexOf("induction step")).toBeLessThan(history.indexOf("Isn't 'if P"));
    expect(b.files.find((f) => f.path === "concepts.txt")!.text).toContain("C2.1 Implications");
  });

  it("says so instead of inventing weaknesses when there's too little to go on", async () => {
    await expect(startPractice("B", { threads: threads as never, submit: vi.fn() })).rejects.toThrow(NOT_ENOUGH);
    const submit = vi.fn(async () => ({ id: "job1" }));
    expect(await startPractice("A", { threads: threads as never, submit })).toBe("job1");
    expect((submit.mock.calls[0] as unknown[])[0]).toMatchObject({ kind: "ask", notebookId: "A" });
  });
});

const practice = JSON.stringify({
  difficulties: [{ summary: "Treats an implication as equivalent to its converse", evidence: ["Week 2 · Logic · turn 1", "Week 2 · Logic · turn 2"] }, { summary: "no evidence", evidence: [] }],
  problems: [{ title: "Converse or not?", concept: "C2.1", inferredDifficulty: "Treats an implication as equivalent to its converse", prompt: "Show that \\(n^2\\) even implies \\(n\\) even, and say why proving the converse wouldn't do.", solution: "Contrapositive: if n is odd then n² is odd…" }, { title: "No solution", prompt: "x" }],
});

describe("the practice", () => {
  it("keeps difficulties with evidence and problems with solutions", () => {
    const p = parsePractice(practice);
    expect(p.difficulties.map((d) => d.summary)).toEqual(["Treats an implication as equivalent to its converse"]);
    expect(p.problems.map((x) => x.title)).toEqual(["Converse or not?"]);
    expect(parsePractice("not json").problems).toEqual([]);
    expect(practiceSections(p.problems)[0]).toMatchObject({ kind: "problem", revealAfterAttempt: true, solution: expect.stringContaining("Contrapositive") });
  });

  it("becomes a notebook in the course; its solution waits for an attempt", async () => {
    const course = (await db.entities.get("A")) as FolderEntity;
    const { notebookId } = await savePractice(course, practice);
    const [page] = await liveSections(notebookId!);
    expect(page.data.blocks[0]).toMatchObject({ type: "markdown", text: expect.stringContaining("Practises: Treats an implication") });
    expect((await db.entities.get(notebookId!))!.data).toMatchObject({ folderId: "A" });

    const { SolutionReveal } = await import("@/components/SectionView");
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = (attempted: boolean) => act(async () => root.render(createElement(SolutionReveal, { solution: page.data.solution, gated: true, attempted, zoom: 1 })));
    const button = (t: RegExp) => [...host.querySelectorAll("button")].find((b) => t.test(b.textContent ?? ""))!;
    await render(false);
    await act(async () => button(/Reveal solution/).click());
    expect(host.querySelector('[aria-label="Solution"]')).toBeNull();
    expect(host.querySelector("[data-reveal-gate]")!.textContent).toMatch(/Try it first/);
    await act(async () => button(/^OK$/).click());
    await render(true); // ink on the page now
    await act(async () => button(/Reveal solution/).click());
    expect(host.querySelector('[aria-label="Solution"]')!.textContent).toContain("Contrapositive");
    await act(async () => root.unmount());
  });

  it("makes no notebook when nothing recurred", async () => {
    const course = (await db.entities.get("A")) as FolderEntity;
    expect((await savePractice(course, JSON.stringify({ difficulties: [], problems: [] }))).notebookId).toBeNull();
  });
});
