import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { DAY, reconcileFollowUps } from "@/lib/follow-up-schedule";
import { applyAttempt, dueFollowUps, FOLLOW_UP_QUESTION, materializeFollowUp, recordFollowUpAttempt, saveFollowUpProblem } from "@/lib/follow-ups";
import { closeItem, courseStudy, emptyStudy, saveStudy } from "@/lib/study";
import { liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, StudyData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Delayed checks on corrected misconceptions (FT-027): corrected on day 0, checked on day 3 with
// a fresh problem linked to the misconception; an independent pass, an assisted one, a failure.

const D0 = 1_780_000_000_000;
const study = (): StudyData => ({ ...emptyStudy("C3.1"), gaps: [{ id: "g1", text: "Thinks the converse of an implication is equivalent", at: D0 - DAY, misconception: true }, { id: "g2", text: "Unsure what a predicate is", at: D0 - DAY }] });

describe("scheduling", () => {
  it("schedules a check three days after a misconception is corrected, once, and dismisses it if reopened", () => {
    const before = study();
    const closed = { ...before, gaps: before.gaps.map((g) => ({ ...g, closedAt: D0 })) };
    const after = reconcileFollowUps(before, closed, D0);
    expect(after.followUps).toEqual([expect.objectContaining({ gapId: "g1", correctedAt: D0, dueAt: D0 + 3 * DAY, status: "scheduled" })]);
    // The same correction saved again (another device): still one.
    expect(reconcileFollowUps(before, after, D0).followUps).toHaveLength(1);
    const reopened = reconcileFollowUps(after, { ...after, gaps: after.gaps.map((g) => ({ ...g, closedAt: undefined })) }, D0 + DAY);
    expect(reopened.followUps![0].status).toBe("dismissed");
  });

  it("is due only once its day comes", () => {
    const d = reconcileFollowUps(study(), { ...study(), gaps: study().gaps.map((g) => ({ ...g, closedAt: D0 })) }, D0);
    expect(dueFollowUps([{ data: d }], D0 + 2 * DAY)).toEqual([]);
    expect(dueFollowUps([{ data: d }], D0 + 4 * DAY).map((x) => x.check.gapId)).toEqual(["g1"]);
  });

  it("takes an attempt: passed, assisted, failed", () => {
    const c = reconcileFollowUps(study(), { ...study(), gaps: study().gaps.map((g) => ({ ...g, closedAt: D0 })) }, D0).followUps![0];
    const pass = applyAttempt(c, { at: D0 + 4 * DAY, solved: true, hintsUsed: 0, revealedBeforeSubmit: false });
    expect([pass.check.status, pass.check.attempts[0].independent, pass.next?.intervalDays, pass.reopen]).toEqual(["passed", true, 14, false]);
    const helped = applyAttempt(c, { at: D0 + 4 * DAY, solved: true, hintsUsed: 1, revealedBeforeSubmit: false });
    expect([helped.check.status, helped.check.attempts[0].independent, helped.next?.dueAt]).toEqual(["assisted", false, D0 + 7 * DAY]);
    const peeked = applyAttempt(c, { at: D0, solved: true, hintsUsed: 0, revealedBeforeSubmit: true });
    expect(peeked.check.status).toBe("assisted");
    const failed = applyAttempt(c, { at: D0, solved: false, hintsUsed: 0, revealedBeforeSubmit: false });
    expect([failed.check.status, failed.reopen, failed.next]).toEqual(["failed", true, null]);
  });
});

describe("on the study record", () => {
  beforeEach(async () => {
    await db.entities.clear();
    await putEntities([newEntity("folder", "C", "", { name: "CS1231S", createdAt: 0, course: { code: "CS1231S" } }, "C")]);
    await saveStudy("C", "C3.1", () => study());
  });

  it("corrected → due → a fresh problem linked to the misconception → attempts recorded", async () => {
    await closeItem("C", "C3.1", "gaps", "g1", true);
    let d = (await courseStudy("C"))[0].data;
    const check = d.followUps![0];
    expect(check.gapId).toBe("g1");
    // Advance the clock past the due day.
    expect(dueFollowUps(await courseStudy("C"), check.dueAt + DAY)).toHaveLength(1);
    const submit = vi.fn(async (_: unknown) => ({ id: "job1" }));
    await materializeFollowUp("C", "C3.1", check.id, submit);
    expect((submit.mock.calls[0][0] as { question: string }).question).toContain("converse of an implication");
    // With no files the bridge makes no out/, and the problem could never come back.
    expect((submit.mock.calls[0][0] as { files: unknown[] }).files).toHaveLength(1);
    const course = (await db.entities.get("C")) as FolderEntity;
    const { notebookId, sectionId } = await saveFollowUpProblem(course, "C3.1", check.id, JSON.stringify({ title: "Odd squares", prompt: "Prove: if n² is odd then n is odd.", solution: "Contrapositive…" }));
    const [page] = await liveSections(notebookId);
    expect(page.id).toBe(sectionId);
    expect(page.data.followUp).toEqual({ courseId: "C", concept: "C3.1", checkId: check.id });
    expect(page.data.blocks[0]).toMatchObject({ text: "Prove: if n² is odd then n is odd." });
    // A second check's problem avoids the first's wording.
    expect(FOLLOW_UP_QUESTION("x", ["Prove: if n² is odd then n is odd."])).toContain("if n² is odd");

    // A hint was used: assisted, and another check in three days.
    const r = await recordFollowUpAttempt("C", "C3.1", check.id, { at: check.dueAt + DAY, solved: true, hintsUsed: 1, revealedBeforeSubmit: false });
    expect(r!.check.status).toBe("assisted");
    d = (await courseStudy("C"))[0].data;
    const next = d.followUps!.find((c) => c.status === "scheduled")!;
    expect(next.dueAt).toBe(check.dueAt + 4 * DAY);
    // That one failed: the misconception is open again, its pending checks dismissed.
    await recordFollowUpAttempt("C", "C3.1", next.id, { at: next.dueAt, solved: false, hintsUsed: 0, revealedBeforeSubmit: false });
    d = (await courseStudy("C"))[0].data;
    expect(d.gaps.find((g) => g.id === "g1")!.closedAt).toBeUndefined();
    expect(d.followUps!.filter((c) => c.status === "scheduled" || c.status === "ready")).toEqual([]);
    // Corrected again: a new check.
    await closeItem("C", "C3.1", "gaps", "g1", true);
    expect((await courseStudy("C"))[0].data.followUps!.filter((c) => c.status === "scheduled")).toHaveLength(1);
  });
});
