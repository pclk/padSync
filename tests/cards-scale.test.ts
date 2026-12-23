// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { answer, buildQueue, liveCards, newCard, notebookIdsWithCards, putCardRows, restoreState, saveCards, stateId } from "@/lib/cards";
import { db } from "@/lib/db";
import { createNotebook } from "@/lib/store";
import type { CardEntity, CardStateEntity } from "@/lib/types";

vi.mock("@/lib/sync", async (original) => ({ ...(await original<typeof import("@/lib/sync")>()), requestSync: vi.fn(), requestEditSync: vi.fn() }));
// Counts the deck reads useCardStates makes (the test's own comparisons read the real function).
const { deckReads } = vi.hoisted(() => ({ deckReads: { n: 0 } }));
vi.mock("@/lib/cards", async (original) => {
  const real = await original<typeof import("@/lib/cards")>();
  return { ...real, cardStates: (...a: Parameters<typeof real.cardStates>) => (deckReads.n++, real.cardStates(...a)) };
});

// Cards at scale (PS-103, PS-104, PS-106): the deck picker from the index, review states patched
// rather than reloaded, and a windowed browse list.

beforeEach(async () => {
  await db.entities.clear();
});

async function until(done: () => boolean | Promise<boolean>, ms = 3000) {
  for (const end = Date.now() + ms; !(await done()) && Date.now() < end; ) await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
  expect(await done()).toBe(true);
}

describe("notebooks with cards (PS-103)", () => {
  it("matches the notebooks of the live cards through adds, moves, deletes and restores", async () => {
    const a = await createNotebook("A"), b = await createNotebook("B");
    const fromCards = async () => new Set((await liveCards()).map((c) => c.notebookId));
    const same = async () => expect([...(await notebookIdsWithCards())].sort()).toEqual([...(await fromCards())].sort());
    await same();
    const one = newCard(a, "", { front: "Q1", back: "A" });
    await saveCards([one]);
    await same();
    expect(await notebookIdsWithCards()).toEqual(new Set([a]));
    await putCardRows([{ ...((await db.entities.get(one.id)) as CardEntity), notebookId: b }]);
    await same();
    expect(await notebookIdsWithCards()).toEqual(new Set([b]));
    await putCardRows([{ ...((await db.entities.get(one.id)) as CardEntity), deleted: 1 as const }]);
    await same();
    expect((await notebookIdsWithCards()).size).toBe(0);
    await putCardRows([{ ...((await db.entities.get(one.id)) as CardEntity), deleted: 0 as const }]);
    await same();
  });

  // fake-indexeddb clones a key as dearly as a row, so the gain only shows in a browser (Chromium
  // numbers in the handoff). Default runs verify 20-notebook index parity on 250 cards; set
  // PADSYNC_RUN_BENCHMARKS=1 to run the 10,000-card 9x median microbenchmark.
  it("answers for cards across 20 notebooks", async () => {
    const bench = process.env.PADSYNC_RUN_BENCHMARKS === "1";
    const perNotebook = bench ? 500 : 13;
    const rows: CardEntity[] = [];
    for (let n = 0; n < 20; n++) for (let i = 0; i < perNotebook; i++) rows.push({ ...newCard(`nb${n}`, "", { front: `Question ${i} ${"x".repeat(200)}`, back: "y".repeat(200) }), hlc: "1", dirty: 0 });
    await db.entities.bulkPut(rows);
    if (!bench) {
      const fromCards = new Set((await liveCards()).map((c) => c.notebookId));
      const fromIndex = await notebookIdsWithCards();
      expect([...fromIndex].sort()).toEqual([...fromCards].sort());
      expect(fromIndex.size).toBe(20);
      return;
    }
    const median = async (f: () => Promise<unknown>) => {
      const xs: number[] = [];
      for (let i = 0; i < 9; i++) {
        const t = performance.now();
        await f();
        xs.push(performance.now() - t);
      }
      return xs.sort((x, y) => x - y)[4];
    };
    const before = await median(async () => new Set((await liveCards()).map((c) => c.notebookId)));
    const after = await median(notebookIdsWithCards);
    console.log(`notebooks with cards, 10,000 cards in 20 notebooks: every card read ${before.toFixed(1)} ms, index keys ${after.toFixed(1)} ms`);
    expect((await notebookIdsWithCards()).size).toBe(20);
  });
});

