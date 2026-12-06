import { describe, expect, it } from "vitest";
import { promptSnippet, readOffer, toneOf } from "@/components/cards/remote";

// The phone remote (docs/developer/11-studying.md, "On the iPhone"): what the phone is shown of a card, and how it
// reads the Mac's offers.

describe("the question on the phone", () => {
  it("never shows the answer of the cloze being asked", () => {
    const front = "A {{c1::partial order}} is reflexive, antisymmetric and {{c2::transitive::property}}.";
    expect(promptSnippet({ type: "cloze", front }, 2)).toBe("A partial order is reflexive, antisymmetric and [property].");
    expect(promptSnippet({ type: "cloze", front }, 1)).toBe("A […] is reflexive, antisymmetric and transitive.");
  });

  it("shows every deletion of a proposed cloze, and a basic card's front as it is", () => {
    expect(promptSnippet({ type: "cloze", front: "{{c1::Flux}} is {{c2::zero}}." }, null)).toBe("Flux is zero.");
    expect(promptSnippet({ type: "basic", front: "What is $\\nabla \\cdot B$?" }, null)).toBe("What is $\\nabla \\cdot B$?");
  });

  it("cuts a long front", () => {
    expect(promptSnippet({ type: "basic", front: "x".repeat(700) }, null)).toHaveLength(600);
  });
});

describe("offers from the Mac", () => {
  const offer = { t: "cards", kind: "offer", displayId: "d", token: "t1", stage: "answer", title: "3 due · 1 new", labels: { left: "Hard", right: "Good", undo: "Undo" }, hints: { left: "14h", right: "5d" } };

  it("keeps the known actions, hints and colours", () => {
    expect(readOffer({ ...offer, tones: { right: "bad" }, badge: { text: "Remove", tone: "bad" } })).toEqual({
      token: "t1", stage: "answer", title: "3 due · 1 new", snippet: undefined, badge: { text: "Remove", tone: "bad" },
      labels: { left: "Hard", right: "Good", undo: "Undo" }, hints: { left: "14h", right: "5d" }, tones: { right: "bad" },
    });
  });

  it("drops what it doesn't know, and refuses frames that aren't offers", () => {
    const read = readOffer({ ...offer, labels: { left: "Hard", delete: "Delete everything", right: 3 }, tones: { left: "purple" }, badge: { text: "X", tone: "neon" } });
    expect(read?.labels).toEqual({ left: "Hard" });
    expect(read?.tones).toEqual({});
    expect(read?.badge).toBeUndefined();
    expect(readOffer({ ...offer, stage: "explode" })).toBeNull();
    expect(readOffer({ ...offer, token: 1 })).toBeNull();
    expect(readOffer({ ...offer, title: undefined })).toBeNull();
  });
});

describe("colours of a choice", () => {
  it("is green for Good and approving, red for Again (a left swipe) and dropping", () => {
    expect(toneOf({ stage: "answer" }, "left")).toBe("bad");
    expect(toneOf({ stage: "answer" }, "right")).toBe("good");
    expect(toneOf({ stage: "answer" }, "again")).toBe("bad");
    expect(toneOf({ stage: "proposal" }, "left")).toBe("bad");
    expect(toneOf({ stage: "proposal" }, "undo")).toBe("info");
  });

  it("follows the offer when approving is the destructive choice", () => {
    expect(toneOf({ stage: "proposal", tones: { right: "bad", left: "good" } }, "right")).toBe("bad");
  });
});
