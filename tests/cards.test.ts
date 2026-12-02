import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  answer,
  applyCardChanges,
  buildQueue,
  cardBundle,
  cardStates,
  clozeNumbers,
  clozeText,
  formatInterval,
  liveCards,
  newCard,
  parseCardChanges,
  previewAnswers,
  promptsOf,
  restoreState,
  saveCards,
  stateId,
} from "@/lib/cards";
import { db } from "@/lib/db";
import { lastEditedTimes, createNotebook } from "@/lib/store";
import type { CardStateEntity, Entity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Mini ACS (src/lib/cards.ts): cloze prompts, the review queue, FSRS answers and their logs, and
// the AI's out/cards.json changes.

const DAY = 86_400_000;
let T = Date.UTC(2026, 11, 2, 9, 0);
beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  T += 30 * DAY;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(T);
});
afterEach(() => vi.useRealTimers());

describe("cloze", () => {
  it("asks each cloze number on its own, showing the other answers", () => {
    const text = "A {{c1::partial order}} is {{c2::reflexive}}, antisymmetric and {{c2::transitive::property}}.";
    expect(clozeNumbers(text)).toEqual([1, 2]);
    expect(clozeText(text, 2)).toEqual({ src: "A partial order is \uE0000\uE001, antisymmetric and \uE0001\uE001.", blanks: [{ answer: "reflexive", hint: "" }, { answer: "transitive", hint: "property" }] });
    expect(clozeText(text, 1).src).toBe("A \uE0000\uE001 is reflexive, antisymmetric and transitive.");
    expect(promptsOf({ type: "cloze", front: text, back: "", createdAt: 0 })).toEqual([1, 2]);
    // A cloze card that lost its deletions still comes up once; a basic card always asks once.
    expect(promptsOf({ type: "cloze", front: "no blanks", back: "", createdAt: 0 })).toEqual([0]);
    expect(promptsOf({ type: "basic", front: "{{c1::x}}", back: "", createdAt: 0 })).toEqual([0]);
  });
});

describe("the review queue", () => {
  it("puts due cards first, most overdue first, then new cards up to the day's allowance", async () => {
    const nb = await createNotebook("CS1231S week 5");
    const cards = [1, 2, 3, 4].map((i) => newCard(nb, "", { front: `Q${i}`, back: `A${i}` }));
    cards[3].data.suspended = true;
    await saveCards(cards);
    // Q1 and Q2 were answered yesterday.
    vi.setSystemTime(T - DAY);
    // Q2 answered Hard, so it's due sooner (equal due times would leave their order to chance).
    await answer({ card: cards[0], n: 0, state: null }, 3);
    await answer({ card: cards[1], n: 0, state: null }, 2);
    vi.setSystemTime(T + 30 * DAY);
    const states = await cardStates(nb);
    const { queue, counts } = buildQueue(await liveCards(nb), states, Date.now(), 1);
    expect(queue.map((q) => q.card.data.front)).toEqual(
      [...states.values()].sort((a, b) => a.data.due - b.data.due).map((s) => cards.find((c) => c.id === s.parentId)!.data.front).concat("Q3"),
    );
    expect(counts).toMatchObject({ due: 2, fresh: 1, unseen: 1, later: 0, newToday: 0 });
  });

  it("counts a card first answered today against today's new cards", async () => {
    const nb = await createNotebook("Deck");
    const cards = [1, 2, 3].map((i) => newCard(nb, "", { front: `Q${i}` }));
    await saveCards(cards);
    await answer({ card: cards[0], n: 0, state: null }, 4);
    const { counts } = buildQueue(await liveCards(nb), await cardStates(nb), Date.now(), 2);
    expect(counts).toMatchObject({ newToday: 1, fresh: 1, unseen: 2 });
  });
});

