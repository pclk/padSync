import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { runPipeline, type AgentTask, type Concept, type PipelineRequest } from "../bridge/pipeline";
import { applyWeekTopics, topicProblems, weekScope } from "../bridge/topics";

// A week worked out again from its files (bridge/topics.ts): the model chooses the topics, code gives
// the ids and checks that every slide has one.

const TREE: Concept[] = [
  { id: "C1", label: "Vectors" },
  { id: "C1.1", label: "Notion of a vector", parent: "C1" },
  { id: "C1.2", label: "What is linear algebra?", parent: "C1", week: 1, related: ["C2.1.1"] },
  { id: "C2", label: "Introduction to MATLAB", week: 1 },
  { id: "C2.1", label: "The desktop", parent: "C2" },
  { id: "C2.1.1", label: "Current folder", parent: "C2.1" },
  { id: "C2.2", label: "Variables", parent: "C2" },
  { id: "C3", label: "Linear systems", week: 2, related: ["C1.2"] },
  { id: "C3.1", label: "Intersections of lines", parent: "C3" },
];
const weeks: Record<string, number> = { C1: 0, "C1.1": 0, "C1.2": 1, C2: 1, "C2.1": 1, "C2.1.1": 1, "C2.2": 1, C3: 2, "C3.1": 2 };
const weekOf = (id: string) => weeks[id] ?? 0;

describe("a week's topics", () => {
  const scope = weekScope(TREE, 1, weekOf, new Set());

  it("takes only known earlier topics as new prerequisites", () => {
    const answer = {topics:[{label:"Inverses",group:"Matrices",buildsOn:["C1.2","C1.2","C999","C3.1"]}]};
    const result = applyWeekTopics(answer,TREE,weekScope(TREE,2,weekOf,new Set()),2,[],new Set(["C1.2"]));
    expect(result.concepts.find(c=>c.label==="Inverses")?.related).toEqual(["C1.2"]);
  });

  it("may change the week's own topics and the undated ones beside them, never another week's", () => {
    expect(scope.map((c) => c.id)).toEqual(["C1", "C1.1", "C1.2", "C2", "C2.1", "C2.1.1", "C2.2"]);
    // An undated group the week's files were never filed under is left alone.
    const loose = [...TREE, { id: "C4", label: "Determinants" }];
    expect(weekScope(loose, 1, weekOf, new Set()).some((c) => c.id === "C4")).toBe(false);
    expect(weekScope(loose, 1, weekOf, new Set(["C4"])).some((c) => c.id === "C4")).toBe(true);
  });

  const answer = { topics: [
    { label: "Vectors as arrows", group: "C1", from: ["C1.1", "C1.2"], covers: "slides 2–6" },
    { label: "Dot product", group: "C1", from: [] },
    { label: "Desktop and variables", group: "C2", from: ["C2.1", "C2.1.1", "C2.2", "C3.1", "C9"] },
  ] };

  it("gives new ids never used before, keeps the groups and says where every old topic went", () => {
    const { concepts, reorganised, added } = applyWeekTopics(answer, TREE, scope, 1, ["C1.7"]);
    expect(added).toEqual(["C1.8", "C1.9", "C2.3"]);
    expect(reorganised.replaced).toEqual({ "C1.1": ["C1.8"], "C1.2": ["C1.8"], "C2.1": ["C2.3"], "C2.1.1": ["C2.3"], "C2.2": ["C2.3"] });
    expect(concepts.map((c) => c.id).sort()).toEqual(["C1", "C1.8", "C1.9", "C2", "C2.3", "C3", "C3.1"]);
    // The other week is untouched, but for links to topics that moved.
    expect(concepts.find((c) => c.id === "C3")).toEqual({ id: "C3", label: "Linear systems", week: 2, related: ["C1.8"] });
    expect(concepts.find((c) => c.id === "C1.8")).toMatchObject({ parent: "C1", week: 1, related: ["C2.3"] });
  });

  it("keeps an id only for the same topic, in teaching order", () => {
    const same = applyWeekTopics({ topics: [
      { label: "Notion of a vector", group: "C1", from: ["C1.1"], same: true },
      { label: "Components", group: "C1", from: ["C1.2"] },
      { label: "The desktop", group: "C2", from: ["C2.1"] },
    ] }, TREE, scope, 1);
    expect(same.reorganised.topics.map((t) => t.id)).toEqual(["C1.1", "C1.3", "C2.1"]);
    expect(same.reorganised.replaced["C1.1"]).toBeUndefined();
    // Variables, taken over by nobody, goes to a topic of its own group.
    expect(same.reorganised.replaced["C2.2"]).toEqual(["C2.1"]);
    const turned = applyWeekTopics({ topics: [
      { label: "Variables", group: "C2", from: ["C2.2"], same: true },
      { label: "The desktop", group: "C2", from: ["C2.1"], same: true },
    ] }, TREE, scope, 1);
    // The desktop now comes second, so its old smaller number would sort it first.
    expect(turned.reorganised.topics.map((t) => t.id)).toEqual(["C2.2", "C2.3"]);
  });

  it("never cuts topics off the end, and refuses an answer with none", () => {
    const many = Array.from({ length: 18 }, (_, i) => ({ label: `Topic ${i + 1}`, group: "C1", from: [] }));
    expect(applyWeekTopics({ topics: many }, TREE, scope, 1).reorganised.topics).toHaveLength(18);
    expect(() => applyWeekTopics({ topics: [] }, TREE, scope, 1)).toThrow(/No topics/);
    expect(() => applyWeekTopics("nonsense", TREE, scope, 1)).toThrow(/could not be read/);
  });

  it("finds slides no topic teaches, one slide cut into several topics, and far too many topics", () => {
    const decks = [{ key: "A", name: "Chapter 1", pages: 10 }, { key: "B", name: "MATLAB", pages: 6 }];
    expect(topicProblems({ topics: [{ label: "x", slides: { A: "2-10" } }, { label: "y", slides: { B: "1–6" } }], left: { A: "1" } }, decks)).toEqual({ missing: [], slides: 0, thin: [] });
    expect(topicProblems({ topics: [{ label: "x", slides: { A: "1-4, 6-12" } }, { label: "y", slides: { B: "nonsense" } }] }, decks).missing)
      .toEqual(["Chapter 1: slide 5", "MATLAB: slides 1-6"]);
    const cut = topicProblems({ topics: [{ label: "Cauchy", slides: { A: "9" } }, { label: "Triangle", slides: { A: "9" } }, { label: "rest", slides: { A: "1-10", B: "1-6" } }] }, decks);
    expect(cut.thin).toEqual(["Cauchy, Triangle (all from Chapter 1 slide 9)"]);
    const each = Array.from({ length: 10 }, (_, i) => ({ label: `t${i}`, slides: { A: `${i + 1}`, B: "1-6" } }));
    expect(topicProblems({ topics: each }, decks).thin[0]).toContain("at most 6");
  });
});

