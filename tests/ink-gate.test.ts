// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { describe, expect, it, vi } from "vitest";
import { InkGate } from "@/components/chat/useDialogue";
import { mentionsHandwriting } from "@/lib/dialogue";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Whether a spoken turn carries a picture of the handwriting (useDialogue.ts InkGate): the first
// turn on a section, ink that changed, or words pointing at the writing; never a repeat otherwise.

describe("InkGate", () => {
  it("attaches on a section's first turn of the dialogue", () => {
    const g = new InkGate();
    expect(g.decide("s1", "r1")).toEqual({ attach: true, reason: "first-turn" });
  });

  it("skips the picture while the ink is unchanged, and attaches again when it changes", () => {
    const g = new InkGate();
    g.markSent("s1", "r1");
    expect(g.decide("s1", "r1", "and why is that")).toEqual({ attach: false, reason: "unchanged" });
    expect(g.decide("s1", "r2")).toEqual({ attach: true, reason: "ink-changed" });
    g.markSent("s1", "r2");
    expect(g.decide("s1", "r2").attach).toBe(false);
    // Another section is its own first turn.
    expect(g.decide("s2", "r2").reason).toBe("first-turn");
  });

  it("attaches when the words point at the writing, even unchanged", () => {
    const g = new InkGate();
    g.markSent("s1", "r1");
    expect(g.decide("s1", "r1", "can you look at what I wrote?")).toEqual({ attach: true, reason: "handwriting" });
    expect(g.decide("s1", "r1", "check my working")).toMatchObject({ attach: true });
    expect(g.decide("s1", "r1", "it's on the pad")).toMatchObject({ attach: true });
  });

  it("sends again after a failed turn or a new dialogue", () => {
    const g = new InkGate();
    g.markSent("s1", "r1");
    g.forget("s1");
    expect(g.decide("s1", "r1").reason).toBe("first-turn");
    g.markSent("s1", "r1");
    g.reset();
    expect(g.decide("s1", "r1").attach).toBe(true);
  });

  it("knows a reference to the handwriting from a question about the material", () => {
    expect(mentionsHandwriting("see what I have written here")).toBe(true);
    expect(mentionsHandwriting("is my handwriting legible")).toBe(true);
    expect(mentionsHandwriting("why is the relation symmetric")).toBe(false);
    expect(mentionsHandwriting("I wrote a proof in class yesterday")).toBe(false);
  });
});
