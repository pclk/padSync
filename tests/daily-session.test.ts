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

describe("the tutoring slots (diagnostic, practice)", () => {
  it("follows the spec over the shared fixture", async () => {
    const { tutorInputs } = await import("./fixtures/daily-tutor");
    const { planActivities: plan } = await import("@/lib/daily-session");
    const sched = (v: Parameters<typeof tutorInputs>[0]) => {
      const { input, now } = tutorInputs(v);
      return plan(input, now, 20).map((a) => `${a.kind}:${a.courseId === "ma1521" ? "MA" : a.courseId === "cs1231s" ? "CS" : ""}${a.conceptId ? `:${a.conceptId}` : ""}`);
    };
    // Follow-ups oldest first; the diagnostic is MA C2 (3 gaps, low) — not MA C3.1 (diagnosed 3 days
    // ago) nor CS C1 (lower priority); the gap work skips the diagnosed concept; practice: MA C6
    // (solid from cards) and MA C5 (the AI satisfied, stale record) — not MA C4 (fresh record, check due).
    expect(sched({ name: "base" })).toEqual([
      "follow-up:MA:C5", "follow-up:MA:C4", "diagnostic:MA:C2", "cards:CS", "cards:MA", "recite-gap:CS:C1", "recite-gap:MA:C3.1",
      "practice:MA:C6", "practice:MA:C5", "exam-prep:MA",
    ]);
    // More than 30 cards due: one practice only.
    expect(sched({ name: "heavy", dueCards: 31 }).filter((x) => x.startsWith("practice"))).toEqual(["practice:MA:C6"]);
    const { input, now } = tutorInputs({ name: "base" });
    const acts = plan(input, now, 20);
    expect(acts.find((a) => a.kind === "practice")).toMatchObject({ examMode: true, target: { route: "/sources?course=ma1521&tool=practice&concept=C6&exam=1" } });
    expect(acts.find((a) => a.kind === "diagnostic")?.target.route).toBe("/sources?course=ma1521&tool=diagnostic&concept=C2");
    expect(acts.find((a) => a.id === "practice:ma1521:C5")?.reason).toBe("You explained it: try it somewhere new, exam style");
    // No exam near: practice isn't exam style.
    const { input: calm, now: t } = tutorInputs({ name: "calm", examInDays: null });
    expect(plan(calm, t, 20).find((a) => a.kind === "practice")?.examMode).toBeUndefined();
  });
});
