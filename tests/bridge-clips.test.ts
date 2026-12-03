import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { onlyDeletes, readableClips } from "../bridge/clips";

// Lecture clips tidied for reading (bridge/clips.ts): the model may only take words out.

const heard = "So so what we what we want is, um, a relation that is, that is reflexive and and symmetric and and also transitive, okay, and that's an equivalence relation.";

describe("onlyDeletes", () => {
  it("accepts deletions and punctuation, and refuses new, changed or reordered words, or a summary", () => {
    expect(onlyDeletes(heard, "What we want is a relation that is reflexive and symmetric and also transitive. That's an equivalence relation.")).toBe(true);
    expect(onlyDeletes(heard, "What we want is a relation that is reflexive, symmetric and transitive: that's an equivalence relation.")).toBe(true);
    // A word the lecturer didn't say.
    expect(onlyDeletes(heard, "What we need is a relation that is reflexive and symmetric and also transitive. That's an equivalence relation.")).toBe(false);
    // Reordered.
    expect(onlyDeletes(heard, "What we want is a relation that is symmetric and reflexive and also transitive. That's an equivalence relation.")).toBe(false);
    // A dropped "not" turns it around; a dropped number changes it.
    expect(onlyDeletes("Um, this one is not reflexive, it's, uh, symmetric.", "This one is reflexive, it's symmetric.")).toBe(false);
    expect(onlyDeletes("So we get, uh, 3 classes, 3 equivalence classes.", "So we get 3 equivalence classes.")).toBe(false);
    expect(onlyDeletes("Um, this one is not reflexive, it's, uh, symmetric.", "This one is not reflexive. It's symmetric.")).toBe(true);
    // Cut to a summary.
    expect(onlyDeletes(heard, "That's an equivalence relation.")).toBe(false);
  });
});

describe("readableClips", () => {
  it("keeps the checked tidy-ups, drops the rest, and caches both", async () => {
    const work = await mkdtemp(join(tmpdir(), "padsync-clips-"));
    const clips = [{ id: "u1", quote: heard }, { id: "u2", quote: "Um, the the inverse of R, uh, is written R inverse." }];
    const agent = vi.fn(async () => ({ clips: [
      { id: "u1", text: "What we want is a relation that is reflexive and symmetric and also transitive. That's an equivalence relation." },
      { id: "u2", text: "The inverse of R is called R transpose." },
    ] }));
    const got = await readableClips(clips, agent, work);
    expect([...got]).toEqual([["u1", "What we want is a relation that is reflexive and symmetric and also transitive. That's an equivalence relation."]]);
    expect(agent).toHaveBeenCalledTimes(1);
    // Again: from the cache, the failed one included.
    expect([...(await readableClips(clips, agent, work))]).toEqual([...got]);
    expect(agent).toHaveBeenCalledTimes(1);
    // A model error leaves them for next time.
    const failing = vi.fn(async () => { throw new Error("rate limited"); });
    expect((await readableClips([{ id: "u3", quote: "Uh, so, next." }], failing, work)).size).toBe(0);
  });
});