describe("answering", () => {
  it("schedules with FSRS, logs the review, and undo puts the card back", async () => {
    const nb = await createNotebook("Deck");
    const [card] = [newCard(nb, "sec1", { front: "What is an equivalence class?", back: "[a] = {x : x ~ a}" })];
    await saveCards([card]);
    const preview = await previewAnswers(null, Date.now());
    expect(preview[1].due).toBeLessThan(preview[3].due);
    expect(preview[3].due).toBeLessThan(preview[4].due);

    await answer({ card, n: 0, state: null }, 3, { tookMs: 4200 });
    const row = (await db.entities.get(stateId(card.id, 0))) as CardStateEntity;
    expect(row).toMatchObject({ kind: "cardstate", notebookId: nb, parentId: card.id, deleted: 0, dirty: 1 });
    expect(row.data).toMatchObject({ reps: 1, lapses: 0, firstAt: T, lastAt: T, due: preview[3].due });
    // Plain JSON: it syncs as is and comes back into the scheduler.
    expect(JSON.parse(JSON.stringify(row.data))).toEqual(row.data);
    const events = await db.events.toArray();
    expect(events.find((e) => e.type === "card_review")).toMatchObject({ notebookId: nb, sectionId: "sec1", data: { card: card.id, n: 0, rating: 3, tookMs: 4200, before: null } });

    // Answering again when due builds on the stored state: a longer interval.
    vi.setSystemTime(row.data.due);
    await answer({ card, n: 0, state: row.data }, 3);
    const again = (await db.entities.get(stateId(card.id, 0))) as CardStateEntity;
    expect(again.data.reps).toBe(2);
    expect(again.data.firstAt).toBe(T);
    expect(again.data.due - row.data.due).toBeGreaterThan(row.data.due - T);

    await restoreState(row, stateId(card.id, 0));
    expect(((await db.entities.get(stateId(card.id, 0))) as CardStateEntity).data).toEqual(row.data);
    await restoreState(undefined, stateId(card.id, 0));
    expect((await cardStates(nb)).size).toBe(0);
  });

  it("does not count reviews as editing the notebook", async () => {
    const nb = await createNotebook("Deck");
    const card = newCard(nb, "", { front: "Q" });
    await saveCards([card]);
    const edited = (await lastEditedTimes()).get(nb);
    vi.setSystemTime(T + DAY);
    await answer({ card, n: 0, state: null }, 3);
    expect((await lastEditedTimes()).get(nb)).toBe(edited);
  });
});

describe("chat changes (out/cards.json)", () => {
  it("reads new, changed and removed cards, and names what it can't use", async () => {
    const nb = await createNotebook("Deck");
    const a = newCard(nb, "", { front: "Define a partition.", back: "…" });
    const b = newCard(nb, "", { front: "Define a partition of A.", back: "…" });
    await saveCards([a, b]);
    const byId = new Map((await liveCards(nb)).map((c) => [c.id, c]));
    const out = JSON.stringify({
      cards: [
        { id: a.id, back: "A set of non-empty, pairwise disjoint subsets whose union is A." },
        { id: b.id, delete: true },
        { front: "{{c1::Equivalence classes}} of ~ partition A.", source: { quote: "The equivalence classes form a partition.", cite: "Rosen §9.5" } },
        { id: "nope", front: "x" },
        { back: "no front" },
      ],
    });
    const { changes, problems } = parseCardChanges(out, byId);
    expect(changes.map((c) => c.kind)).toEqual(["update", "delete", "add"]);
    expect(problems).toEqual(["Entry 4: no card with id nope.", "Entry 5: a new card needs a front."]);

    vi.setSystemTime(T + 60_000);
    expect(await applyCardChanges(changes, nb, "sec2")).toBe(3);
    const after = await liveCards(nb);
    expect(after.map((c) => c.data.front)).toEqual(["Define a partition.", "{{c1::Equivalence classes}} of ~ partition A."]);
    expect(after[0].data.back).toMatch(/pairwise disjoint/);
    // A new card with deletions is a cloze card, in the notebook and section the view named.
    expect(after[1]).toMatchObject({ notebookId: nb, parentId: "sec2", data: { type: "cloze", source: { cite: "Rosen §9.5" } } });
    expect(parseCardChanges("{", byId).problems).toEqual(["cards.json is not valid JSON."]);
  });

  it("sends the card on screen first, the cards as JSON, and how to change them", async () => {
    const nb = await createNotebook("Deck");
    const a = newCard(nb, "", { front: "Q1", back: "A1" });
    const b = newCard(nb, "", { front: "Q2", back: "A2", source: { quote: "Quoted.", cite: "p. 3" } });
    const files = cardBundle({ deckTitle: "Week 5", cards: [a, b], current: b, notes: "# Week 5", allowEdits: true });
    expect(files.map((f) => f.path)).toEqual(["README.md", "cards.md", "cards.json", "notebook.md"]);
    const md = files[1].text;
    expect(md.indexOf("The card on screen")).toBeLessThan(md.indexOf("Q2"));
    expect(md.indexOf("Q2")).toBeLessThan(md.indexOf("Q1"));
    expect(md).toContain("> Quoted.\n> — p. 3");
    expect(JSON.parse(files[2].text).cards.map((c: { id: string }) => c.id)).toEqual([a.id, b.id]);
    expect(files[0].text).toContain("out/cards.json");
    expect(cardBundle({ deckTitle: "x", cards: [], current: null, allowEdits: false })[0].text).not.toContain("out/cards.json");
  });
});