describe("review states patched in place (PS-104)", () => {
  it("stays equal to a fresh read through grades, undo, a deletion and a synced change, reading the deck once", async () => {
    const nb = await createNotebook("Deck");
    const deck = Array.from({ length: 6 }, (_, i) => newCard(nb, "", { front: `Q${i}`, back: "A" }));
    await saveCards(deck);
    const other = await createNotebook("Other");
    await saveCards([newCard(other, "", { front: "elsewhere", back: "x" })]);
    const { useCardStates } = await import("@/components/cards/useCardStates");
    const fresh = (await vi.importActual<typeof import("@/lib/cards")>("@/lib/cards")).cardStates;
    deckReads.n = 0;
    let latest: Map<string, CardStateEntity> | undefined;
    function Harness() {
      latest = useCardStates("");
      return null;
    }
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => root.render(createElement(Harness)));
    await until(() => !!latest);
    const matches = async () => {
      const now$ = await fresh();
      const now = Date.now();
      const live = await liveCards();
      return latest!.size === now$.size && [...now$].every(([id, st]) => JSON.stringify(latest!.get(id)) === JSON.stringify(st))
        && JSON.stringify(buildQueue(live, latest!, now, 20)) === JSON.stringify(buildQueue(live, now$, now, 20));
    };
    const ratings = [1, 2, 3, 4, 3, 1, 3, 2, 4, 3] as const;
    let last: CardStateEntity | undefined;
    for (const [i, rating] of ratings.entries()) {
      const { queue } = buildQueue(await liveCards(), latest!, Date.now() + (i + 1) * 30 * 86_400_000, 20);
      expect(queue.length).toBeGreaterThan(0);
      last = await answer(queue[0], rating, { now: Date.now() + i * 1000 });
      await until(matches);
    }
    // Undo the last grade.
    await restoreState(undefined, last!.id);
    await until(matches);
    // A card deleted, and a synced row written straight into the store.
    const first = (await liveCards(nb))[0];
    await putCardRows([{ ...first, deleted: 1 as const }]);
    // A row from another device, written as a sync pull writes it.
    const some = (await liveCards(nb))[1];
    const synced = { ...last!, id: stateId(some.id, 0), parentId: some.id, deleted: 0 as const, data: { ...last!.data, reps: 42 }, hlc: "9999999999999-0000-mac", dirty: 0 as const };
    await db.entities.put(synced);
    await until(async () => latest!.get(synced.id)?.data.reps === 42 && (await matches()));
    // Read once on mount; every change since was patched in.
    expect(deckReads.n).toBe(1);
    await act(async () => root.unmount());
  });
});

describe("the browse list (PS-106)", () => {
  it("mounts only the rows in view, each knowing its place in the whole deck, and follows the selection", async () => {
    const { CardList, CARD_ROW_PX } = await import("@/components/cards/CardsView");
    const shown = Array.from({ length: 1200 }, (_, i) => ({ ...newCard("nb", "", { front: `Card ${i}`, back: "a" }), id: `c${i}` }));
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return this.getAttribute("role") === "listbox" ? 500 : 0; } });
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    const render = (selectedId: string | null, list = shown) => act(async () => root.render(createElement(CardList, { shown: list, selectedId, onSelect: () => {}, states: new Map(), now: 0, empty: "None" })));
    try {
      await render("c0");
      const options = () => [...host.querySelectorAll<HTMLElement>("[role=option]")];
      expect(options().length).toBeLessThan(40);
      expect(options()[0].getAttribute("aria-setsize")).toBe("1200");
      expect(options()[0].getAttribute("aria-posinset")).toBe("1");
      // Arrow down far past the window: the list scrolls to it and it is rendered.
      await render("c300");
      const list = host.querySelector<HTMLElement>("[role=listbox]")!;
      expect(list.scrollTop).toBe(300 * CARD_ROW_PX + CARD_ROW_PX - 500);
      await act(async () => list.dispatchEvent(new Event("scroll")));
      const selected = options().find((o) => o.getAttribute("aria-selected") === "true")!;
      expect(selected.getAttribute("aria-posinset")).toBe("301");
      expect(options().length).toBeLessThan(40);
      // The last card.
      await render("c1199");
      await act(async () => list.dispatchEvent(new Event("scroll")));
      expect(options().some((o) => o.getAttribute("aria-posinset") === "1200")).toBe(true);
      // A search leaves three: all shown, though the list was scrolled far down.
      await render("c5", shown.slice(5, 8));
      expect(options().map((o) => o.getAttribute("aria-posinset"))).toEqual(["1", "2", "3"]);
      await render(null, []);
      expect(host.textContent).toContain("None");
    } finally {
      delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      await act(async () => root.unmount());
    }
  });
});
