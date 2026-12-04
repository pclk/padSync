// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { activeActivity, buildDailySession, markActivity } from "@/lib/daily-session";
import { DAY } from "@/lib/follow-up-schedule";
import { closeItem, saveStudy } from "@/lib/study";
import { newEntity, putEntities } from "@/lib/store";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Today's study session (FT-040): checks due first, then due cards, then the concept with the most
// open gaps, then exam preparation two weeks out; done and skipped kept for the day.

const NOW = Date.UTC(2026, 11, 10, 9);

beforeEach(async () => {
  await db.entities.clear();
  await db.meta.clear();
  await putEntities([
    newEntity("folder", "C", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521", assessments: [{ key: "mt", title: "Midterm", kind: "exam", start: new Date(NOW + 5 * DAY).toISOString() }] } }, "C"),
    newEntity("notebook", "ref", "", { title: "Week 3 Reference", createdAt: 0, folderId: "C" }, "ref"),
    newEntity("section", "ref", "", { order: 0, title: "Substitution", blocks: [], template: "plain", createdAt: 0, html: { body: "<p>u-sub</p>", css: "", concept: "C3.1" } }, "ref-s"),
    newEntity("card", "ref", "", { type: "basic", front: "Q", back: "A", createdAt: 0, status: "approved" }, "c1"),
  ]);
  await saveStudy("C", "C3.1", (d) => ({ ...d, gaps: [{ id: "g1", text: "limits", at: 1, misconception: true }, { id: "g2", text: "du", at: 1 }] }));
});

describe("the plan", () => {
  it("orders checks due, cards, gaps, then exam preparation, each with why", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW - 4 * DAY);
    await closeItem("C", "C3.1", "gaps", "g1", true); // corrected 4 days ago: its check is due
    vi.useRealTimers();
    const plan = await buildDailySession(NOW);
    expect(plan.activities.map((a) => a.kind)).toEqual(["follow-up", "cards", "recite-gap", "exam-prep"]);
    expect(plan.activities[0].reason).toMatch(/Misconception check due \(4 days/);
    expect(plan.activities[1].reason).toBe("0 due, 1 new");
    expect(plan.activities[2]).toMatchObject({ conceptId: "C3.1", reason: "1 open gap", target: { notebookId: "ref", sectionId: "ref-s" } });
    expect(plan.activities[3].reason).toBe("Midterm in 5 days");
  });

  it("keeps started, done and skipped through the day", async () => {
    let plan = await buildDailySession(NOW);
    plan = await markActivity(plan, plan.activities[0].id, "active", NOW);
    expect((await activeActivity(NOW))?.id).toBe(plan.activities[0].id);
    plan = await markActivity(plan, plan.activities[0].id, "done", NOW);
    plan = await markActivity(plan, plan.activities[1].id, "skipped", NOW);
    const again = await buildDailySession(NOW + 3600_000);
    expect(again.activities.slice(0, 2).map((a) => a.status)).toEqual(["done", "skipped"]);
    // Tomorrow starts fresh.
    expect((await buildDailySession(NOW + DAY)).activities.every((a) => a.status === "pending")).toBe(true);
  });

  it("offers a first step when there's nothing to review", async () => {
    await db.entities.clear();
    expect((await buildDailySession(NOW)).activities.map((a) => a.kind)).toEqual(["onboarding"]);
  });
});
