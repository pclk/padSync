import "fake-indexeddb/auto";
import { it } from "vitest";
import { buildQueue, cardChecks, clozeNumbers, clozeText, formatInterval, promptsOf } from "@/lib/cards";
import type { CardEntity, CardStateEntity, CardData } from "@/lib/types";
import { rng, writeGolden } from "./write";

// Cards' pure logic (src/lib/cards.ts), ported in ios/Packages/PadModel/Sources/PadModel/Cards.swift.
// Runs in Asia/Singapore (vitest.golden.config.mts), which the Swift test passes as the zone.

const card = (id: string, data: Partial<CardData>, createdAt: number): CardEntity =>
  ({ id, kind: "card", notebookId: id.startsWith("b") ? "nb2" : "nb1", parentId: "", hlc: "", deleted: 0, dirty: 0, data: { type: "basic", front: "Q", back: "A", createdAt, ...data } as CardData });

it("writes cards goldens", () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const fronts = ["What is a partition?", "The {{c1::equivalence classes}} of ~ partition {{c2::A::a set}}.", "{{c2::x}} and {{c1::y}} and {{c1::z::hint }}", "No cloze here", "{{c0::zero}} {{c3::three}}", "Nested {{c1::a {{c2::b}}}}", "stray {{c1::ans}}"];
  for (const [i, f] of fronts.entries()) {
    cases.push({ name: `cloze-${i}`, input: { op: "cloze", text: f }, output: { numbers: clozeNumbers(f), prompts: promptsOf({ type: "cloze", front: f } as CardData), all: clozeText(f, null), one: clozeText(f, 1), two: clozeText(f, 2) } });
  }
  const r = rng(42);
  const now = Date.UTC(2026, 11, 7, 3, 0, 0);
  for (let k = 0; k < 25; k++) {
    const cards: CardEntity[] = [];
    const states = new Map<string, CardStateEntity>();
    const n = 4 + Math.floor(r() * 12);
    for (let i = 0; i < n; i++) {
      const cloze = r() < 0.3;
      const status = r() < 0.15 ? "pending" : r() < 0.1 ? "excluded" : r() < 0.5 ? "approved" : undefined;
      const c = card(`${r() < 0.5 ? "a" : "b"}${i}`, { type: cloze ? "cloze" : "basic", front: cloze ? "{{c1::x}} {{c2::y}}" : "Q?", ...(status ? { status: status as CardData["status"] } : {}), ...(r() < 0.08 ? { suspended: true } : {}) }, now - Math.floor(r() * 1e9));
      cards.push(c);
      for (const p of promptsOf(c.data)) {
        const roll = r();
        if (roll < 0.35) continue;
        const reps = roll < 0.45 ? 0 : 1 + Math.floor(r() * 5);
        const firstAt = now - Math.floor(r() * 3 * 86_400_000);
        states.set(`${c.id}:${p}`, { id: `${c.id}:${p}`, kind: "cardstate", notebookId: c.notebookId, parentId: c.id, hlc: "", deleted: 0, dirty: 0, data: { due: now + Math.floor((r() - 0.6) * 5 * 86_400_000), lastAt: firstAt, firstAt, reps, lapses: 0, fsrs: {} } });
      }
    }
    // Some ties in due, to pin the sort's stability.
    if (k % 5 === 0) for (const s of states.values()) s.data.due = now - 1000;
    const newPerDay = [0, 3, 20][k % 3];
    const introduced = k % 4 === 0 ? undefined : Math.floor(r() * 6);
    const out = buildQueue(cards, states, now, newPerDay, introduced);
    cases.push({ name: `queue-${k}`, input: { op: "queue", now, newPerDay, introduced: introduced ?? null, cards: cards.map((c) => ({ id: c.id, notebookId: c.notebookId, data: c.data })), states: Object.fromEntries([...states].map(([id, s]) => [id, s.data])) }, output: { queue: out.queue.map((q) => `${q.card.id}:${q.n}`), counts: out.counts } });
  }
  for (const ms of [0, 30_000, 59_999, 90_000, 3_599_999, 3_600_000, 86_399_999, 86_400_000, 29 * 86_400_000, 30 * 86_400_000, 364 * 86_400_000, 365 * 86_400_000, 456.25 * 86_400_000, 1000 * 86_400_000]) {
    cases.push({ name: `interval-${ms}`, input: { op: "interval", ms }, output: formatInterval(ms) });
  }
  const checks: Partial<CardData>[] = [
    { type: "basic", front: "What? And why?", back: "", source: { quote: "q", cite: "c" }, why: "w" },
    { type: "cloze", front: "{{c1::a {{c2::b}}", back: "", why: "" },
    { type: "basic", front: "(a) first (b) second", back: "x", source: { quote: " ", cite: "" } },
    { type: "basic", front: "Price is $5", back: "\\(x", source: { quote: "q", cite: "" }, why: "w" },
    { type: "cloze", front: "no deletion", back: "" },
    { type: "basic", front: "x".repeat(421), back: "y", source: { quote: "q", cite: "" }, why: "w" },
    { type: "basic", front: "$a$ and \\[b\\]", back: "ok", source: { quote: "q", cite: "" }, why: "w" },
  ];
  checks.forEach((c, i) => cases.push({ name: `checks-${i}`, input: { op: "checks", card: c }, output: cardChecks(c as CardData) }));
  writeGolden("cards", { source: "src/lib/cards.ts" }, cases);
});
