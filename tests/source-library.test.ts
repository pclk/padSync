import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runPipeline, type PipelineSource, type AgentTask } from "../bridge/pipeline";
import {
  indexText,
  mapPassages,
  lectureClips,
  protectedSource,
  protectedText,
  retrieve,
} from "../bridge/source-library";
import { needsReview, writeWeek } from "../bridge/compose";
import { referencePage, type PageUnit } from "../bridge/pages";
import { assignWeeks } from "../bridge/week-assignment";
import { learningSettings, defaultPlan } from "@/lib/source-plan";

const progress = () => {};
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "padsync-library-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});
const topic = { id: "C1", label: "Binary search", week: 1 };
const second = { id: "C2", label: "Insertion sort", week: 2 };
const tree = new Map([
  [topic.id, topic],
  [second.id, second],
]);
const quote = "Binary search halves the remaining interval after each comparison in a sorted array.";
const unit: PageUnit = {
  id: "u",
  kind: "passage",
  concepts: ["C1"],
  quote,
  sourceId: "a",
  sourceClass: "readable",
  sourceName: "notes.pdf",
  sourcePath: "notes.pdf",
  page: 1,
};
const source: PipelineSource = {
  name: "notes.pdf",
  id: "a",
  path: "notes.pdf",
  class: "readable",
  state: "new",
  modifiedAt: 1,
  fingerprint: createHash("sha256").update("file").digest("hex"),
};

it("selects exact concepts, keeps original clip timestamps and falls back on ambiguous textbook coverage", () => {
  expect(learningSettings(defaultPlan)).toEqual({ teaching: "balanced", reservePercent: 0 });
  const pages = [quote, "General search methods", quote.repeat(2)];
  expect(indexText(pages)("binary search", true)).toEqual([2, 0]);
  expect([...mapPassages(pages, [topic], 1)!.keys()]).toEqual([3]);
  expect(mapPassages(pages, [topic, second], 1)).toBeUndefined();
  expect(
    lectureClips(
      ["Logistics", quote, "This interval becomes smaller."],
      [
        [0, 2],
        [85, 91],
        [93, 104],
      ],
      [topic],
      (s) => s,
    ),
  ).toMatchObject([{ t: 85, tEnd: 104, quote: quote + " This interval becomes smaller." }]);
  expect(protectedSource("Past years/Exam_1.pdf")).toBe(true);
  expect(protectedText("Theorem 1. Binary search")).toBe(true);
});

it("uses local filing for unambiguous pages in the assigned week, validates every other file, and reuses the cache", async () => {
  await mkdir(join(root, "T1"));
  await writeFile(join(root, "T1", source.path), "file");
  const request = {
    version: 3,
    course: "T1",
    step: "process",
    weeks: [{ n: 1 }, { n: 2 }],
    concepts: [topic, second],
    teaching: "balanced",
    commentary: false,
    sources: [source],
    sourceWeeks: { a: 1 },
    weekScope: [1, 2],
    pageRanges: { a: "1-2" },
  };
  const agent = vi.fn<AgentTask>(async (task) => {
    expect(JSON.stringify(task.files)).not.toMatch(/Insertion sort|NEVER|halves/);
    return { units: [{ kind: "passage", concepts: ["C2"], quote: "Some other text." }] };
  });
  const deps = {
    root,
    progress,
    agent,
    extract: async () => [quote, "Some other text. This is an ambiguous page of notes.", "NEVER send this page"],
  };
  const result = await runPipeline(request, deps);
  expect(result.failed).toEqual([]);
  expect(result.processed[0].units).toBe(1);
  expect(result.pages.every((p) => p.week === 1)).toBe(true);
  expect(result.pages.some((p) => p.html.includes(quote))).toBe(true);
  await runPipeline(request, deps);
  expect(agent).toHaveBeenCalledTimes(1);
  await runPipeline(
    { ...request, teaching: "faithful" },
    {
      ...deps,
      agent: async (task) => {
        expect(JSON.stringify(task.files)).toContain("halves");
        return { units: [] };
      },
    },
  );
});

it("leaves mixed headings and weak matches for the assignment model", async () => {
  const agent = vi.fn(async () => ({ matches: [{ slot: 0, confidence: "uncertain" }] }));
  const rows = await assignWeeks(
    [source, { ...source, id: "b", fingerprint: "other" }],
    [topic, second],
    [],
    {},
    false,
    async (s) => ({ pages: s === source ? [quote] : [quote, "Insertion sort in the other week."] }),
    { agent, progress },
    true,
    true,
  );
  expect(rows.map((r) => r.week)).toEqual([1, 0]);
  expect(agent).toHaveBeenCalledOnce();
});