describe("inside the iOS app", () => {
  // A fake of the app's store (StoreBridge.swift): rows by id, events in a list.
  function fakeApp(version: number) {
    const rows = new Map<string, Entity>();
    const events: unknown[] = [];
    let clock = 0;
    const reply = async (m: Record<string, unknown>) => {
      if (m.op === "get") return rows.get(m.id as string) ?? null;
      if (m.op === "list") return [...rows.values()].filter((r) => r.kind === m.kind && (m.notebookId === undefined || r.notebookId === m.notebookId) && !r.deleted);
      if (m.op === "notebooks") return [...rows.values()].filter((r) => r.kind === "notebook");
      if (m.op === "put") return (m.entities as Entity[]).map((e) => { const row = { ...e, hlc: `${++clock}-0000-app`, dirty: 1 as const }; rows.set(row.id, row); return row; });
      if (m.op === "log") return void events.push(...(m.events as unknown[]));
      throw new Error(`unknown op ${m.op}`);
    };
    vi.stubGlobal("window", { padsyncNative: { version, store: true }, webkit: { messageHandlers: { padsyncStore: { postMessage: reply } } }, addEventListener() {}, removeEventListener() {} });
    return { rows, events };
  }
  afterEach(() => vi.unstubAllGlobals());

  it("keeps cards, review states and review logs in the app's store, not the web view's", async () => {
    const app = fakeApp(3);
    const [card] = await saveCards([newCard("nb", "", { front: "Q", back: "A" })]);
    await saveCards([newCard("other", "", { front: "Q2", back: "A2" })]);
    expect((await liveCards()).map((c) => c.data.front).sort()).toEqual(["Q", "Q2"]);
    expect((await liveCards("nb")).map((c) => c.id)).toEqual([card.id]);
    await answer({ card, n: 0, state: null }, 3);
    expect((await cardStates("nb")).get(stateId(card.id, 0))?.data.reps).toBe(1);
    expect(app.events).toHaveLength(1);
    expect(app.events[0]).toMatchObject({ type: "card_review", notebookId: "nb", synced: 0 });
    expect(await db.entities.count()).toBe(0);
    expect(await db.events.count()).toBe(0);
  });

  it("uses the web view's store with an app build whose bridge can't list cards", async () => {
    const app = fakeApp(2);
    await saveCards([newCard("nb", "", { front: "Q", back: "A" })]);
    expect(app.rows.size).toBe(0);
    expect(await db.entities.count()).toBe(1);
  });
});

describe("formatInterval", () => {
  it("rounds to minutes, hours, days, months and years", () => {
    expect([30_000, 10 * 60_000, 5 * 3_600_000, 4 * DAY, 90 * DAY, 400 * DAY, 730 * DAY].map(formatInterval)).toEqual(["1m", "10m", "5h", "4d", "3mo", "1.1y", "2y"]);
  });
});