describe("in the pipeline", () => {
  const sha = (s: string) => createHash("sha256").update(s).digest("hex");
  const more = (title: string) => `${title}\n${`What this slide says about ${title.toLowerCase()} and how it is used. `.repeat(5)}`;
  const SLIDES = ["Chapter 1", "Vectors as arrows", "Dot product", "Angles"].map(more), OTHER = ["Linear systems", "Lines"].map(more);
  const text: Record<string, string[]> = { "week1.pdf": SLIDES, "week2.pdf": OTHER };
  let root: string;
  let calls: { label: string; prompt: string; files: Record<string, unknown> }[];

  const src = (id: string, path: string, over = {}) => ({ id, path, name: path, fingerprint: sha(path), class: "readable" as const, state: "new" as const, modifiedAt: 1, ...over });
  const request = (over: Partial<PipelineRequest>): PipelineRequest => ({ version: 1, course: "LinAlg", step: "concepts", concepts: TREE, weeks: [],
    sources: [src("s1", "week1.pdf"), src("s2", "week2.pdf")], ...over });

  let answers: (outFile: string, n: number, files: Record<string, unknown>) => unknown;
  const agent: AgentTask = async ({ label, files, outFile, prompt }) => {
    calls.push({ label, prompt: prompt("IN"), files });
    return answers(outFile, calls.filter((c) => c.label === label).length, files);
  };
  const run = (over: Partial<PipelineRequest>) => runPipeline(request(over), { root, agent, progress: () => {},
    extract: async (file) => text[file.split("/").at(-1)!] });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "padsync-week-"));
    await mkdir(join(root, "LinAlg"), { recursive: true });
    for (const name of Object.keys(text)) await writeFile(join(root, "LinAlg", name), name);
    calls = [];
  });

  it("creates a new week's topics and both pages in one Process run using just the selected PDFs and pages", async () => {
    const concepts = [{ id: "C1", label: "Geometry", week: 1 }, { id: "C1.1", label: "Points", parent: "C1" }];
    answers = (out, _, files) => {
      if (out === "topics.json") return { topics: [
        { label: "Dot product", group: "Vectors", slides: { A: "1" }, from: ["C1.1"] },
        { label: "Linear systems", group: "Equations", slides: { B: "1-2" } },
      ] };
      const dot = String(files["source.txt"]).includes("Dot product");
      return { units: [{ kind: "passage", concepts: [dot ? "C2.1" : "C3.1"], quote: dot ? SLIDES[2] : OTHER[0] }] };
    };
    const r = await run({ step: "process", teaching: "balanced", commentary: false, concepts,
      sources: [...request({}).sources, src("other", "unticked.pdf")],
      newTopicWeeks: [1, 4, 5], sourceWeeks: { s1: 4, s2: 4, other: 5 }, only: ["s1", "s2"], pageRanges: { s1: "3" },
      planning: { requireAll: true, instructions: "", strategy: "", criteria: [], locked: false, rounds: 0 },
    });
    expect(calls.filter(c => c.files["week.txt"])).toHaveLength(1);
    expect(calls[0].files["week.txt"]).toContain("Dot product");
    expect(calls[0].files["week.txt"]).toContain("Linear systems");
    expect(calls[0].files["week.txt"]).not.toMatch(/Angles|Vectors as arrows|unticked/);
    expect(r.newTopics?.map(c => [c.id, c.week])).toEqual([["C2", 4], ["C2.1", 4], ["C3", 4], ["C3.1", 4]]);
    expect(r.proposal).toBeUndefined();
    expect(r.failed).toEqual([]);
    expect(r.skipped).toEqual([]);
    expect(r.processed.map(p => p.id)).toEqual(["s1", "s2"]);
    expect(r.pages.map(p => p.doc).sort()).toEqual(["linalg/w04/overview", "linalg/w04/reference"]);
    expect(r.warnings.join(" ")).not.toContain("unticked");
  });

  it("works a week out from how every one of its slides begins, and asks again for the slides left out", async () => {
    const first = { topics: [{ label: "Vectors as arrows", group: "C1", from: ["C1.1", "C1.2"], slides: { A: "2" } }], left: { A: "1" } };
    const whole = { topics: [...first.topics, { label: "Dot product and angles", group: "C1", from: [], slides: { A: "3-4" } }], left: { A: "1" } };
    answers = (_, n) => (n === 1 && calls.length === 1 ? first : whole);
    const r = await run({ reorganise: { week: 1, sources: ["s1"] }, assessment: "Finals on paper" });
    expect(calls.map((c) => c.label)).toEqual(["Work out Week 1's topics", "Check Week 1's topics"]);
    expect(calls[0].files["week.txt"]).toContain("4: Angles");
    expect(calls[0].files["week.txt"]).not.toContain("Linear systems");
    expect(calls[0].prompt).toContain("Finals on paper");
    expect(calls[1].prompt).toContain("week1.pdf: slides 3-4");
    expect(r.proposal?.reorganised?.topics.map((t) => t.label)).toEqual(["Vectors as arrows", "Dot product and angles"]);
    expect(r.proposal?.reorganised?.missing).toBeUndefined();
    // Nothing is read or written until the topics are approved.
    expect(r.processed).toEqual([]);
    expect(r.pages).toEqual([]);
  });

  it("says which slides are still in no topic, and keeps the first answer if the second is worse", async () => {
    const first = { topics: [{ label: "Vectors as arrows", group: "C1", from: ["C1.1"], slides: { A: "1-3" } }] };
    answers = () => (calls.length === 1 ? first : { topics: [] });
    const r = await run({ reorganise: { week: 1, sources: ["s1"] } });
    expect(r.proposal?.reorganised?.topics.map((t) => t.label)).toEqual(["Vectors as arrows"]);
    expect(r.proposal?.reorganised?.missing).toEqual(["week1.pdf: slide 4"]);
  });
});
