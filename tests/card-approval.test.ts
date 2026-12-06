// @vitest-environment jsdom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApprovalQueue } from "@/components/cards/ApprovalQueue";
import { buildQueue, cardChecks } from "@/lib/cards";
import type { CardData, CardEntity } from "@/lib/types";

// The approval queue (docs/developer/11-studying.md): generated cards wait as pending until approved, and only
// approved cards (or ones from before the queue, with no status) are scheduled.

const card = (id: string, data: Partial<CardData>): CardEntity => ({
  id, kind: "card", notebookId: "nb", parentId: "", hlc: "1", deleted: 0, dirty: 0,
  data: { type: "basic", front: "What is an equivalence relation?", back: "Reflexive, symmetric and transitive.", why: "Tests: the definition.", source: { quote: "R is …", cite: "L06" }, ...data },
} as CardEntity);

describe("card checks", () => {
  it("passes a good card and names what's wrong with a bad one", () => {
    expect(cardChecks(card("a", {}).data)).toEqual([]);
    expect(cardChecks({ type: "basic", front: "(a) Define it. (b) Give an example. (c) Why?", back: "" })).toEqual([
      "The answer is empty.", "It asks more than one question.", "No source quote: check it against the Reference.", "No note on what it tests.",
    ]);
    expect(cardChecks({ type: "cloze", front: "A relation is \\(R \\subseteq A", back: "", why: "x", source: { quote: "q" } })).toEqual([
      "A cloze card needs a {{c1::…}} deletion.", "The maths in the question isn't closed.",
    ]);
  });

  it("schedules approved cards and cards from before the queue, not pending or excluded ones", () => {
    const cards = [card("old", {}), card("ok", { status: "approved" }), card("wait", { status: "pending" }), card("no", { status: "excluded" })];
    const { queue } = buildQueue(cards, new Map(), Date.now(), 20);
    expect(queue.map((q) => q.card.id).sort()).toEqual(["ok", "old"]);
  });
});

describe("the approval queue", () => {
  it("counts each view and shows the first card to review with its source, note and checks", () => {
    const html = renderToStaticMarkup(createElement(ApprovalQueue, { cards: [
      card("p1", { status: "pending", concept: "C6.3", warnings: ["error: contradicts the lecture's definition"] }),
      card("p2", { status: "pending", concept: "C6.3", feedback: "Make it a cloze." }),
      card("p3", { status: "pending", concept: "C6.4", revisionOf: { front: "Old?", back: "Old." }, why: "" }),
      card("a", { status: "approved" }),
    ] }));
    expect(html).toMatch(/To review <span[^>]*>2<\/span>/);
    expect(html).toMatch(/Change requests <span[^>]*>1<\/span>/);
    expect(html).toMatch(/Re-check <span[^>]*>1<\/span>/);
    expect(html).toContain("1 change request waiting");
    expect(html).toContain("1 / 2");
    expect(html).toContain("error: contradicts the lecture&#x27;s definition");
    expect(html).toContain("— L06");
  });
});
