import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { writeWeek } from "../bridge/compose";
import { keptWriting } from "../bridge/kept";
import { overviewPage, referencePage, type BookPart, type PageContext, type PageUnit } from "../bridge/pages";
import type { AgentTask } from "../bridge/pipeline";
import { courseAnswers, hasAnswer, textCoverage, type PracticeAnswers } from "../bridge/practice-answers";
import { sectionFaults } from "../bridge/second-look";

const topic = { id: "C1", label: "Dot products" };
const context: PageContext = { course: "T1", week: 1, concepts: [topic], tree: new Map([["C1",topic]]), units: new Map() };
const unit: PageUnit = {
  id: "u", kind: "problem", title: "Q4", concepts: ["C1"], sourceId: "tutorial", sourceClass: "problem",
  sourceName: "T1.pdf", sourcePath: "T1.pdf", quote: "(a) Find 1+1. (b) Find 1+2.", solution: "(a) 2",
};

describe("practice answers on the final page", () => {
  it("labels printed answers and derived parts separately and never makes a grading key from them", () => {
    const img = "data:image/jpeg;base64,AA";
    const practice = { exercises: ["19(a)", "19(b)", "20(a)", "20(b)"], supplied: ["19(a)", "19(b)", "20(a)"],
      derived: [{ id: "20(b)", text: "Subtracting a vector from a scalar is undefined." }] };
    const p: BookPart = { kind: "practice", title: "Which dot products?", sourceId: "s", id: "u", page: 26,
      where: "p. 26", cite: "Linear algebra", images: [img], practice, answers: { images: [img], where: "p. A10" } };
    const page = (part: BookPart) => referencePage({ ...context, book: { parts: new Map([["C1", [part]]]), pages: new Map(), rest: [] } });
    const result = page(p);
    expect(result.html).toContain("<summary>Printed answers for 19, 20(a)</summary>");
    expect(result.html).toContain('<details class="derivation"><summary>AI solution for 20(b)</summary>');
    expect(result.sections[0].semantic.text).toContain("AI derivation");
    expect(result.solutions).toEqual({});
    for (const change of [{ answers: undefined }, { answers: { images: ["invalid"], where: "A10" } },
      { practice: undefined }, { practice: { ...practice, derived: [] } }, { images: [img, ""] }])
      expect(page({ ...p, ...change }).html).not.toContain(p.title);
  });

  it("repairs a tutorial once after pairing, reuses its review and checks changed givens again", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "practice-"));
    const agent = vi.fn<AgentTask>(async task => task.phase === "write"
      ? { parts: { p1: [{id:"(b)", text:"Counting one more than two gives three."}] } }
      : { parts: { p1: { exercises: ["(a)", "(b)"], accept: ["(b)"] } }, reject: [] });
    const run = (u: PageUnit, cacheOnly = false) => courseAnswers({ units: [u,u], cacheDir, saved: keptWriting(), cacheOnly, label: "W1", agent, warn: () => {} });
    const fills = await run(unit);
    expect(agent.mock.calls.map(([t]) => t.phase)).toEqual(["write", "check"]);
    expect(JSON.parse(String(agent.mock.calls[0][0].files["practice.json"]))[0].missing).toEqual(["(b)"]);
    expect(await run(unit, true)).toEqual(fills);
    expect((await run({...unit, quote: unit.quote + " Give reasons."}, true)).size).toBe(0);
    expect((await run({...unit, solution: "(a) 2 (b) 3"})).size).toBe(0);
    expect(agent).toHaveBeenCalledTimes(2);
    const ctx = { ...context, units: new Map([["C1", [unit]]]), practiceAnswers: fills };
    for (const { html } of [referencePage(ctx), overviewPage(ctx)]) {
      expect(html).toContain("AI solution for (b)");
      expect(html).toContain("(a) 2");
      expect(html).toContain("Counting one more");
    }
    expect(referencePage(ctx).solutions).toEqual({});
    expect(unit.solution).toBe("(a) 2");
  });

  it("keeps a failed original in sources, out of practice, interleaving and grading", () => {
    const ctx = { ...context, units: new Map([["C1",[unit]]]), practiceAnswers: new Map<string, PracticeAnswers>(),
      extras: { buildsOn: [], interleave: [unit], pastPapers: [], practice: { C1: [{ unit, via: "concept" as const }] } } };
    const { html, solutions } = referencePage(ctx);
    expect(html).toContain("More from your sources");
    expect(html).toContain(unit.quote);
    expect(html).not.toMatch(/class="problem"|Practice from across|From earlier weeks|Can you do these/);
    expect(solutions).toEqual({});
  });

  it("requests a second look at missing answers and never displays an empty fold on a cache hit", () => {
    const q = unit.quote, text = unit.solution!, cite = ["u"];
    const section = { concept: "C1", problems: [], body: [{ t: "say" as const, origin: "generated" as const, question: q, text, cite }],
      recall: [{q:"What now?", text:"See the answer key.", cite}], prequestion: {q, text, cite} };
    const faults = sectionFaults({ ...section, recall:[{q:"What now?"}] }, section, { dropped:[], pictures:false });
    expect(faults.join(" ")).toMatch(/body block 0.*recall.*prequestion/);
    const ctx = { ...context, writing:{composed:new Map([["C1",section]]), rest:new Map(), alsoIn:new Map(), week:{}} };
    for (const { html } of [referencePage(ctx), overviewPage(ctx)])
      expect(html).not.toMatch(/What now|Find 1\+2|Check your guess|Check yourself/);
  });

  it("does not count empty parts, references, fenced programs or formula arguments as answers", () => {
    expect(hasAnswer(unit.quote, "(a) 2 (b)")).toBe(false);
    expect(hasAnswer(unit.quote, "(a) 2 (b) ...")).toBe(false);
    expect(hasAnswer("Find x.", "See the textbook.")).toBe(false);
    expect(hasAnswer("a. Find x.\nb. Find y.", "a. x = 2")).toBe(false);
    expect(hasAnswer("19(a) Find x. 20(a) Find y.", "19(a) x = 2")).toBe(false);
    expect(hasAnswer("1. Find x.\n2. Find y.", "1. x = 2\n2. y = 3")).toBe(true);
    expect(textCoverage("Use \\(f(a) + g(b)\\) with\n~~~\n(a) (b)\n~~~", "Yes.").exercises).toEqual(["1"]);
  });

  it("sends a repaired recall answer for review and drops the pair if the reviewer rejects it", async () => {
    const agent = vi.fn<AgentTask>(async task => {
      if (task.phase === "check") {
        const { claims } = JSON.parse(String(task.files["claims.json"]));
        return { reject: [{ key: claims[0].key, why: "Incorrect sum." }] };
      }
      if (task.phase !== "write") return {};
      const cite = ["s1"];
      if (task.files["draft.json"]) return { C1: { replaceRecall: true, recall: [{ q: unit.quote, a: "(a) 2 (b) 4", cite }] } };
      return { C1: { body: [{ t: "say", text: "Add the numbers.", cite }], recall: [{ q: unit.quote, a: "(a) 2", cite }] } };
    });
    const result = await writeWeek({ concepts: [topic], tree: context.tree, teaching: "balanced", agent,
      units: () => [{ ...unit, kind: "passage", quote: "One more than two is three.", solution: undefined }],
      cacheDir: await mkdtemp(join(tmpdir(), "practice-")), progress: () => {}, warnings: [], label: "Week 1" });
    const check = agent.mock.calls.find(([task]) => task.phase === "check")![0];
    expect(JSON.parse(String(check.files["claims.json"])).claims[0].text).toContain("(b) 4");
    expect(result.composed.get("C1")?.recall).toEqual([]);
    expect(result.composed.get("C1")?.report?.rejected[0].why).toBe("Incorrect sum.");
  });
});
