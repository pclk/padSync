import { describe, expect, it } from "vitest";
import { callPool, readSources } from "../bridge/source-queue";

const files = (keys: string[]) => keys.map(fingerprint => ({ fingerprint }));
const turn = () => new Promise<void>(r => setTimeout(r, 0));

describe("source readers", () => {
  it.each([[undefined, 2], [1, 1], [8, 3]] as const)("bounds %s readers and serializes files sharing a cache", async (count, expected) => {
    const busy = new Set<string>();
    let peak = 0, read = 0;
    await readSources(files(["a", "a", "b", "c", "c"]), count, async ({ fingerprint }) => {
      expect(busy.has(fingerprint)).toBe(false);
      busy.add(fingerprint);
      peak = Math.max(peak, busy.size);
      await turn();
      busy.delete(fingerprint);
      read++;
    });
    expect(read).toBe(5);
    expect(peak).toBe(expected);
  });

  it("drains work in flight and never starts another file after a fatal error", async () => {
    const events: string[] = [];
    await expect(readSources(files(["a", "b", "c"]), 2, async ({ fingerprint }) => {
      events.push(fingerprint);
      if (fingerprint === "a") throw new Error("lost lease");
      await turn();
      events.push("finished");
    })).rejects.toThrow("lost lease");
    expect(events).toEqual(["a", "b", "finished"]);
  });

  it("hands off a failed call's slot to waiting files in order", async () => {
    const run = callPool(1);
    const events: number[] = [];
    const results = await Promise.allSettled([1, 2, 3].map(i => run(async () => {
      events.push(i);
      await turn();
      if (i === 1) throw new Error("offline");
      events.push(-i);
    })));
    expect(events).toEqual([1, 2, -2, 3, -3]);
    expect(results.map(r => r.status)).toEqual(["rejected", "fulfilled", "fulfilled"]);
  });
});
