import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { writeWeek } from "../bridge/compose";
import type { PageUnit } from "../bridge/pages";
import { taught, type AgentTask, type Concept } from "../bridge/pipeline";

// A section that comes back incomplete gets one more call for the missing pieces alone (bridge/second-look.ts).

const concept: Concept = { id: "C1", label: "Dot product", week: 1 };
const units: PageUnit[] = [{
  id: "u1", kind: "passage", concepts: ["C1"], quote: "The dot product of two vectors is the sum of the products of their entries.",
  sourceId: "s", sourceName: "Notes.pdf", sourcePath: "Week 1/Notes.pdf", sourceClass: "readable",
} as PageUnit];
const long = (s: string) => `${s} ${"The entries are multiplied in pairs and the products are added up. ".repeat(8)}`;
const good = { t: "say", text: long("Multiply matching entries."), cite: ["s1"] };
const extras = { recall: [{ q: "Why is it a number?", a: "The products are added.", cite: ["s1"] }], preview: { text: "Two vectors give one number.", cite: ["s1"] } };
const exercise = { t: "say", origin: "derived", question: "Find (1,2)·(3,4).", text: "1·3 + 2·4 = 11.", cite: ["s1"] };

async function write(first: unknown, second?: unknown) {
  const calls: { files: Record<string, string>; prompt: string }[] = [];
  const agent: AgentTask = async ({ files, prompt, phase }) => {
    if (phase !== "write") return phase === "check" ? { reject: [] } : {};
    calls.push({ files: files as Record<string, string>, prompt: prompt("/job") });
    if (calls.length === 1) return first;
    if (second instanceof Error) throw second;
    return second;
  };
  const w = await writeWeek({ teaching: "balanced", concepts: [concept], tree: new Map([["C1", concept]]), units: () => units, agent,
    cacheDir: await mkdtemp(join(tmpdir(), "padsync-look-")), progress: () => {}, warnings: [], label: "Week 1" });
  return { calls, w, body: (w.composed.get("C1")?.body ?? []) as { text?: string; question?: string }[] };
}

describe("a second look at a section", () => {
  it("accepts a long explanation without an example, exercise, preview or recall", async () => {
    const { calls } = await write({ C1: { body: [good] } });
    expect(calls).toHaveLength(1);
  });

  it("ignores apparent instructions in code when deciding whether to retry", async () => {
    const { calls } = await write({ C1: { body: [{ ...good, text: "~~~python\n# This part. Ask your tutor.\n~~~" }] } });
    expect(calls).toHaveLength(1);
  });

  it("keeps a heading without a citation, with what it introduces", async () => {
    const { calls, body } = await write({ C1: { body: [{ t: "say", text: "### The idea" }, good, { t: "say", text: "### Try it" }, exercise], ...extras } });
    expect(calls).toHaveLength(1);
    expect(body.map((b) => b.question ?? b.text)).toEqual(["### The idea", good.text.trim(), "### Try it", "Find (1,2)·(3,4)."]);
  });

  it("asks only for what is missing, and puts it where it belongs", async () => {
    const lost = { t: "say", text: "The order doesn't matter.", cite: ["s9"] };
    const { calls, body } = await write({ C1: { body: [good, lost] } },
      { C1: { body: [{ at: 1, instead: true, ...lost, cite: ["s1"] }] } });
    expect(calls).toHaveLength(2);
    const { fix, body: numbered } = JSON.parse(calls[1].files["draft.json"]).C1;
    expect(fix.join("\n")).toMatch(/The order doesn't matter.*correct cite/);
    expect(fix).toHaveLength(1);
    expect(numbered.map((b: { n: number }) => b.n)).toEqual([0, 1]);
    expect(calls[1].prompt).toContain("/job/draft.json");
    expect(body.map((b) => b.text)).toEqual([good.text.trim(), "The order doesn't matter."]);
  });

  it("keeps the first version when the second is no better, loses something or fails", async () => {
    const first = { C1: { body: [good, { ...exercise, cite: ["s9"] }], ...extras } };
    for (const second of [
      { C1: { body: [] } },
      { C1: { body: [{ ...exercise, cite: ["s9"] }] } },
      { C1: { body: [{ at: 0, instead: true, ...exercise }, { at: 1, instead: true, ...exercise }] } },
      new Error("the agent failed"),
    ]) {
      const { body, w, calls } = await write(first, second);
      expect(calls).toHaveLength(2);
      expect(body.map((b) => b.text)).toEqual([good.text.trim()]);
      expect(w.concepts[0].written).toBe(true);
    }
  });

  it("asks for the thing itself when a sentence only points somewhere else, or at a part", async () => {
    const { calls } = await write({ C1: { body: [good, exercise, { t: "say", text: "For the proof, see the textbook.", cite: ["s1"] }], ...extras, watch: { text: "This part covers the entries.", cite: ["s1"] } } }, { C1: { body: [] } });
    const { fix } = JSON.parse(calls[1].files["draft.json"]).C1;
    expect(fix.join("\n")).toMatch(/sends the student somewhere else/);
    expect(fix.join("\n")).toMatch(/names a part/);
  });
});

describe("what the textbook is asked for", () => {
  it("keeps what the writer said its sources don't give, for a topic it couldn't write too", async () => {
    const reason = "No definition of a linear equation in n variables.";
    const written = await write({ C1: { body: [good, exercise], ...extras }, missing: [{ concept: "C1", reason }] });
    expect(written.w.concepts[0].lacks).toEqual([reason]);
    expect(written.w.composed.get("C1")?.report?.lacks).toEqual([reason]);
    const not = await write({ missing: [{ concept: "C1", reason }] });
    expect(not.w.concepts[0]).toMatchObject({ written: false, lacks: [reason] });
  });

  it("tells it everything a long section covers, not only its first paragraph", () => {
    const say = (text: string, question?: string) => ({ t: "say" as const, text, cite: ["u1"], ...(question ? { question } : {}) });
    const text = taught({ concept: "C1", recall: [], problems: [], body: [say("x ".repeat(600)), say("### Row echelon form\nEach pivot is right of the last."), say("Swap the rows.", "Reduce the matrix A.")] }, []);
    expect(text).toContain("[Covers: Row echelon form]");
    expect(text).toContain("[Works through: Reduce the matrix A.]");
    expect(text.length).toBeLessThan(1100);
  });
});
