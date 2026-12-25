import "fake-indexeddb/auto";
import { expect, it, vi } from "vitest";
import { buildQueue, cardStates, countIntroducedToday, liveCards, stateId } from "@/lib/cards";
import { buildDailySession } from "@/lib/daily-session";
import { db } from "@/lib/db";
import { normalizePrompts } from "@/lib/prompts";
import { newEntity, putEntities } from "@/lib/store";
import { needsProcessing, sourceStatus } from "@/lib/supplementary";
import type { SourceData } from "@/lib/types";
import fixture from "./fixtures/device-parity.json";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// native-web.mjs syncs these same inputs into the iOS app's SQLite store.
it("offers pending files and ordinary rereads on the phone", () => {
  const sources = Object.entries(fixture.sources) as [string, SourceData][];
  expect(sources.filter(([, d]) => needsProcessing(d)).map(([id]) => id).sort()).toEqual(fixture.pending);
  expect(sources.filter(([, d]) => sourceStatus(d) === "processed").map(([id]) => id)).toEqual(fixture.rereads);
});

it("keeps a customized prompt after dropping the retired starter", () => {
  expect(normalizePrompts(fixture.prompts)).toEqual(fixture.normalized);
});

it("uses one daily allowance across decks, including after suspension, with stable batch order", async () => {
  const { now, newPerDay } = fixture;
  await db.entities.clear();
  await db.meta.clear();
  await putEntities([
    newEntity("folder", "course", "", { name: "Test", createdAt: 0, course: { code: "CS" } }, "course"),
    ...Object.entries(fixture.cards).map(([id, data]) => newEntity("card", id === "paused" ? "other" : "course", "", data, id)),
    ...Object.entries(fixture.states).map(([id, data]) => newEntity("cardstate", "other", "paused", data, id)),
  ]);
  const states = await cardStates();
  const introduced = countIntroducedToday(states.values(), now);
  const { queue, counts } = buildQueue(await liveCards(), states, now, newPerDay, introduced);
  expect(queue.map(({ card, n }) => stateId(card.id, n))).toEqual(fixture.queue);
  expect(counts).toMatchObject({ newToday: 1, unseen: 2 });
  const plan = await buildDailySession(now, { newPerDay });
  expect(plan.activities.find(a => a.kind === "cards")?.reason).toBe("0 due, 1 new");
});
