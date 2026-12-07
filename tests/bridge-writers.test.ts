import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeWeek } from "../bridge/compose";
import type { AgentTask, Concept } from "../bridge/pipeline";
import type { PageUnit } from "../bridge/pages";

// A week's writing, a few batches at once (docs/course-generation-plan.md 3.3): faster, and the same result
// whatever order the batches finish in.

const concepts: Concept[] = Array.from({ length: 9 }, (_, i) => ({ id: `C1.${i + 1}`, label: `Concept ${i + 1}`, parent: "C1", week: 1 }));
const units = new Map<string, PageUnit[]>(concepts.map((c) => [c.id, [{
  id: `u${c.id}`, kind: "passage", concepts: [c.id], quote: `${c.label} is defined in the notes with enough words to be a passage of its own.`,
  sourceId: "s", sourceName: "Notes.pdf", sourcePath: "Week 1/Notes.pdf", sourceClass: "readable",
} as PageUnit]]));

function agent(delay: (batch: number) => number) {
  let running = 0;
  const seen = { most: 0, calls: [] as string[] };
  let batch = 0;
  const task: AgentTask = async ({ files, outFile, label }) => {
    seen.calls.push(label);
    if (outFile === "composed.json") {
      const n = batch++;
      running++;
      seen.most = Math.max(seen.most, running);
      await new Promise((r) => setTimeout(r, delay(n)));
      running--;
      const given = JSON.parse(files["concepts.json"] as string) as { concept: string }[];
      return Object.fromEntries(given.map((g) => [g.concept, { body: [{ t: "say", text: `About ${g.concept}.`, cite: ["s1"] }, { t: "show", id: "s1" }], recall: [], problems: [] }]));
    }
    if (outFile === "week.json") return {};
    if (outFile === "verdict.json") return { reject: [] };
    return null;
  };
  return { task, seen };
}

const run = async (writers: number, delay: (batch: number) => number) => {
  const a = agent(delay);
  const w = await writeWeek({ concepts, tree: new Map(concepts.map((c) => [c.id, c])), units: (id) => units.get(id) ?? [], agent: a.task, cacheDir: await mkdtemp(join(tmpdir(), "padsync-writers-")), progress: () => {}, warnings: [], label: "Week 1", writers });
  return { w, seen: a.seen };
};

describe("writing a week side by side", () => {
  it("runs batches at once and gives the same writing as one at a time, whichever finishes first", async () => {
    const one = await run(1, () => 1);
    // The first batch is the slowest: with three writers it finishes last.
    const three = await run(3, (n) => (n === 0 ? 60 : 5));
    expect(one.seen.most).toBe(1);
    expect(three.seen.most).toBe(3);
    const shape = (x: Awaited<ReturnType<typeof run>>) => JSON.stringify({ composed: [...x.w.composed], concepts: x.w.concepts });
    expect(shape(three)).toBe(shape(one));
    expect(three.w.concepts.every((c) => c.written)).toBe(true);
  });
});