it("requires a known concept and local ID, bounds retrieval, and rejects an invalid crop", async () => {
  const inspect = vi.fn(async () => new Uint8Array([1]));
  const ev = { ids: new Map([["s1", unit]]), rest: [] };
  const valid = { tool: "inspect_figure", concept: "C1", id: "s1" };
  const out = await retrieve(
    [{ ...valid, id: "../secret" }, { ...valid, concept: "C2" }, { ...valid, region: [-1, 0, 1, 1] }, valid, valid],
    [{ c: topic, ev }],
    inspect,
  );
  expect(inspect).toHaveBeenCalledOnce();
  expect(out.results).toHaveLength(1);
});

it("writes a small overview in the same call and checks original teaching without putting it in solutions", async () => {
  const unsolved: PageUnit = { ...unit, id: "p", kind: "problem", quote: "How many steps does a search take?" };
  const units = () => [unit, unsolved];
  const stages: string[] = [];
  const agent: AgentTask = async (task) => {
    stages.push(task.phase!);
    if (task.phase === "check") {
      const input = JSON.parse(String(task.files["claims.json"]));
      expect(input.claims.map((c: { origin?: string }) => c.origin)).toContain("derived");
      expect(input.claims.map((c: { origin?: string }) => c.origin)).toContain("generated");
      expect(JSON.stringify(input.claims)).not.toContain("Try it.");
      return { reject: [{ key: "C1/body/4", why: "Invented fact." }] };
    }
    if (!task.files["details.json"]) return { requests: [{ concept: "C1", id: "s1", tool: "read_pages" }] };
    expect(task.files["details.json"]).toContain("halves");
    return {
      C1: {
        body: [
          { t: "show", id: "s1" },
          { t: "say", text: "Try it.", cite: ["s1"] },
          { t: "say", origin: "generated", text: "Consider a sorted list of eight words.", cite: ["s1"] },
          { t: "say", origin: "derived", text: "Three halvings reduce eight candidates to one.", cite: ["p1", "s1"] },
          { t: "say", origin: "derived", text: "Never true.", cite: ["p1"] },
          { t: "say", origin: "derived", text: "Unknown source.", cite: ["p1", "s99"] },
        ],
        preview: { text: "Search sorted arrays and count the steps.", cite: ["s1", "p1"] },
        recall: [{ q: "How many?", a: "An unsupported answer", cite: ["p1"] }],
      },
      week: { summary: { text: "Halve the interval.", cite: ["C1"] } },
      missing: [{ concept: "C1", reason: "No official key." }],
    };
  };
  const warnings: string[] = [];
  const options = {
    concepts: [topic],
    tree,
    units,
    agent,
    cacheDir: root,
    progress,
    warnings,
    label: "w",
    teaching: "balanced" as const,
  };
  const writing = await writeWeek(options);
  const page = referencePage({
    ...options,
    writing,
    course: "T1",
    week: 1,
    byId: new Map(units().map((u) => [u.id, u])),
    units: new Map([["C1", units()]]),
  });
  expect(stages).toEqual(["write", "write", "check"]);
  expect(writing.composed.get("C1")?.preview?.cite).toEqual(["u", "p"]);
  expect(writing.composed.get("C1")?.recall).toEqual([]);
  expect(page.html).toContain("AI example");
  expect(page.html).toContain("AI derivation");
  expect(page.html).not.toMatch(/Never true|Unknown source/);
  expect(page.solutions).toEqual({});
  expect(warnings.join(" ")).toContain("No official key");
  expect(writing.week.summary?.text).toContain("Halve");
  await writeWeek(options);
  expect(stages).toHaveLength(3);
  expect(needsReview({ key: "a", text: "Try it.", origin: "generated", cites: [{ source: "s", text: quote }] })).toBe(
    true,
  );
});

it("keeps an independent check on derived maths and drops symbolic contradictions", async () => {
  const question: PageUnit = { ...unit, kind: "problem", quote: "Given y = x, find the derivative." };
  const writing = await writeWeek({
    teaching: "learning",
    concepts: [topic],
    tree,
    units: () => [question],
    cacheDir: root,
    progress,
    warnings: [],
    label: "w",
    ink: async <T>() => [{ check: "mismatch" }] as T,
    agent: async (task) =>
      task.phase === "check"
        ? { reject: [] }
        : { C1: { body: [{ t: "say", origin: "derived", text: "\\(y'=2\\)", cite: ["p1"] }] } },
  });
  expect(writing.composed.get("C1")?.body).toEqual([]);
  expect(writing.composed.get("C1")?.report?.rejected[0].why).toContain("symbolic");
});
