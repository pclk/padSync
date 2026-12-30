import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { googleEvent, syncCalendar } from "../bridge/calendar";
import { htmlToText, nextLink, pullCanvas, safeName } from "../bridge/canvas";
import { explain, pullPanopto } from "../bridge/panopto";
import { exportRecording } from "../bridge/lectern-export";
import { readable, renderReference, type PageUnit } from "../bridge/pages";
import { VERIFY_RECIPE } from "../bridge/compose";
import { classify } from "../bridge/sources";
import { extractPages, CONCEPTS_RECIPE, TRANSCRIBE_BATCH, checkConcepts, checkEvents, checkUnits, chunkPages, conceptWeek, layOutCode, resultSummary, runGroup, runPipeline, sortConcepts, type AgentTask, type Concept, type PipelineRequest } from "../bridge/pipeline";

// The source pipeline on the Mac (bridge/pipeline.ts, pages.ts, calendar.ts, canvas.ts), with a
// fake agent: the AI picks passages, code checks they are in the file and lays out the pages.

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

const TREE: Concept[] = [
  { id: "C5", label: "Relations", week: 5 },
  { id: "C5.1", label: "Equivalence relations", parent: "C5" },
  { id: "C5.2", label: "Partitions", parent: "C5" },
  { id: "C6", label: "Functions", week: 6 },
];

describe("checkUnits", () => {
  const pages = ["Chapter 8\nLet A be a set and R a relation on A. R is an\nequivalence relation if and only if R is reflexive,\nsymmetric, and transitive.", "A partition of A is a set of non‑empty, pairwise disjoint subsets whose union is A."];
  const ids = new Set(TREE.map((c) => c.id));

  it("keeps quotes that are in the file, finds their page, and drops the rest", () => {
    const { units, dropped } = checkUnits({
      units: [
        { kind: "passage", concepts: ["C5.1"], title: "Def", quote: "R is an equivalence relation if and only if R is reflexive, symmetric, and transitive." },
        // Typographic quotes and hyphens and line breaks don't matter; the page is where it is, not what the AI said.
        { kind: "passage", concepts: ["C5.2", "C5.1", "C99"], page: 7, quote: "A partition of A is a set of non-empty, pairwise\ndisjoint subsets" },
        { kind: "passage", concepts: ["C5.1"], title: "Made up", quote: "An equivalence relation is a relation that is nice." },
        { kind: "problem", concepts: ["C42"], title: "Stray", quote: "Chapter 8" },
        { kind: "problem", concepts: ["C5.2"], title: "Q1", quote: "whose union is A", solution: "Not in the file" },
      ],
    }, pages, ids);
    expect(units.map((u) => [u.title, u.concepts, u.page, u.kind])).toEqual([
      ["Def", ["C5.1"], 1, "passage"],
      [undefined, ["C5.2", "C5.1"], 2, "passage"],
      ["Q1", ["C5.2"], 2, "problem"],
    ]);
    expect(units[2].solution).toBeUndefined();
    expect(dropped).toEqual(["Made up: quote not found in the file", "Stray: no concept from the tree", "Q1: solution not found in the file (problem kept without it)"]);
    // Same text, same id: an edited file keeps the ids of what didn't change.
    expect(checkUnits({ units: [{ concepts: ["C5.1"], quote: "R is an  equivalence relation" }] }, pages, ids).units[0].id).toBe(checkUnits({ units: [{ concepts: ["C5.1"], quote: "R is an equivalence relation" }] }, pages, ids).units[0].id);
  });

  describe("pairs each solution with its own problem", () => {
    const paper = ["Q1. Show that 3 divides 0.\nQ2. Show that 5 divides 10.\nQ3. Show that 7 divides 14.", "Answers\nA1. 0 = 3 x 0.\nA2. 10 = 5 x 2.\nA3. 14 = 7 x 2."];
    const worked = ["Q1. Show that 3 divides 0.\nSolution: 0 = 3 x 0.\nQ2. Show that 5 divides 10.\nSolution: 10 = 5 x 2.\nQ3. Show that 7 divides 14.\nSolution: 14 = 7 x 2."];
    const p = (title: string, quote: string, solution?: string) => ({ kind: "problem", concepts: ["C5.1"], title, quote, ...(solution ? { solution } : {}) });
    const solutions = (units: { title?: string; solution?: string }[]) => Object.fromEntries(units.map((u) => [u.title, u.solution]));

    it("keeps an answer key that follows the questions in order", () => {
      const { units, dropped } = checkUnits({ units: [p("Q1", "Show that 3 divides 0", "0 = 3 x 0"), p("Q2", "Show that 5 divides 10", "10 = 5 x 2"), p("Q3", "Show that 7 divides 14", "14 = 7 x 2")] }, paper, ids);
      // Each answer whole, to the next answer's label.
      expect(solutions(units)).toEqual({ Q1: "0 = 3 x 0.", Q2: "10 = 5 x 2.", Q3: "14 = 7 x 2." });
      expect(dropped).toEqual([]);
    });

    it("drops both solutions of a swapped answer key", () => {
      const { units, dropped } = checkUnits({ units: [p("Q1", "Show that 3 divides 0", "0 = 3 x 0"), p("Q2", "Show that 5 divides 10", "14 = 7 x 2"), p("Q3", "Show that 7 divides 14", "10 = 5 x 2")] }, paper, ids);
      expect(solutions(units)).toEqual({ Q1: "0 = 3 x 0.", Q2: undefined, Q3: undefined });
      expect(dropped).toEqual(["Q2: solutions of Q2 and Q3 are in the wrong order (problem kept without it)", "Q3: solutions of Q2 and Q3 are in the wrong order (problem kept without it)"]);
    });

    it("drops a worked solution printed under a later question", () => {
      const { units, dropped } = checkUnits({ units: [p("Q1", "Show that 3 divides 0", "10 = 5 x 2"), p("Q2", "Show that 5 divides 10"), p("Q3", "Show that 7 divides 14", "14 = 7 x 2")] }, worked, ids);
      expect(solutions(units)).toEqual({ Q1: undefined, Q2: undefined, Q3: "14 = 7 x 2." });
      expect(dropped).toEqual(["Q1: solution is printed under Q2 (problem kept without it)"]);
    });

    it("drops a solution two problems claim, and one printed before its problem", () => {
      const shared = checkUnits({ units: [p("Q2", "Show that 5 divides 10", "14 = 7 x 2"), p("Q3", "Show that 7 divides 14", "14 = 7 x 2")] }, worked, ids);
      expect(solutions(shared.units)).toEqual({ Q2: undefined, Q3: undefined });
      expect(shared.dropped).toEqual(["Q2: same solution as Q3 (problem kept without it)", "Q3: same solution as Q2 (problem kept without it)"]);
      const before = checkUnits({ units: [p("Q3", "Show that 7 divides 14", "0 = 3 x 0")] }, worked, ids);
      expect(before.units[0].solution).toBeUndefined();
      expect(before.dropped).toEqual(["Q3: solution not found after the problem (problem kept without it)"]);
    });
  });

  it("runs a checked solution on to where the next question starts, with its lines", () => {
    const soln = ["Q10.1. Find the tangent plane to f = 4 at (0, 1, 2).\nSolution: S is the level surface f(x, y, z) = 4.\nThen \\nabla f = (1, 2, 3), so the plane is\nx + 2y + 3z = 8.", "Q10.2. Find the normal line.\nSolution: The line is r(t) = (0, 1, 2) + t(1, 2, 3)."];
    const { units } = checkUnits({ units: [
      { kind: "problem", concepts: ["C5.1"], title: "Q10.1", quote: "Find the tangent plane to f = 4 at (0, 1, 2).", solution: "Solution: S is the level surface f(x, y, z) = 4." },
      { kind: "problem", concepts: ["C5.1"], title: "Q10.2", quote: "Find the normal line.", solution: "Solution: The line is" },
    ] }, soln, ids);
    expect(units[0].solution).toBe("Solution: S is the level surface f(x, y, z) = 4.\nThen \\nabla f = (1, 2, 3), so the plane is\nx + 2y + 3z = 8.");
    expect(units[1].solution).toBe("Solution: The line is r(t) = (0, 1, 2) + t(1, 2, 3).");
    // The mark that opens the next one goes with it. One that ends this one's words stays.
    for (const [own, next] of [["so x = 2.", "\n\n**Solution:**"], ["so x = 2.", "\n### **Solution.**"], ["so x = 2.", " **Solution:**"], ["so **x = 2**", " Solution:"]]) {
      const page = `Q1. Find x.\nSolution: Factor it, ${own}${next} Differentiate.`;
      expect(checkUnits({ units: [{ kind: "problem", concepts: ["C5.1"], quote: "Q1. Find x.", solution: "Solution: Factor it," }] }, [page], ids).units[0].solution).toBe(`Solution: Factor it, ${own}`);
    }
  });

  it("keeps a second copy of a passage and its solution with the program code in fences", () => {
    const laid = (deck: string[], code: [number, number][][], ...units: Record<string, unknown>[]) => {
      const made = checkUnits({ units: units.map((u) => ({ concepts: ["C5.1"], ...u })) }, deck, ids).units;
      const quotes = made.map((u) => u.quote);
      layOutCode(made, deck, code);
      expect(made.map((u) => u.quote)).toEqual(quotes);
      return made.map((u) => [u.layout, u.solutionLayout]);
    };
    const has = "boolean has(int x) {\n    for (int a : arr)\n        if (a == x) return true;\n\n    return false;\n}";
    expect(laid(
      ["Loops\nint f() {\n    return 1;\n}", `Search\nThis one looks at each:\n${has}\nIt stops early.\nQ1. Count them.\nint n = 0;\n    n += 1;\nUse \`\`\`n\`\`\`.`],
      [[[1, 3]], [[2, 7], [10, 11]]],
      { quote: "This one looks at each: boolean has(int x) { for (int a : arr) if (a == x) return true; return false; } It stops early." },
      // From inside the program: the shared indent goes, what's left of a cut line stays.
      { quote: "for (int a : arr) if (a == x) return true;" },
      { quote: "(int a : arr) if (a == x) return true;" },
      { kind: "problem", quote: "Q1. Count them.", solution: "int n = 0; n += 1;" },
      { quote: "This one looks at each:" },
    )).toEqual([
      ["This one looks at each:\n\n```\n" + has + "\n```\n\nIt stops early.", undefined],
      ["```\nfor (int a : arr)\n    if (a == x) return true;\n```", undefined],
      ["```\n(int a : arr)\nif (a == x) return true;\n```", undefined],
      [undefined, "```\nint n = 0;\n    n += 1;\n```\n\nUse ```n```."],
      [undefined, undefined],
    ]);
    // Backticks in the code get a longer fence. A passage whose own words would open a fence stays as it was.
    expect(laid(["Markdown writes code as\ns = '```x```'\n```\nand so on."], [[[1, 1]]],
      { quote: "Markdown writes code as s = '```x```'" }, { quote: "s = '```x```' ``` and so on." },
    )).toEqual([["Markdown writes code as\n\n````\ns = '```x```'\n````", undefined], [undefined, undefined]]);
  });

  it("keeps figures only on pages that have one, with their caption if it's on that page", () => {
    const { units, dropped } = checkUnits({ units: [
      { kind: "figure", concepts: ["C5.2"], page: 2, title: "A partition", quote: "A partition of A" },
      { kind: "figure", concepts: ["C5.1"], page: 1, title: "Nothing there" },
      { kind: "figure", concepts: ["C5.2"], page: 2, title: "Same page again" },
      { kind: "figure", concepts: ["C5.2"], page: 3 },
    ] }, pages, ids, undefined, [0, 1]);
    expect(units).toEqual([expect.objectContaining({ kind: "figure", page: 2, quote: "A partition of A", title: "A partition" })]);
    expect(dropped).toEqual(["Nothing there: no figure on page 1", "unit 4: no figure on page 3"]);
  });

  it("keeps dated events only, one per key", () => {
    expect(checkEvents({ events: [
      { key: "midterm", kind: "exam", title: "Midterm", start: "2026-10-04T10:00+08:00", end: "2026-10-04T11:30+08:00" },
      { key: "L08", title: "Lecture 8", start: "next week" },
      { key: "midterm", kind: "party", title: "Midterm (moved)", start: "2026-10-05" },
    ] })).toEqual([{ key: "midterm", kind: "other", title: "Midterm (moved)", start: "2026-10-05" }]);
  });
});

describe("the concept tree", () => {
  it("keeps every approved concept as it was and adds well-formed new ones", () => {
    const r = checkConcepts({
      concepts: [
        { id: "C5", label: "Renamed by the AI", week: 9 },
        { id: "C5.3", label: "Equivalence classes", parent: "C5.1" },
        { id: "C7", label: "Graphs", week: 7 },
        { id: "C7.1", label: "Trees", parent: "C404" },
        { id: "X1", label: "Bad id" },
        { id: "C8", label: "" },
      ],
      weeks: [{ n: 5, from: "2026-09-08", label: "Relations" }, { n: 7, from: "soon" }, { n: 99 }],
    }, TREE, []);
    expect(r.added).toEqual(["C5.3", "C7", "C7.1"]);
    expect(r.concepts.find((c) => c.id === "C5")).toEqual(TREE[0]);
    expect(r.concepts.find((c) => c.id === "C7.1")).toEqual({ id: "C7.1", label: "Trees" });
    expect(r.concepts.map((c) => c.id)).toEqual(["C5", "C5.1", "C5.2", "C5.3", "C6", "C7", "C7.1"]);
    expect(r.weeks).toEqual([{ n: 5, from: "2026-09-08", label: "Relations" }, { n: 7 }]);
  });

  it("sorts by number and inherits weeks from ancestors", () => {
    expect(sortConcepts([{ id: "C10", label: "" }, { id: "C2.1", label: "" }, { id: "C2", label: "" }, { id: "C2.10", label: "" }, { id: "C2.2", label: "" }]).map((c) => c.id)).toEqual(["C2", "C2.1", "C2.2", "C2.10", "C10"]);
    const by = new Map(TREE.map((c) => [c.id, c]));
    expect(conceptWeek("C5.2", by)).toBe(5);
    expect(conceptWeek("C9", by)).toBe(0);
  });

  it("splits long files into parts on page boundaries", () => {
    const parts = chunkPages(["a".repeat(40), "b".repeat(40), "c".repeat(10)], 90);
    expect(parts.map((p) => p.from)).toEqual([1, 2]);
    expect(parts[1].text).toContain("--- page 3 ---");
  });
});

describe("runPipeline", () => {
  let root: string;
  const NOTES = "Week 5 notes\n\nDefinition. A relation R on A is an equivalence relation if it is reflexive, symmetric and transitive.\n\nTheorem. The equivalence classes of R partition A.";
  const EPP = "Epp 8.3\n\nLet A be a set and R a relation on A. R is an equivalence relation if and only if R is reflexive, symmetric, and transitive.";
  const TUT = "Tutorial 5\n\nQ1. Show that congruence mod 3 is an equivalence relation. [4 marks]\n\nAnswer: reflexive since 3 | 0.";
  const ADMIN = "CS1231S schedule\nMidterm: 4 Oct 2026, 10:00-11:30, MPSH 1";

  const sources = (state: PipelineRequest["sources"][number]["state"] = "new"): PipelineRequest["sources"] => [
    { id: "src-notes", path: "Week 5/notes.md", name: "notes.md", fingerprint: sha(NOTES), class: "readable", state, modifiedAt: 1 },
    { id: "src-epp", path: "Textbooks/Epp 8.3.txt", name: "Epp 8.3.txt", fingerprint: sha(EPP), class: "readable", state, modifiedAt: 1 },
    { id: "src-tut", path: "Tutorials/T5.md", name: "T5.md", fingerprint: sha(TUT), class: "problem", state, modifiedAt: 1 },
    { id: "src-admin", path: "Admin/schedule.txt", name: "schedule.txt", fingerprint: sha(ADMIN), class: "admin", state, modifiedAt: 1 },
    { id: "src-video", path: "Recordings/L09.mp4", name: "L09.mp4", fingerprint: sha("video"), class: "video", state, modifiedAt: 1 },
  ];

  // What the AI returns for each file, keyed by a line in the file it was given.
  const answers: Record<string, unknown> = {
    "Week 5 notes": { units: [
      { kind: "passage", concepts: ["C5.1"], title: "Definition", role: "definition", level: "core", quote: "A relation R on A is an equivalence relation if it is reflexive, symmetric and transitive." },
      { kind: "passage", concepts: ["C5.2", "C5.1"], title: "Theorem", role: "theorem", level: "core", quote: "The equivalence classes of R partition A." },
    ] },
    "Epp 8.3": { units: [{ kind: "passage", concepts: ["C5.1"], quote: "R is an equivalence relation if and only if R is reflexive, symmetric, and transitive." }] },
    "Tutorial 5": { units: [{ kind: "problem", concepts: ["C5.1"], title: "T5 Q1", marks: 4, quote: "Show that congruence mod 3 is an equivalence relation.", solution: "reflexive since 3 | 0." }] },
    "CS1231S schedule": { units: [], events: [{ key: "midterm", kind: "exam", title: "CS1231S Midterm", start: "2026-10-04T10:00+08:00", end: "2026-10-04T11:30+08:00", location: "MPSH 1" }] },
  };

  let calls: string[];
  let recipes: Record<string, string | undefined>;
  const agent: AgentTask = async ({ files, outFile, label, recipe }) => {
    calls.push(label);
    recipes[label] = recipe;
    if (outFile === "composed.json") {
      // The writing: find each source's short id by its words, as the model would read them.
      const given = JSON.parse(files["concepts.json"] as string) as { concept: string; sources: { id: string; text: string }[]; problems: { id: string }[] }[];
      const out: Record<string, unknown> = {};
      for (const c of given) {
        const id = (words: string) => c.sources.find((x) => x.text.includes(words))?.id ?? "s99";
        out[c.concept] = c.concept === "C5.1"
          ? {
              body: [
                { t: "say", text: "An equivalence relation bundles three properties.", cite: [id("reflexive, symmetric and transitive")] },
                { t: "say", text: "Every relation is an equivalence relation.", cite: [id("reflexive, symmetric and transitive")] },
                { t: "say", text: "Made up and uncited." },
                { t: "compare", ids: [id("reflexive, symmetric and transitive"), id("if and only if")], text: "The notes say if; Epp says if and only if.", cite: [id("reflexive, symmetric and transitive"), id("if and only if")] },
                { t: "show", id: "s42" },
              ],
              recall: [{ q: "Name the three properties.", a: "Reflexive, symmetric, transitive.", cite: [id("if and only if")] }],
              problems: c.problems.map((p) => p.id),
              preview: { text: "Some relations behave like equality.", cite: [id("if and only if")] },
              prequestion: { q: "Is 'same birthday as' an equivalence relation?", a: "Yes: it is reflexive, symmetric and transitive.", cite: [id("if and only if")] },
              watch: { text: "Watch for all three properties being needed.", cite: [id("reflexive, symmetric and transitive")] },
            }
          : { body: [{ t: "show", id: id("partition A") }], recall: [], problems: [], preview: { text: "Classes split a set.", cite: [id("partition A")] } };
      }
      return out;
    }
    if (outFile === "for-you.json") {
      const given = JSON.parse(files["for-you.json"] as string) as { concept: string; sources: { id: string; text: string }[] }[];
      const out: Record<string, unknown> = {};
      for (const c of given) {
        const id = (words: string) => c.sources.find((x) => x.text.includes(words))?.id ?? "s99";
        if (c.concept === "C5.1") out[c.concept] = {
          body: [
            { t: "show", id: id("if and only if"), why: "answers: why all three are needed" },
            { t: "say", text: "Symmetry alone makes an equivalence relation.", cite: [id("if and only if")] },
            { t: "pitfall", text: "It's easy to think one property is enough, but all three are needed.", cite: [id("if and only if")] },
          ],
          recall: [{ q: "Which three properties?", a: "Reflexive, symmetric and transitive.", cite: [id("if and only if")] }],
        };
      }
      return out;
    }
    if (outFile === "week.json") return { summary: { text: "This week is about relations that behave like equality, and the classes they make.", cite: ["C5.1", "C5.2"] }, oneIdea: { text: "Equivalence relations and partitions are two views of one thing.", cite: ["C5.1", "C5.2", "C9"] } };
    if (outFile === "verdict.json") {
      const { claims } = JSON.parse(String(files["claims.json"]));
      const key = "C5.1/body/1";
      return { reject: claims.some((c: {key: string}) => c.key === key) ? [{ key, why: "Not every relation is." }] : [] };
    }
    if (outFile === "concepts.json") return { concepts: [...TREE, { id: "C5.3", label: "Equivalence classes", parent: "C5" }], weeks: [{ n: 5, label: "Relations" }] };
    const source = files["source.txt"];
    const key = Object.keys(answers).find((k) => typeof source === "string" && source.includes(k));
    return answers[key!];
  };
  const extract = async (file: string) => [await readFile(file, "utf8")];
  const request = (over: Partial<PipelineRequest> = {}): PipelineRequest => ({ version: 1, course: "CS1231S", step: "process", concepts: TREE, weeks: [{ n: 5, label: "Relations" }], sources: sources(), ...over });

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "padsync-pipeline-"));
    const course = join(root, "CS1231S");
    for (const [path, text] of [["Week 5/notes.md", NOTES], ["Textbooks/Epp 8.3.txt", EPP], ["Tutorials/T5.md", TUT], ["Admin/schedule.txt", ADMIN], ["Recordings/L09.mp4", "video"]]) {
      await mkdir(join(course, path, ".."), { recursive: true });
      await writeFile(join(course, path), text);
    }
    calls = [];
    recipes = {};
  });

  it("plans before extraction and retrieves only approved same-week supplements for specific gaps", async () => {
    const files = sources();
    const sourceWeeks = Object.fromEntries(files.map(s => [s.id,s.class === "video" ? 6 : 5]));
    const planning = { instructions:"Use tutorials for practice", criteria:[], strategy:"", rounds:1 };
    const seen:string[]=[];
    let rounds = 0;
    const model: AgentTask = async task => {
      if (task.phase === "plan") {
        const input = JSON.parse(String(task.files["inventory.json"]));
        expect(input.candidates).toHaveLength(3);
        expect(input.topics.some((t:Concept)=>t.id==="C6")).toBe(false);
        expect(JSON.stringify(input)).not.toContain("L09");
        return {strategy:"Prefer the lecture",criteria:["Proof","Practice"],files:[
          {slot:0,use:"read",reason:"Main lecture"},{slot:1,use:"skip",reason:"Duplicate"},
          {slot:2,use:"reserve",reason:"Tutorial problems"},{slot:99,use:"read"},
        ]};
      }
      if (task.phase === "coverage") {
        const summary = JSON.parse(String(task.files["coverage.json"]));
        expect(summary.evidence.length).toBeGreaterThan(0);
        if (rounds++===0) {
          expect(summary.reserve.map((r:{slot:number})=>r.slot)).toEqual([2]);
          return {gaps:[{topic:"C5.1",missing:"problem"}],retrieve:[
            {topic:"C5.1",slot:99},{topic:"C5.1",slot:1},{topic:"C6",slot:2},{topic:"C5.1",slot:2}
          ]};
        }
        expect(summary.reserve).toEqual([]);
        return {gaps:[],retrieve:[],reason:"Enough evidence"};
      }
      return agent(task);
    };
    const deps = { root, agent:model, progress:()=>{}, extract:async(file:string)=>{seen.push(file);return extract(file);} };
    const base = request({version:3, commentary:false, weekScope:[5], sourceWeeks, planning, roles:{},
      only:files.filter(s=>s.class!=="admin").map(s=>s.id) });
    const plan = await runPipeline({...base,step:"plan"},deps);
    expect(plan.pages).toEqual([]);
    expect(seen).toEqual([]);
    expect(plan.sourcePlan?.files.map(d=>d.use)).toEqual(["read","skip","reserve"]);
    const approved = {...planning,approved:plan.sourcePlan};
    await expect(runPipeline({...base,planning:approved,only:["src-notes"]},deps)).rejects.toThrow("selection changed");
    const got = await runPipeline({...base,planning:approved},deps);
    expect(got.processed.map(s=>s.id)).toEqual(["src-notes","src-tut"]);
    expect(got.skipped.map(s=>s.id)).toEqual(["src-epp"]);
    expect(got.coverage).toEqual({rounds:1,added:["src-tut"],gaps:[],reason:"Enough evidence"});
    expect(seen).toHaveLength(2);
    expect(got.pages.every(p=>p.week===5)).toBe(true);
    const stop = await runPipeline({...base,planning:{...planning,rounds:0}}, {...deps,agent:async task=>
      task.phase==="coverage" ? {gaps:[],retrieve:[{slot:2,topic:"C5.1"}]} : model(task)});
    expect(stop.processed.map(s=>s.id)).toEqual(["src-notes"]);
  });

  it("requires disjoint and quote-backed PDF segments and escalates rejected selections only once", async () => {
    const path = "mixed.pdf";
    await writeFile(join(root,"CS1231S",path),"mixed");
    const src = {...sources()[0],path,fingerprint:sha("mixed")};
    const segments = [{from:1,to:2,page:1,topic:"C5.1",quote:"equivalence relation"},
      {from:3,to:4,page:3,topic:"C6",quote:"A function assigns"}];
    const run = (parts:typeof segments) => runPipeline(request({version:3,step:"assign",segment:true,sources:[src]}),{
      root, progress:()=>{},extract:async()=>[EPP,EPP,"A function assigns a unique value to each element", "Functions"],
      agent:async()=>({matches:[{slot:0,confidence:"high",segments:parts}]}),
    });
    expect((await run(segments)).assignments?.[0].segments).toMatchObject([{from:1,to:2,week:5},{from:3,to:4,week:6}]);
    for (const patch of [{from:2},{from:4},{quote:"invalid quote"},{page:1}])
      expect((await run([segments[0],{...segments[1],...patch}])).assignments?.[0].week).toBe(0);
    const tries:boolean[]=[];
    const r = await runPipeline(request({version:3,roles:{},escalate:true,commentary:false,sources:[sources()[0]]}),{
      root,progress:()=>{},extract,agent:async task=>{
        tries.push(!!task.escalate);
        return task.escalate ? agent(task) : {units:[{kind:"passage",concepts:["C5.1"],quote:"forged evidence"}]};
      },
    });
    expect(tries).toEqual([false,true]);
    expect(r.processed[0].units).toBeGreaterThan(0);
  });

  it("only expands a long sample to page boundaries once, for a possible multi-week split", async () => {
    const files = await Promise.all(["mixed.pdf", "old exam.pdf"].map(async path => {
      await writeFile(join(root, "CS1231S", path), path);
      return {...sources()[0], id: path, path, fingerprint: sha(path)};
    }));
    const model = vi.fn<AgentTask>(async task => {
      const batch = JSON.parse(String(task.files["samples.json"]));
      if (batch.length === 2) {
        for (const item of batch) {
          expect(item.canSplit).toBe(true);
          expect(item.excerpts).toHaveLength(4);
        }
        return {matches: [{slot: 0, confidence: "split"}, {slot: 1, confidence: "uncertain"}]};
      }
      expect(batch).toMatchObject([{slot: 0, split: true}]);
      expect(batch[0].excerpts).toHaveLength(60);
      return {matches: [{slot: 0, confidence: "high", segments: [
        {from: 1, to: 30, topic: "C5", page: 1, quote: "equivalence relation"},
        {from: 31, to: 60, topic: "C6", page: 32, quote: "A function assigns"},
      ]}]};
    });
    const read = vi.fn(async () => Array.from({length: 60}, (_, i) => i < 30 ? EPP : "A function assigns one value to each element"));
    const result = await runPipeline(request({step: "assign", segment: true, sources: files}), {
      root, progress: () => {}, agent: model, extract: read,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(model).toHaveBeenCalledTimes(2);
    expect(result.assignments).toMatchObject([{week: 5, segments: [{week: 5}, {week: 6}]}, {week: 0}]);
  });

  it("matches tutorial pairs and lecture titles to the uploaded timetable, sampling only unresolved files", async () => {
    const schedule = [
      "Lecture Plan:", "Week", "Date", "Lecture Topics", "CA",
      "3", "24/8 - 28/8", "Lecture 4: Methods of Proofs", "Tutorial #1",
      "4", "31/8 - 4/9", "Lecture 6: Relations", "Tutorial #2",
      "5", "7/9 - 11/9", "Lecture 6: Partial Orders", "Tutorial #3",
      "6", "14/9 - 18/9", "Lecture 7: Functions", "Assignment #1 (on Tut1-3) due: 14 Sep",
      "11", "26/10 - 30/10", "Graphs", "13", "9/11 - 13/11", "Revision", "Tutorial #11",
      "Lecture Schedule:", "unrelated venue information ".repeat(5000),
    ].join("\n");
    const paths = ["Admin/Schedule.md", "Tutorials/tut01qns.pdf", "Tutorials/tut01ans_post.pdf", "tut11qns.pdf",
      "assign1_26s1_ans_post.pdf", "Lecture12_Graphs_full.pdf", "Lecture06_Relations_full.pdf", "handout.pdf", "tut03.pdf"];
    const files = await Promise.all(paths.map(async (path, i) => {
      const content = i === 0 ? schedule : i === 7 ? "Tutorial #2: practice on proof techniques" : "Body of the lecture or handout " + path;
      await writeFile(join(root, "CS1231S", path), content);
      return { ...sources()[0], id: String(i), path, name: path.split("/").pop()!, fingerprint: sha(content),
        class: i === 0 ? "admin" as const : "readable" as const, state: i === 0 || i === 4 ? "processed" as const : "new" as const };
    }));
    const checked = vi.fn(extract);
    const model = vi.fn<AgentTask>(async task => {
      expect(task.phase).toBe("assign");
      if (task.files["names.json"]) {
        expect(JSON.stringify(task.files)).not.toContain("Body of");
        expect(JSON.stringify(task.files)).not.toContain("unrelated venue");
        const rows = JSON.parse(String(task.files["schedule.json"])) as [number, number, string][];
        const names = JSON.parse(String(task.files["names.json"])) as [number, string, number[]][];
        // Lecture 6 crosses two weeks. A selected page can't rely on a whole-file title.
        expect(names.map(n => n[1])).toEqual(paths.slice(1, 6));
        expect(names.map(n => rows[n[2][0]][1])).toEqual([3, 3, 13, 6, 11]);
        return { matches: names.map(([slot, , refs]) => [slot, refs[0]]) };
      }
      const samples = JSON.parse(String(task.files["samples.json"]));
      expect(samples.map((s: {name:string}) => s.name)).toEqual(paths.slice(6));
      expect(samples[1].schedule).toMatchObject([{week: 4}]);
      return {matches: [
        {slot: 0, confidence: "uncertain"},
        {slot: 1, confidence: "high", session: true, page: 1, quote: "Tutorial #2"},
        {slot: 2, confidence: "high", session: true, page: 1, quote: "Tutorial #3"},
      ]};
    });
    const result = await runPipeline(request({step: "assign", sources: files, only: files.slice(1).map(s => s.id),
      weeks: [3, 4, 5, 6, 11, 13].map(n => ({n})), segment: true, pageRanges: {"8": "1"}}),
      {root, progress: () => {}, agent: model, extract: checked});
    expect(model).toHaveBeenCalledTimes(2);
    expect(checked.mock.calls.map(([f]) => f.slice(join(root, "CS1231S").length + 1))).toEqual([paths[0], ...paths.slice(6)]);
    expect(result.assignments?.map(m => m.week)).toEqual([3, 3, 13, 6, 11, 0, 4, 0]);
    expect(result.assignments?.[0].basis).toContain("Schedule.md");
    expect(result).toMatchObject({processed: [], pages: [], touched: []});
  });

  it("rejects duplicate, unrelated and invented schedule references and honours the actual week dates", async () => {
    const text = "Quiz 1 | 2026-10-02\nQuiz 2 | 2026-10-09\nQuiz 3 | 2026-10-10";
    await writeFile(join(root, "CS1231S", "Admin/schedule.txt"), text);
    const files = [1, 2, 3, 4].map(n => ({...sources()[0], id: String(n), path: "Quiz" + n + ".pdf"}));
    const r = await runPipeline(request({step: "assign", sources: [{...sources()[3], fingerprint: sha(text)}, ...files],
      weeks: [{n: 7, from: "2026-09-28"}, {n: 8, from: "2026-10-05"}]}), {
      root, progress: () => {}, extract, agent: async ({files}) => {
        const names = JSON.parse(String(files["names.json"]));
        const ref = names[0][2][0];
        return {matches: [[0, ref], [1, ref], [2, 999], [3, ref], [3, ref]]};
      },
    });
    expect(r.assignments?.map(m => m.week)).toEqual([7, 0, 0, 0]);
  });

  it("matches sampled chapters to inherited syllabus weeks without maths, speech or page writes", async () => {
    const docs = await Promise.all(["chapter", "ambiguous", "scan", "wrong", "duplicate", "unknown"].map(async id => {
      const path = "Textbooks/" + id + ".pdf";
      await writeFile(join(root, "CS1231S", path), id);
      return { ...sources()[0], id, path, name: id + ".pdf", fingerprint: sha(id) };
    }));
    const speech = vi.fn(), pictures = vi.fn(), calendar = vi.fn();
    const model = vi.fn<AgentTask>(async task => {
      expect(task.phase).toBe("assign");
      expect(Object.keys(task.files)).toEqual(["syllabus.json", "samples.json"]);
      expect(JSON.parse(String(task.files["syllabus.json"])).topics).toContainEqual(["C5.1", 5, "Equivalence relations"]);
      const samples = JSON.parse(String(task.files["samples.json"]));
      expect(samples).toHaveLength(5);
      expect(samples[0].excerpts.map((e: {page: number}) => e.page)).toEqual([2, 2, 2]);
      expect(samples[0].excerpts.map((e: {text: string}) => e.text).join("").length).toBeLessThanOrEqual(1440);
      const high = { slot: 0, topic: "C5.1", week: 6, confidence: "high", page: 2, quote: "equivalence relation" };
      return { matches: [
        high, { ...high, slot: 1, confidence: "uncertain" },
        { ...high, slot: 2, quote: "a hallucinated theorem" },
        { ...high, slot: 3 }, { ...high, slot: 3, topic: "C6" },
        { ...high, slot: 4, topic: "C12" },
      ] };
    });
    const r = await runPipeline(request({ step: "assign", version: 2, holdScans: true,
      sources: [...docs, { ...docs[0], id: "copy" }, ...sources().slice(3)],
      pageRanges: { chapter: "2", copy: "2" },
    }), {
      root, agent: model, progress: () => {}, pdfPages: pictures, transcribe: speech, calendar,
      extract: async file => ({ pages: ["another week", EPP.repeat(100), "unrelated ending"],
        ocr: file.endsWith("scan.pdf") ? [1,2] : [] }),
    });
    expect(r.assignments?.filter(a => a.week)).toEqual(["chapter","copy"].map(id => ({
      id, fingerprint: docs[0].fingerprint, week: 5, page: 2, pages: "2", topic: "C5.1",
    })));
    expect(r.assignments?.find(a => a.id === "scan")?.reason).toMatch(/scanned/);
    expect(r.assignments?.find(a => a.id === "src-video")?.reason).toMatch(/transcript/);
    expect(r.assignments).toHaveLength(8);
    expect(resultSummary(r, new Map())).toMatch(/2 files.*6 need review/);
    expect(r).toMatchObject({ processed: [], failed: [], pages: [], touched: [], deferredWeeks: [] });
    expect(model).toHaveBeenCalledTimes(1);
    for (const fn of [pictures, speech, calendar]) expect(fn).not.toHaveBeenCalled();
  });

  it("holds a scan before mapping it and rejects empty input without spending model calls", async () => {
    const docs = await Promise.all(["scan", "empty", "clean"].map(async id => {
      const path = "Textbooks/" + id + ".pdf";
      await writeFile(join(root, "CS1231S", path), id);
      return { ...sources()[0], id, path, name: id + ".pdf", fingerprint: sha(id) };
    }));
    const model = vi.fn<AgentTask>(async () => answers["Week 5 notes"]);
    const r = await runPipeline(request({ sources: docs, holdScans: true, commentary: false }), {
      root, agent: model, progress: () => {},
      extract: async file => file.endsWith("empty.pdf") ? Array(100).fill(" \n")
        : file.endsWith("scan.pdf") ? { pages: Array(80).fill(NOTES), ocr: Array.from({ length: 40 }, (_, i) => i + 1) }
        : { pages: [NOTES, EPP, TUT], ocr: [2] },
    });
    expect(r.skipped).toEqual([{ id: "scan", reason: expect.stringContaining("40 of 80") }]);
    expect(r.failed).toEqual([{ id: "empty", error: expect.stringContaining("searchable PDF") }]);
    expect(r.processed.map(x => x.id)).toEqual(["clean"]);
    expect(model.mock.calls.map(([t]) => t.source?.id)).toEqual(["clean"]);
  });

  it("filters before reading, even if a broad picker includes later PDFs, decks or recordings", async () => {
    const src = { ...sources()[0], path:"Week 5/notes.pdf", name:"notes.pdf" };
    const later = { ...src, id:"later", path:"Week 6/later.pdf" };
    await writeFile(join(root, "CS1231S", src.path), NOTES);
    const all = [src, later, sources()[4], {...later, id:"slides",path:"future.pptx"}];
    const pages = [NOTES, "Compute the definite integral ∫ x dx over today's interval.", "SECRET WEEK SIX ∫ x dx should never be read or verified."];
    const extract = vi.fn(async () => ({pages, figures:[0,0,1]}));
    const transcribe = vi.fn();
    const pdfPages = vi.fn(async (_:string, ns:number[]) => Object.fromEntries(ns.map(n=>["page-"+n+".jpg",new Uint8Array([n])])));
    const seen:string[] = [];
    const run = (over: Partial<PipelineRequest> = {}) => runPipeline(request({ sources:all,
      only: all.map(s=>s.id), reusePending:true, commentary:false, weekScope:[5],
      sourceWeeks:{[src.id]:5,later:6,"src-video":6}, pageRanges:{[src.id]:"2"}, ...over }), {
      root, progress:()=>{}, extract, transcribe, pdfPages,
      agent: async task => {
        seen.push(JSON.stringify(task.files));
        if (task.phase === "maths") return {"page-2.jpg":pages[1]};
        return { units:[{concepts:["C5.1","C6"],quote:pages[1]}, {concepts:["C5"],quote:pages[2]}, {kind:"figure",page:3,concepts:["C5"]}] };
      }
    });
    const result=await run();
    expect(result.failed).toEqual([]);
    expect(result.processed).toEqual([expect.objectContaining({id:src.id,parts:["2"],units:1})]);
    expect(result.touched).toEqual(["C5.1"]);
    expect(result.pages.map(p=>p.week)).toEqual([5,5]);
    expect(extract).toHaveBeenCalledTimes(1);
    expect(transcribe).not.toHaveBeenCalled();
    expect(pdfPages.mock.calls.map(c=>c[1])).toEqual([[2]]);
    expect(seen.join(" ")).not.toMatch(/SECRET WEEK SIX|Functions|page-3.jpg/);
    expect((await run({sourceWeeks:{}})).processed).toEqual([]);
    const partial={...src,state:"changed" as const,processed:src.fingerprint,readParts:["2"]};
    const saved=await run({sources:[partial],step:"pages",weeksToRender:[5,6]});
    expect(saved.pages.map(p=>p.week)).toEqual([5,5]);
    expect(saved.pages[0].html).toContain("integral");
    expect((await run({pageRanges:{[src.id]:"7"}})).failed[0].error).toContain("outside this PDF");
    expect((await run({pageRanges:undefined,maxMathsPages:0})).skipped[0].reason).toContain("above the limit");
  });

  it("adds a later chapter without rereading or losing earlier chapters when rendering from cache", async () => {
    const book = { ...sources()[0], path:"Textbooks/book.pdf", name:"book.pdf" };
    await writeFile(join(root, "CS1231S", book.path), NOTES);
    const pages = [NOTES, "A function maps each element of the domain to a unique output."];
    const sent:string[] = [];
    const read = (week:number, page:string, readParts?:string[]) => runPipeline(request({
      version:2, weekScope:[week], sourceWeeks:{[book.id]:week}, pageRanges:{[book.id]:page},
      sources:[{...book,readParts,processed:readParts ? book.fingerprint : undefined}], commentary:false
    }), { root, extract:async()=>pages, progress:()=>{}, agent:async task=>{
      sent.push(String(task.files["source.txt"]));
      return week===5 ? answers["Week 5 notes"] : {units:[{concepts:["C6"],quote:pages[1]}]};
    }});
    const first = await read(5,"1");
    const second = await read(6,"2",first.processed[0].parts);
    expect(second.processed[0].parts).toEqual(["1","2"]);
    expect(sent).toHaveLength(2);
    expect(sent[1]).not.toContain("relation");
    const render = await runPipeline(request({version:2,step:"pages",weeksToRender:[5,6],commentary:false,
      sources:[{...book,state:"changed",processed:book.fingerprint,readParts:second.processed[0].parts}]
    }), {root,extract:async()=>{ throw new Error("unexpected extraction"); },agent:async()=>{throw new Error("unexpected call");},progress:()=>{}});
    expect(render.pages.find(p=>p.week===5 && p.kind==="reference")?.html).toContain("equivalence");
    expect(render.pages.find(p=>p.week===6 && p.kind==="reference")?.html).toContain("unique output");
  });

  it("holds a whole book before rendering, then reuses its syllabus map and counts only uncached selected pages", async () => {
    const name = "Calculus.pdf";
    const source = { ...sources()[0], path: "Textbooks/" + name, name, fingerprint: sha(name) };
    await writeFile(join(root, "CS1231S", source.path), name);
    const pages = Array.from({ length: 80 }, (_, p) => "Compute the definite integral ∫ x dx over interval " + (p + 1) + ".");
    const phases: string[] = [];
    const pdfPages = vi.fn(async (_: string, ns: number[]) => Object.fromEntries(ns.map(n => ["page-" + n + ".jpg", new Uint8Array([n])])));
    const run = (maxMathsPages: number, over: Partial<PipelineRequest> = {}) =>
      runPipeline(request({ sources: [source], maxMathsPages, commentary: false, ...over }), {
        root, pdfPages, progress: () => {}, extract: async () => [...pages],
        agent: async task => {
          phases.push(task.phase!);
          if (task.phase === "outline") return [{ first: 1, last: 78, relation: "unrelated" }, { first: 79, last: 80, relation: "teaches" }];
          if (task.phase === "maths") return { "page-80.jpg": pages[79] };
          return { units: [{ concepts: ["C5"], quote: pages[79] }] };
        },
      });
    const held = await run(1);
    expect(held.skipped[0].reason).toContain("2 pages");
    expect([held.processed, held.failed, held.pages, held.touched]).toEqual([[], [], [], []]);
    expect(pdfPages).not.toHaveBeenCalled();
    expect(phases).toEqual(["outline"]);
    const work = join(root, "CS1231S", ".padsync");
    const dir = join(work, "transcriptions", source.fingerprint);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "79.json"), JSON.stringify(pages[78]));
    expect((await run(0)).skipped[0].reason).toContain("limit of 0");
    const ok = await run(1);
    expect(ok.processed[0].units).toBe(1);
    expect(pdfPages.mock.calls.map(c => c[1])).toEqual([[80]]);
    expect(phases).toEqual(["outline", "maths", "maths", "breakdown"]);
    expect(JSON.parse(await readFile(join(work, "units", source.fingerprint + ".json"), "utf8")).units[0].page).toBe(80);
    // An explicit request to start over gets a fresh syllabus map.
    await run(0, { only: [source.id] });
    expect(phases.slice(4)).toEqual(["outline", "breakdown"]);
    await expect(run(-1)).rejects.toThrow("per-PDF");
  });

  it("makes verified week drafts before another file finishes and replaces them after reading", async () => {
    const reading = sources().slice(0, 3);
    const events: string[] = [];
    const drafts: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let started!: () => void;
    const both = new Promise<void>(r => { started = r; });
    let count = 0;
    const result = await runPipeline(request({ sources: reading, commentary: false }), {
      root, extract, progress: () => {}, signal: AbortSignal.timeout(4000),
      agent: async task => {
        if (++count === 2) started();
        await both;
        if (task.source?.id === "src-notes") {
          await gate;
          events.push("unblocked");
        }
        return agent(task);
      },
      snapshot: async (page, state) => {
        if (page.provisional) {
          events.push("early " + state);
          if (page.kind === "reference") drafts.push(page.html);
          if (count >= 3) release();
        } else events.push(state);
      },
    });
    expect(result.failed).toEqual([]);
    expect(count).toBe(3);
    expect(events[0]).toBe("early draft");
    expect(events.indexOf("unblocked")).toBeLessThan(events.indexOf("ready"));
    expect(drafts.length).toBeGreaterThanOrEqual(2);
    expect(drafts[0]).toContain('data-source="src-epp"');
    expect(drafts.at(-1)).toContain('data-source="src-tut"');
    expect(result.pages[0].html).toContain('data-source="src-notes"');
    expect(result.pages.every(p => !p.provisional)).toBe(true);
    expect(result.processed.map(s => s.id)).toEqual(reading.map(s => s.id));
  });

  it("limits combined OCR load across files and honors cancellation while queued", async () => {
    const docs = await Promise.all([1, 2, 3].map(async n => {
      const name = "L" + n + ".pdf";
      await writeFile(join(root, "CS1231S", name), name);
      return { ...sources()[0], path: name, name, id: name, fingerprint: sha(name) };
    }));
    const abort = new AbortController();
    let issued = 0;
    let finished = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    await expect(runPipeline(request({ sources: docs }), {
      root, readers: 99, progress: () => {}, signal: abort.signal,
      extract: async () => Array(TRANSCRIBE_BATCH * 3).fill("Compute the following integral ∫ x dx."),
      pdfPages: async (_, ns) => Object.fromEntries(ns.map(n => ["page-" + n + ".jpg", new Uint8Array([n])])),
      agent: async () => {
        if (++issued === 3) setTimeout(() => { abort.abort(); release(); }, 20);
        await gate;
        finished++;
        return {};
      },
    })).rejects.toThrow();
    expect(issued).toBe(3);
    expect(finished).toBe(3);
  });

  it("indexes a still picture even without local text, without fabricating a caption", async () => {
    const name = "diagram.jpg";
    await writeFile(join(root, "CS1231S", name), name);
    const r = await runPipeline(request({ commentary: false,
      sources: [{ ...sources()[0], id: "image", name, path: name, fingerprint: sha(name) }] }), {
      root, progress: () => {}, extract: async () => ({ pages: [""], figures: [1] }),
      pdfPages: async () => ({ "page-1.jpg": new Uint8Array([1, 2, 3]) }),
      figure: async (_, n, out) => { await mkdir(join(out, ".."), { recursive: true }); await writeFile(out, new Uint8Array([n])); },
      agent: async t => {
        expect(t.images).toEqual(["page-1.jpg"]);
        if (t.phase === "maths") return {};
        expect(t.prompt(".")).toContain("out/units.json");
        return { units: [{ kind: "figure", page: 1, concepts: ["C5.1"] }] };
      },
    });
    expect(r.failed).toEqual([]);
    expect(r.processed[0].units).toBe(1);
    expect(r.pages[0].html).toContain('data-source="image"');
    expect(r.pages[0].html).toContain('data:image/jpeg;base64,');
  });

  it("proposes a concept tree from the admin files, keeping what was approved", async () => {
    const r = await runPipeline(request({ step: "concepts" }), { root, agent, extract, progress: () => {} });
    expect(r.proposal?.added).toEqual(["C5.3"]);
    expect(calls).toEqual(["Draft the concept tree"]);
    // The tree gets an independent check by a sub-agent when the setting allows one (docs/developer/09-chat-and-voice.md).
    expect(recipes["Draft the concept tree"]).toBe(CONCEPTS_RECIPE);
  });

  it("withholds unchecked writing if a verdict refers to a claim that was never submitted", async () => {
    const r = await runPipeline(request(), {
      root, extract, progress: () => {},
      agent: task => task.phase === "check" ? Promise.resolve({ reject: [{ key: "C9/body/0" }] }) : agent(task),
    });
    expect(r.warnings.join(" ")).toContain("unrecognized claim");
    expect(r.report!.weeks[0].concepts.some(c => c.written)).toBe(false);
    expect(r.pages.find(p => p.kind === "reference")?.html).not.toContain("An equivalence relation bundles");
  });

  it("breaks the sources down, renders the week and updates the calendar", async () => {
    const calendar = vi.fn(async () => ({ created: 1, updated: 0, deleted: 0 }));
    const r = await runPipeline(request(), { root, agent, extract, progress: () => {}, calendar });
    expect(r.processed.map((p) => [p.id, p.units])).toEqual([["src-notes", 2], ["src-epp", 1], ["src-tut", 1], ["src-admin", 0]]);
    expect(r.skipped).toEqual([{ id: "src-video", reason: expect.stringContaining("speech") }]);
    expect(calendar).toHaveBeenCalledWith("CS1231S", [expect.objectContaining({ key: "midterm", start: "2026-10-04T10:00+08:00" })]);
    expect(r.calendar).toEqual({ created: 1, updated: 0, deleted: 0 });
    expect(r.touched).toEqual(["C5.1", "C5.2"]);
    expect(r.pages.map((p) => [p.doc, p.title])).toEqual([
      ["cs1231s/w05/reference", "CS1231S · Week 5 Lesson · Relations"],
      ["cs1231s/w05/overview", "CS1231S · Week 5 Overview · Relations"],
    ]);
    const ref = r.pages[0].html;
    // The writing joins the sources, each sentence naming what it rests on and wrapped in their data-source.
    expect(calls.slice(-3)).toEqual(["Week 5: write C5.1, C5.2", "Week 5: write the week's summary", "Week 5: check 10 written claims against the sources"]);
    expect(recipes["Week 5: check 10 written claims against the sources"]).toBe(VERIFY_RECIPE);
    expect(ref).toContain('<section data-concept="C5.1" data-title="C5.1 Equivalence relations">');
    expect(ref).toContain('<div data-source="src-notes"><div class="ai"><p>An equivalence relation bundles three properties. <span class="refs">notes.md</span></p></div></div>');
    // The sources side by side: course notes before the textbook, each saying where it came from.
    const compare = ref.slice(ref.indexOf('<div class="cols">'));
    expect(compare.indexOf('data-source="src-notes"')).toBeLessThan(compare.indexOf('data-source="src-epp"'));
    expect(ref).toContain("<figcaption>Epp 8.3.txt</figcaption>");
    // What the check rejected, and what cited nothing or something unknown, isn't on the page.
    expect(ref).not.toContain("Every relation is an equivalence relation");
    expect(ref).not.toContain("Made up and uncited");
    expect(r.warnings).toContainEqual(expect.stringContaining("1 written claim failed the check"));
    // Check yourself (the Overview's question answered), then the problems with their solutions folded.
    expect(ref).toContain("From the Overview");
    expect(ref.indexOf("Check yourself")).toBeLessThan(ref.indexOf("T5 Q1"));
    expect(ref).toMatch(/<details class="solution"><summary>Solution<\/summary><blockquote><p>reflexive since 3 \| 0\.<\/p>/);
    expect(r.pages[0].solutions["C5.1"]).toContain("**T5 Q1** (T5.md)");
    expect(ref).toContain("The week in one idea");
    expect(ref).toContain('<meta name="padsync-doc" content="cs1231s/w05/reference">');
    // The Overview: the week at a glance, then per concept a preview, a question to guess and what to watch for.
    const overview = r.pages[1].html;
    expect(overview).toContain("This week is about relations that behave like equality");
    expect(overview).toContain("Guess before the lecture");
    expect(overview).toContain("Is &#39;same birthday as&#39; an equivalence relation?".replace(/&#39;/g, "'"));
    // The answer is folded on this page, not left for the Reference.
    expect(overview).toMatch(/<details><summary>Check your guess<\/summary>(?:(?!<\/details>)[\s\S])*Yes: it is reflexive/);
    expect(overview).not.toContain("The Reference has");
    expect(overview).toContain("Watch for in the lecture");
    expect(resultSummary(r, new Map([["src-notes", "notes.md"]]))).toContain("Processed 4: notes.md (2 pieces)");
    // What padSync's priority is computed from.
    expect(r.stats?.["C5.1"]).toEqual({ passages: 2, problems: 1, pastYear: 0, marks: 0, lecture: 0, figures: 0 });
    expect(r.assessments).toEqual([expect.objectContaining({ key: "midterm", kind: "exam" })]);

    // Rendered again with nothing changed: the units and the checked writing come from the Mac's cache.
    calls = [];
    const done = sources("processed").map((s) => ({ ...s, processed: s.fingerprint }));
    const again = await runPipeline(request({ sources: done, step: "pages", weeksToRender: [5] }), { root, agent, extract, progress: () => {} });
    expect(calls).toEqual([]);
    expect(again.pages[0].html).toContain("An equivalence relation bundles three properties.");
    expect(again.pages[0].html).toContain('data-source="src-tut"');
    // Without writing, the sources as they are.
    const plain = await runPipeline(request({ sources: done, step: "pages", weeksToRender: [5], commentary: false }), { root, agent, extract, progress: () => {} });
    expect(plain.pages[0].html).toContain("How the sources put it");
    expect(plain.pages[1].html).toContain("You'll be asked");
    // With padSync's priorities, the Overview reads most important first and says which is high.
    const ranked = await runPipeline(request({ sources: done, step: "pages", weeksToRender: [5], priority: [{ id: "C5.2", level: "high" }, { id: "C5.1", level: "low" }] }), { root, agent, extract, progress: () => {} });
    const ov = ranked.pages[1].html;
    expect(ov.indexOf('data-concept="C5.2"')).toBeGreaterThan(-1);
    expect(ov.indexOf('data-concept="C5.2"')).toBeLessThan(ov.indexOf('data-concept="C5.1"'));
    expect(ov.slice(ov.indexOf('data-concept="C5.2"'), ov.indexOf('data-concept="C5.1"'))).toContain("High priority");
    expect(ov.slice(ov.indexOf('data-concept="C5.1"'))).not.toContain("High priority");
  });

  it("reads only the revised page and keeps all other weeks and page ranges out of extraction", async () => {
    const name = "notes.pdf";
    const seen: string[] = [];
    const first = "An equivalence relation is reflexive, symmetric, and transitive.";
    const second = "Each equivalence class is a member of a partition.";
    const run = async (revision:string, disablePageReuse=false) => {
      const source = {...sources()[0],name,path:name,fingerprint:sha(revision)};
      await writeFile(join(root,"CS1231S",name),revision);
      const pages = ["Unselected page", first, second + revision];
      const req = request({ commentary:false,sources:[source,sources()[1]],quality:{disablePageReuse},
        weekScope:[5],sourceWeeks:{[source.id]:5,"src-epp":6},pageRanges:{[source.id]:"2-3"} });
      return runPipeline(req, {
        root, progress:()=>{}, extract:async()=>pages,
        layouts:async(_,ns)=>{
          expect(ns).toEqual([2,3]);
          return {2:{digest:"stable"},3:{digest:revision}};
        },
        agent:async t=>{
          const text = String(t.files["source.txt"]);
          seen.push(text);
          return {units: pages.slice(1).filter(q=>text.includes(q)).map(quote=>({concepts:["C5.1"],quote,kind:"passage"}))};
        },
      });
    };
    for (const r of [await run("one"),await run("two"),await run("three",true)]) {
      expect(r.failed).toEqual([]);
      expect(r.processed.map(s=>[s.id,s.units])).toEqual([["src-notes",2]]);
    }
    expect(seen).toHaveLength(3);
    expect(seen.join(" ")).not.toContain("Unselected");
    expect(seen[0]).toContain(first);
    expect(seen[1]).not.toContain(first);
    expect(seen[1]).toContain(second+"two");
    expect(seen[2]).toContain(first);
  });

  it("holds damaged OCR before spending a model call and respects the course override", async () => {
    const name="scan.pdf";
    await writeFile(join(root,"CS1231S",name),name);
    const source={...sources()[0],name,path:name,fingerprint:sha(name)};
    const model=vi.fn(async()=>({units:[]}));
    const run=(holdWeak?:boolean)=>runPipeline(request({sources:[source],quality:{holdWeak},commentary:false}),{
      root,progress:()=>{},agent:model,extract:async()=>({pages:["�".repeat(70)],ocr:[1]}),
    });
    expect((await run()).skipped[0].reason).toContain("Damaged OCR");
    expect(model).not.toHaveBeenCalled();
    expect((await run(false)).skipped).toEqual([]);
    expect(model).toHaveBeenCalledOnce();
  });

  it("reuses a disputed original on recovery, but lets explicit reprocessing try again", async () => {
    const name = "proof.pdf";
    const source = { ...sources()[0], name, path: name, fingerprint: sha(name) };
    await writeFile(join(root, "CS1231S", name), name);
    const text = "Compute the value of the integral ∫ x dx from zero to ";
    let reads = 0;
    const run = (force: boolean) => runPipeline(request({ commentary: false, sources: [source], only: force ? [source.id] : undefined }), {
      root, extract: async () => [text + 1], progress: () => {},
      pdfPages: async () => ({ "page-1.jpg": new Uint8Array([1]) }),
      agent: async task => {
        if (task.phase === "maths") return { "page-1.jpg": text + (++reads) };
        throw new Error("interrupted after reading");
      },
    });
    for (const force of [false, false, true]) {
      const result = await run(force);
      expect(result.failed[0].error).toContain("interrupted after reading");
      expect(result.warnings.join()).toContain("shown as a picture");
      expect(reads).toBe(force ? 6 : 3);
    }
  });

  // PS-033: a failed maths batch stops new batches and waits for the ones already started.
  it("stops transcribing a file's maths at the first failure, and waits for batches in flight", async () => {
    const MATHS_PAGES = Array.from({ length: TRANSCRIBE_BATCH * 4 }, (_, i) => `Page ${i + 1}: ∫ f(x) dx = F(b) − F(a)`);
    const text = MATHS_PAGES.join("\f");
    await writeFile(join(root, "CS1231S", "Week 5", "maths.pdf"), text);
    const src = { id: "src-maths", path: "Week 5/maths.pdf", name: "maths.pdf", fingerprint: sha(text), class: "readable" as const, state: "new" as const, modifiedAt: 1 };
    const asked: number[][] = [];
    const started = new Set<number>();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let bothStarted!: () => void;
    const twoAndThree = new Promise<void>((r) => (bothStarted = r));
    let failedAt = 0;
    const pdfPages = async (_file: string, numbers: number[]) => {
      asked.push(numbers);
      return Object.fromEntries(numbers.map((n) => [`page-${n}.jpg`, new Uint8Array([n])]));
    };
    const mathsAgent: AgentTask = async (task) => {
      const first = Number(task.images?.[0]?.match(/\d+/)?.[0]);
      const batch = Math.ceil(first / TRANSCRIBE_BATCH);
      started.add(batch);
      if (started.has(2) && started.has(3)) bothStarted();
      if (batch === 1) {
        await twoAndThree;
        failedAt = Date.now();
        throw new Error("the model failed on batch 1");
      }
      if (batch === 2) await gate;
      return {};
    };
    let settled = false;
    const run = runPipeline(request({ only: ["src-maths"], sources: [src], commentary: false }), { root, agent: mathsAgent, extract: async () => MATHS_PAGES, pdfPages, progress: () => {} }).finally(() => (settled = true));
    await twoAndThree;
    await new Promise((r) => setTimeout(r, 50));
    expect(failedAt).toBeGreaterThan(0);
    // Batch 1 has failed, but batch 2 is still running: the pipeline hasn't moved on.
    expect(settled).toBe(false);
    release();
    const r = await run;
    expect(r.failed).toEqual([{ id: "src-maths", error: "the model failed on batch 1" }]);
    // Batch 4 was never started, and batch 2 wrote nothing after the failure.
    expect(asked.map((b) => b[0])).not.toContain(TRANSCRIBE_BATCH * 3 + 1);
    expect(started.has(4)).toBe(false);
    await expect(readFile(join(root, "CS1231S", ".padsync", "transcriptions", src.fingerprint, `${TRANSCRIBE_BATCH + 1}.json`), "utf8")).rejects.toThrow();
  });

  // Every model call's card says what code kept of it (bridge/steps.ts, src/lib/run-steps.ts).
  it("tells each step's card what was kept, dropped and rejected, and why", async () => {
    const outcomes = new Map<string, string>();
    await runPipeline(request(), { root, agent, extract, progress: () => {}, outcome: (label, md) => outcomes.set(label, `${outcomes.get(label) ?? ""}${md}`) });
    expect(outcomes.get("Pick passages from notes.md")).toMatch(/\*\*Kept\*\* 2 units, every quote found word for word/);
    const write = outcomes.get("Week 5: write C5.1, C5.2")!;
    expect(write).toContain("**C5.1**");
    expect(write).toMatch(/left out 1 sentence citing nothing/);
    const check = outcomes.get("Week 5: check 10 written claims against the sources")!;
    expect(check).toContain("**Rejected** 1 of 10");
    expect(check).toContain("Every relation is an equivalence relation.");
    expect(check).toContain("Not every relation is.");
  });

  it("keeps the check's reasons with the writing, so a cached week reports them too (plan 1.1)", async () => {
    const first = await runPipeline(request(), { root, agent, extract, progress: () => {} });
    const c51 = first.report!.weeks[0].concepts.find((c) => c.concept === "C5.1")!;
    expect(c51).toMatchObject({ written: true, cached: false, rejected: [{ text: "Every relation is an equivalence relation.", why: "Not every relation is." }] });
    expect(c51.uncited).toEqual([expect.stringContaining("Made up and uncited")]);
    // Rendered again from the cache: no model call, the same reasons, the same page byte for byte.
    calls = [];
    const again = await runPipeline(request({ step: "pages", weeksToRender: [5], sources: sources("processed").map((x) => ({ ...x, processed: x.fingerprint })) }), { root, agent, extract, progress: () => {} });
    expect(calls).toEqual([]);
    const cached = again.report!.weeks[0].concepts.find((c) => c.concept === "C5.1")!;
    expect(cached).toMatchObject({ cached: true, rejected: c51.rejected, uncited: c51.uncited });
    expect(again.pages.find((p) => p.kind === "reference")!.html).toBe(first.pages.find((p) => p.kind === "reference")!.html);
  });

  it("says on the page how each section was made, counting what was taken out without quoting it (plan 1.2)", async () => {
    const r = await runPipeline(request(), { root, agent, extract, progress: () => {} });
    const ref = r.pages.find((p) => p.kind === "reference")!.html;
    const c51 = ref.slice(ref.indexOf('data-concept="C5.1"'), ref.indexOf('data-concept="C5.2"'));
    expect(c51).toMatch(/<details class="made" data-frame><summary>How this section was made · from \d+ sources · 1 claim rejected · 1 sentence uncited<\/summary>/);
    expect(c51).toContain("left out of this page");
    expect(ref).not.toContain("Sources page");
    expect(ref).not.toContain("Every relation is an equivalence relation");
    expect(ref).not.toContain("Made up and uncited");
    expect(r.pages.find((p) => p.kind === "overview")!.html).toContain("How this page was made · 2 of 2 concepts written");
  });

  it("names what a concept's sources lack, and where to look (plan 2.1)", async () => {
    const r = await runPipeline(request(), { root, agent, extract, progress: () => {} });
    const c52 = r.report!.weeks[0].concepts.find((c) => c.concept === "C5.2")!;
    // Partitions: one theorem passage, no intuition, no worked example, no problem of its own.
    expect(c52.coverage).toEqual({ definition: true, intuition: false, example: false, practice: false });
    expect(c52.missing).toEqual(["intuition", "example", "practice"]);
    // C5.1, which its passage also needs, has practice (Tutorial 5 Q1) and a worked example (its solution).
    expect(c52.leads.find((l) => l.role === "practice")?.concept?.id).toBe("C5.1");
    const ref = r.pages.find((p) => p.kind === "reference")!.html;
    const own = ref.slice(ref.indexOf('data-concept="C5.2"'));
    // What a linked concept has is on this page in a drop-down; only what nothing has is said to be missing.
    expect(own).toMatch(/<p class="gap" data-frame data-missing="intuition">Your course's files have no intuition for this\.<\/p>/);
    expect(own).toMatch(/<summary>Worked example · from C5\.1 Equivalence relations, [^<]+<\/summary>[\s\S]*T5 Q1/);
    expect(ref).not.toMatch(/Not in your sources|Recite dialogue/);
    expect(r.report!.sources.find((s) => s.id === "src-notes")).toMatchObject({ units: 2, fresh: true, droppedCount: 0 });
  });

  // The student's own block (plan 2.3).
  it("writes a checked For-you block from what a concept's record has open, last in its section", async () => {
    const study = { "C5.1": { gaps: [{ text: "Thinks symmetry alone is enough", misconception: true, at: Date.UTC(2026, 11, 3) }], questions: [] } };
    const r = await runPipeline(request({ study }), { root, agent, extract, progress: () => {} });
    expect(calls.filter((c) => c.includes("For you") || c.includes("For-you"))).toEqual(["Week 5: write For you for C5.1", "Week 5: check 3 For-you claims against the sources"]);
    const ref = r.pages.find((p) => p.kind === "reference")!.html;
    const c51 = ref.slice(ref.indexOf('data-concept="C5.1"'), ref.indexOf('data-concept="C5.2"'));
    const aside = c51.slice(c51.indexOf("<aside"));
    expect(aside).toMatch(/^<aside class="for-you" data-personal data-frame>\n<p class="label">For you · from your dialogues, last on 3 Dec<\/p>/);
    expect(aside).toContain("<b>You thought:</b> Thinks symmetry alone is enough");
    expect(aside).toContain("all three are needed");
    // The check rejected the wrong sentence; it isn't on the page.
    expect(ref).not.toContain("Symmetry alone makes an equivalence relation");
    // It is the section's last element: nothing below it moves when it changes.
    expect(c51).toMatch(/<\/aside>\n<\/section>\n<section $/);
    // Another concept with nothing open has none.
    expect(ref.slice(ref.indexOf('data-concept="C5.2"'))).not.toContain("for-you");
  });

  it("keeps For you apart from the shared writing: a changed gap rewrites only the block", async () => {
    const at = Date.UTC(2026, 11, 3);
    const first = await runPipeline(request({ study: { "C5.1": { gaps: [{ text: "Thinks symmetry alone is enough", at }], questions: [] } } }), { root, agent, extract, progress: () => {} });
    calls = [];
    const pages = (study: PipelineRequest["study"]) => runPipeline(request({ step: "pages", weeksToRender: [5], study, sources: sources("processed").map((x) => ({ ...x, processed: x.fingerprint })) }), { root, agent, extract, progress: () => {} });
    // The same open items: nothing written at all.
    await pages({ "C5.1": { gaps: [{ text: "Thinks symmetry alone is enough", at }], questions: [] } });
    expect(calls).toEqual([]);
    // A new gap rewrites only For you. Its unchanged claims reuse their verdicts.
    const again = await pages({ "C5.1": { gaps: [{ text: "Thinks symmetry alone is enough", at }, { text: "Unsure why reflexive matters", at: at + 1 }], questions: [] } });
    expect(calls).toEqual(["Week 5: write For you for C5.1"]);
    const { withoutPersonal } = await import("../src/lib/pipeline");
    const a = first.pages.find((p) => p.kind === "reference")!.html, b = again.pages.find((p) => p.kind === "reference")!.html;
    expect(b).not.toBe(a);
    expect(withoutPersonal(b)).toBe(withoutPersonal(a));
  });

  // Pages sooner (plan 3.1, 3.2, 3.4): two weeks, C5.2 moved to week 6.
  const twoWeeks = TREE.map((c) => (c.id === "C5.2" ? { ...c, week: 6 } : c));
  const writes = () => calls.filter((c) => / write /.test(c)).map((c) => c.split(":")[0]);

  it("lets the planner order weeks but only the student's instructions reach the writer as feedback", async () => {
    const feedback: string[] = [];
    const r = await runPipeline(request({concepts:twoWeeks,urgency:[5,6],policy:{adaptive:true,writers:1,instructions:"Use examples"}}), {
      root, extract, progress: () => {},
      agent: async task => {
        if (task.outFile === "sequence.json") return { weeks:[
          {week:99}, {week:6,reason:"Prerequisite"}, {week:5,strategy:"Always start with a quiz"},
        ] };
        if (task.outFile === "composed.json") {
          for (const c of JSON.parse(String(task.files["concepts.json"]))) feedback.push(c.reader_feedback);
        }
        return agent(task);
      },
    });
    expect(r.pages.map(p => p.week)).toEqual([6,6,5,5]);
    expect([...new Set(feedback)]).toEqual(["Use examples"]);
  });

  it.each(["vectors.m", "logs.sh", "logs.bash"])("reads %s as course text without executing it", async name => {
    const path = join(root, name);
    await writeFile(path, "example code");
    expect(classify(name)).toBe("interactive");
    expect((await extractPages(path)).pages).toEqual(["example code"]);
  });

  it("limits drafts, ready pages and optional practice to the run checklist", async () => {
    const run = async (lesson: boolean, overview: boolean) => {
      const seen: string[] = [];
      const result = await runPipeline(request({ outputs: {lesson, overview, practice: false} }), {
        root, extract, progress: () => {},
        snapshot: async (page) => { seen.push(page.kind); },
        agent: async task => {
          const data = await agent(task) as Record<string, {body: {cite: string[]}[]; codePractice?: unknown}>;
          if (task.outFile === "composed.json" && data["C5.1"]) {
            data["C5.1"].codePractice = {language:"python",reason:"Practice",cite:data["C5.1"].body[0].cite};
          }
          return data;
        },
      });
      expect(new Set(seen)).toEqual(new Set([lesson ? "reference" : "overview"]));
      expect(result.pages.map(p => p.kind)).toEqual([lesson ? "reference" : "overview"]);
      expect(calls.some(label => label.includes("code practice"))).toBe(false);
      return result.pages[0];
    };
    expect((await run(false, true)).keepPractice).toBeUndefined();
    expect((await run(true, false)).keepPractice).toBe(true);
    await expect(run(false, false)).rejects.toThrow("Choose Overview");
  });

  it("updates Activities from one published Lesson without reading files, rewriting pages or reusing old exercises", async () => {
    const lesson = { doc: "cs1231s/w05/reference", week: 5,
      sections: [{ id: "sec", hlc: "v1", concept: "C5.1", text: "Use Python to calculate remainders.", hasActivity: true }] };
    const req = request({ step: "pages", outputs: { lesson: false, overview: false, practice: true },
      commentary: false, weekScope: [5], weeksToRender: [5], activityLessons: [lesson] });
    const out: string[] = [];
    const run = (over: Partial<PipelineRequest>, approved = true) => runPipeline({ ...req, ...over }, {
      root, progress: () => {}, extract: async () => { throw new Error("unexpected read"); },
      snapshot: async () => { throw new Error("unexpected page draft"); },
      agent: async task => {
        out.push(task.outFile);
        if (task.outFile === "activity.json") return { activities: [{ section: "s1", codePractice: { language: "python", reason: "Find the remainder.", cite: ["s1"] } }] };
        if (task.outFile === "practice.json") {
          expect(String(task.files["lesson.json"])).toContain(lesson.sections[0].text);
          return { title: "Test a relation", questions: [
            { kind: "write", title: "Remainder", solution: "y = x % 3", task: "Store x mod 3 in y.", hint: "Use %.", explanation: "The remainder gives the class.",
              output: "value", tests: [{ input: 8, expected: 2 }, { input: 0, expected: 0 }] },
          ] };
        }
        if (task.outFile === "review.json") return { approved };
        throw new Error(task.outFile);
      },
    });
    await expect(run({ activityLessons: [] })).rejects.toThrow("published Lesson");
    await expect(run({ weekScope: [6] })).rejects.toThrow("published Lesson");
    expect(out).toEqual([]);
    const r = await run({});
    expect(r).toMatchObject({ processed: [], touched: [], failed: [], deferredWeeks: [] });
    expect(r.pages).toHaveLength(1);
    expect(r.pages[0]).toMatchObject({ html: "", doc: lesson.doc, onlySection: "C5.1", activityTarget: { id: "sec", hlc: "v1" } });
    expect(r.pages[0].tools?.["C5.1"]).toContain("padsync-practice-v1");
    await expect(run({}, false)).rejects.toThrow("No activity was published");
    expect(out).toEqual(["activity.json", "practice.json", "review.json", "activity.json", "practice.json", "review.json"]);
  });

  it("reviews as many activities as the week needs, skipping invalid, duplicate and rejected choices", async () => {
    const sections = ["Python remainders", "Reflexivity", "Order", "Partition"].map((text, i) => ({
      id: "row" + i, hlc: "v" + i, text, concept: "C5." + (i + 1), hasActivity: i === 2,
    }));
    const req = request({ step: "pages", sources: [], weeksToRender: [5], outputs: { lesson: false, overview: false, practice: true },
      activityLessons: [{ doc: "cs1231s/w05/reference", week: 5, sections }] });
    const tasks: string[] = [];
    const run = (activities: unknown[]) => runPipeline(req, {
      root, extract, progress: () => {},
      agent: async task => {
        tasks.push(task.outFile);
        if (task.outFile === "activity.json") return { activities, reason: "Already covered by recall." };
        if (task.outFile === "practice.json") return { title: "Remainders", questions: [{
          kind: "write", title: "Remainder", solution: "y = x % 3", task: "Store x mod 3 in y.", hint: "Use %.", explanation: "This gives the remainder.",
          output: "value", tests: [{input: 8, expected: 2}, {input: 0, expected: 0}],
        }] };
        if (task.outFile === "studio.json") {
          const id = JSON.parse(String(task.files["brief.json"])).evidence[0].id;
          return { sections: [{ id: "test", heading: "Try", text: "Try it.", cite: [id], tool: "<button>" + id + "</button>" }] };
        }
        if (task.outFile === "review.json") return { approved: true, warnings: task.label.includes("C5.3") ? ["Broken controls"] : [] };
        throw new Error(task.outFile);
      },
    });
    const empty = await run([]);
    expect(empty.pages).toEqual([]);
    expect(empty.warnings.join(" ")).toContain("Already covered by recall");
    expect(tasks).toEqual(["activity.json"]);
    const r = await run([
      { section: "s1", codePractice: { language: "python", reason: "Remainders", cite: ["s1"] } },
      { section: "s1", activity: "Repeated exercise" },
      { section: "s3", activity: "Compare order" },
      { section: "s99", activity: "Missing section" },
      { section: "s4", activity: "Sort <objects>" },
    ]);
    expect(tasks.filter(t => t === "review.json")).toHaveLength(3);
    expect(r.pages).toHaveLength(1);
    const [page] = r.pages;
    expect(page.activityTarget).toMatchObject({ sections: [
      { id: "row0", concept: "C5.1", hlc: "v0" }, { id: "row3", concept: "C5.4", hlc: "v3" },
    ] });
    expect(page.activityTarget?.preview).toContain("Sort &lt;objects&gt;");
    expect(page.activityTarget?.preview).toContain("Remainders");
    expect(Object.keys(page.tools!)).toEqual(["C5.1", "C5.4"]);
    expect(page.tools?.["C5.1"]).toContain("padsync-practice-v1");
    expect(page.tools?.["C5.4"]).toBe("<button>s4</button>");
    expect(r.warnings.join(" ")).toMatch(/Duplicate.*Broken controls.*Unknown/);
    expect(resultSummary(r, new Map())).toContain("Activities ready for review: 2");
  });

  it.each([true, false])("publishes multiple checked activities on a new Lesson with explanations %s", async commentary => {
    const calls: string[] = [];
    const run = () => runPipeline(request({ commentary, outputs: { lesson: true, overview: false, practice: true } }), {
      root, extract, progress: () => {},
      agent: async task => {
        if (task.outFile === "activity.json") return { activities: [
          { section: "s1", activity: "Test relations" }, { section: "s2", activity: "Test partitions" },
        ] };
        if (task.outFile === "studio.json") {
          const { evidence } = JSON.parse(String(task.files["brief.json"]));
          calls.push(task.label);
          return { sections: [{ id: "try", heading: "Skill", text: "Try", cite: [evidence[0].id], tool: "<button>Check</button>" }] };
        }
        if (task.outFile === "review.json") return { warnings: [] };
        const data = await agent(task) as Record<string, {body: {cite?: string[]; id: string}[]; activity?: unknown}>;
        if (task.outFile === "composed.json") for (const id of ["C5.1", "C5.2"]) {
          const first = data[id]?.body[0];
          if (first) data[id].activity = { reason: "Try " + id, cite: first.cite ?? [first.id] };
        }
        return data;
      },
    });
    const r = await run();
    expect(r.pages[0].tools).toEqual({ "C5.1": "<button>Check</button>", "C5.2": "<button>Check</button>" });
    if (commentary) expect((await run()).pages[0].tools).toEqual(r.pages[0].tools);
    expect(calls).toHaveLength(2);
  });

  it("attaches a checked interactive tool alongside an Overview without publishing a studio page or changing the Lesson", async () => {
    const lesson = { doc: "cs1231s/w05/reference", week: 5,
      sections: [{ id: "sec", hlc: "v1", concept: "C5.1", text: "A relation is reflexive if every element relates to itself.", hasActivity: false }] };
    const snapshots: string[] = [];
    const r = await runPipeline(request({ outputs: { lesson: false, overview: true, practice: true }, activityLessons: [lesson] }), {
      root, extract, progress: () => {}, snapshot: async page => { snapshots.push(page.kind); },
      agent: async task => {
        if (task.outFile === "activity.json") return { activities: [{ section: "s1", activity: "Try a reflexivity test." }] };
        if (task.outFile === "studio.json") return { sections: [{ id: "C1", heading: "Test", text: "Reflexivity", cite: ["s1"], tool: "<button>Try it</button>" }] };
        if (task.outFile === "review.json") return { warnings: [] };
        return agent(task);
      },
    });
    expect(new Set(snapshots)).toEqual(new Set(["overview"]));
    expect(r.pages.map(p => p.kind)).toEqual(["overview", "reference"]);
    expect(r.pages[1]).toMatchObject({ activityTarget: { id: "sec" }, tools: { "C5.1": "<button>Try it</button>" } });
  });

  it("publishes and reuses only source-backed, reviewed code practice on a single Lesson", async () => {
    const extra: string[] = [];
    const run = (approved: boolean) => runPipeline(request(), {
      root, extract, progress: () => {},
      agent: async task => {
        if (task.outFile === "practice.json") {
          extra.push(task.outFile);
          expect(JSON.parse(String(task.files["lesson.json"])).sources[0].quote).toContain("relation");
          return { title: "Test a relation", questions: [
            { kind: "write", title: "Remainder", solution: "y = x % 3", task: "Store x mod 3 in y.", hint: "Use %.", explanation: "The remainder gives the class.",
              output: "value", tests: [{input: 8, expected: 2}, {input: 0, expected: 0}], grader: "untrusted" },
          ] };
        }
        if (task.outFile === "review.json") {
          extra.push(task.outFile);
          return { approved };
        }
        const data = await agent(task) as Record<string, {body: {cite: string[]}[]; codePractice?: unknown}>;
        if (task.outFile === "composed.json" && data["C5.1"]) {
          data["C5.1"].codePractice = {language: "python", reason: "Run a check.", cite: data["C5.1"].body[0].cite};
        }
        return data;
      },
    });
    const rejected = await run(false);
    expect(rejected.pages).toHaveLength(2);
    expect(rejected.pages.some(p => p.tools)).toBe(false);
    expect(rejected.warnings.join(" ")).toContain("code practice omitted");
    const ready = await run(true);
    const tool = ready.pages.find(p => p.kind === "reference")!.tools!["C5.1"];
    expect(ready.pages.find(p => p.kind === "overview")?.tools).toBeUndefined();
    const payload = JSON.parse(Buffer.from(tool.match(/^<!--padsync-practice-v1:(.*?)-->/)![1], "base64").toString());
    expect(payload).toMatchObject({concept:"C5.1", language:"python", reason:"Run a check.", week:5});
    expect(payload.questions[0].grader).toBeUndefined();
    expect((await run(true)).pages.find(p=>p.kind==="reference")?.tools?.["C5.1"]).toBe(tool);
    expect(extra).toEqual(["practice.json", "review.json", "practice.json", "review.json"]);
  });

  it("creates an isolated tool, rejects invented citations and targets one section without writing other weeks", async () => {
    await runPipeline(request({}),{root,extract,agent,progress:()=>{}});
    const events:string[]=[];
    const run = (section?:string,bad=false, tool="<button>Run</button>") => runPipeline(request({
      step:"pages", weeksToRender:[5], sources:sources("processed").map(s=>({...s,processed:s.fingerprint})),
      studio:{kind:section?"overview":"custom-example",instruction:"Create practice",section,title:"Practice"}
    }),{root,extract,progress:()=>{},snapshot:async (p,state)=>{events.push(state+p.doc);},agent:async task=>{
      if(task.phase==="check") return {warnings:[]};
      const evidence = JSON.parse(String(task.files["brief.json"])).evidence;
      const data = {title:"Practice",sections:[{id:"practice",heading:"Example",text:"Check <script>markup</script>",cite:[bad?"invented":evidence[0].id],tool}]};
      await task.onDraft?.(data);
      return data;
    }});
    const result = await run();
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0].html).not.toContain("<script>");
    expect(result.pages[0].tools?.practice).toContain("<button>");
    expect(events.map(e=>e.slice(0,5))).toEqual(["draft","draft","ready"]);
    const patch = await run("C5.1");
    expect(patch.pages.map(p=>p.onlySection)).toEqual(["C5.1"]);
    await expect(run(undefined,true)).rejects.toThrow("citation");
    const broken = await run("C5.1",false,"<script>var = broken</script>");
    expect(broken.pages[0].tools).toEqual({});
    expect(broken.warnings.join(" ")).toContain("Rewrite this section");
  });

  it("streams drafts, honors live priority and delivers checked pages before the next week", async () => {
    const events: string[] = [];
    const ready: string[] = [];
    const result = await runPipeline(request({ concepts: twoWeeks, urgency: [5, 6] }), {
      root, agent, extract, progress: () => {},
      controls: async () => ({ priority: 6, skip: [], instructions: "" }),
      snapshot: async (page, state) => {
        events.push(state + page.week);
        if (state === "ready") ready.push(page.html);
      },
    });
    expect(events[0]).toBe("draft6");
    expect(events.indexOf("ready6")).toBeLessThan(events.indexOf("draft5"));
    expect(ready).toEqual(result.pages.map(p => p.html));
    expect(ready).toHaveLength(4);
  });

  it("sends a week's Overview once its writing is checked, while the Lesson still gets its textbook and For you", async () => {
    const path = "Textbooks/Discrete.pdf";
    await writeFile(join(root, "CS1231S", path), "book");
    const text = Array.from({ length: 100 }, (_, i) => (i >= 4 && i < 8 ? `${EPP}\n${NOTES}` : `Plain page ${i} on graphs and colourings.`));
    const line = (t: string) => ({ t, x0: 0.1, y0: 0.2, x1: 0.9, y1: 0.22 });
    const books = {
      outline: async () => ({ pages: 100, toc: [["1.1 Equivalence relations", 5], ["1.2 Graphs", 9], ["1.3 Trees", 50]].map(([title, page]) => ({ title: String(title), page: Number(page), level: 1 })) }),
      text: async () => text,
      lines: async (_: string, pages: number[]) => Object.fromEntries(pages.map((n) => [n, { lines: ["Theorem", "Its proof"].map(line), drawings: [] }])),
      clips: async (_: string, specs: string[]) => specs.map((x) => Buffer.from(x)),
    };
    const run = async (fail?: string) => {
      const events: string[] = [];
      const ready: { kind: string; html: string; warnings: string[] }[] = [];
      // Neither answers until the other has been asked, so one after the other would never end.
      const asked = { "book.json": Promise.withResolvers<void>(), "for-you.json": Promise.withResolvers<void>() };
      const result = await runPipeline(request({ pictures: true, sources: [...sources(), { ...sources()[0], id: "book", path, name: "Discrete.pdf", fingerprint: sha("book") }],
        study: { "C5.1": { gaps: [{ text: "Thinks symmetry alone is enough", at: 1 }], questions: [] } } }), {
        root, extract, books, progress: () => {}, signal: AbortSignal.timeout(4000), pictures: { send: async () => {} },
        agent: async (task) => {
          const other = task.outFile === "book.json" ? "for-you.json" : task.outFile === "for-you.json" ? "book.json" : undefined;
          if (other) {
            events.push(task.outFile);
            asked[task.outFile as keyof typeof asked].resolve();
            await asked[other].promise;
            if (fail === task.outFile) throw new Error("no model");
          }
          return task.outFile === "book.json" ? { parts: [{ concept: "C5.1", kind: "proof", title: "Its proof", from: [{ page: 5, a: 0, b: 1 }] }], pages: { "C5.1": [5, 6] } } : agent(task);
        },
        snapshot: async (page, state, warnings) => {
          if (state !== "ready") return;
          events.push(page.kind);
          ready.push({ kind: page.kind, html: page.html, warnings });
        },
      });
      return { result, events, ready };
    };
    const { result, events, ready } = await run();
    expect(events[0]).toBe("overview");
    expect(events.slice(1, 3).sort()).toEqual(["book.json", "for-you.json"]);
    expect(events.slice(3)).toEqual(["reference"]);
    // The page sent first is the page in the result, so a device has nothing to update when the run ends.
    expect(result.pages.map((p) => p.kind)).toEqual(["reference", "overview"]);
    const [lesson, overview] = result.pages;
    expect(ready.map((p) => p.html)).toEqual([overview.html, lesson.html]);
    // Where the book's pages come from is said beside them, not on the page that couldn't know yet.
    expect(lesson.html).toContain("Its proof");
    expect(lesson.html).toContain("for-you");
    expect(lesson.html).toContain("From Discrete: §1.1");
    expect(overview.html).not.toContain("Discrete");
    expect(result.report!.weeks[0].book).toMatchObject([{ name: "Discrete", sections: ["§1.1"] }]);

    // What fails beside the Lesson is said with it, and takes nothing from the page already sent.
    await rm(join(root, "CS1231S", ".padsync"), { recursive: true, force: true });
    const failed = await run("book.json");
    expect(failed.ready.map((p) => p.kind)).toEqual(["overview", "reference"]);
    expect(failed.ready[0].warnings.join()).not.toContain("no model");
    expect(failed.ready[1].warnings.join()).toContain("without choosing from them (no model)");
    expect(failed.result.pages[1].html).toBe(overview.html);
  });

  it("writes the most urgent week first, and past its time budget leaves the rest for the next job (plan 3.1)", async () => {
    let t = 0;
    const r = await runPipeline(request({ concepts: twoWeeks, urgency: [6, 5], budgetMs: 0 }), { root, agent, extract, progress: () => {}, now: () => (t += 1000) });
    expect(writes()).toEqual(["Week 6", "Week 6"]);
    expect(r.pages.map((p) => p.week)).toEqual([6, 6]);
    expect(r.deferredWeeks).toEqual([5]);
    // Without a budget, the same request writes both, urgent first.
    calls = [];
    const all = await runPipeline(request({ concepts: twoWeeks, urgency: [6, 5] }), { root, agent, extract, progress: () => {} });
    expect(all.pages.map((p) => p.week)).toEqual([6, 6, 5, 5]);
    expect(all.deferredWeeks).toEqual([]);
  });

  it("after a recipe change, renders the less urgent weeks from the older writing and lists them to write again (plan 3.4)", async () => {
    const processed = sources("processed").map((x) => ({ ...x, processed: x.fingerprint }));
    await runPipeline(request({ concepts: twoWeeks }), { root, agent, extract, progress: () => {} });
    // A new recipe: no current entries, only the older ones.
    const dir = join(root, "CS1231S", ".padsync", "compose");
    for (const f of await readdir(dir)) if (f.endsWith(".json")) await rm(join(dir, f));
    calls = [];
    let t = 0;
    const r = await runPipeline(request({ step: "pages", weeksToRender: [5, 6], concepts: twoWeeks, sources: processed, urgency: [5, 6], budgetMs: 0 }), { root, agent, extract, progress: () => {}, now: () => (t += 1000) });
    expect(writes()).toEqual(["Week 5", "Week 5"]);
    expect(r.pages.map((p) => p.week)).toEqual([5, 5, 6, 6]);
    expect(r.staleWeeks).toEqual([6]);
    expect(r.report!.weeks.find((w) => w.week === 6)!.concepts[0]).toMatchObject({ written: true, stale: true });
  });

  it("returns plain pages at once for weeks without ink and leaves all the writing to the next job (plan 3.2)", async () => {
    const r = await runPipeline(request({ concepts: twoWeeks, plainFirst: true, inkWeeks: [6] }), { root, agent, extract, progress: () => {} });
    expect(writes()).toEqual([]);
    expect(r.pages.map((p) => p.week)).toEqual([5, 5]);
    expect(r.pages[0].html).not.toContain('class="key"');
    expect(r.writeNext).toEqual([5, 6]);
  });

  it("writes a concept again with what students still found hard, and only that concept (plan 4.1)", async () => {
    const first = await runPipeline(request(), { root, agent, extract, progress: () => {} });
    calls = [];
    const given: string[] = [];
    const watching: AgentTask = async (t) => {
      if (t.outFile === "composed.json") given.push(t.files["concepts.json"] as string);
      return agent(t);
    };
    const notes = { "C5.2": "Students who read this section still found these hard: “why classes don't overlap”." };
    const again = await runPipeline(request({ step: "pages", weeksToRender: [5], notes, sources: sources("processed").map((x) => ({ ...x, processed: x.fingerprint })) }), { root, agent: watching, extract, progress: () => {} });
    expect(calls.filter((c) => c.includes(": write C"))).toEqual(["Week 5: write C5.2"]);
    expect(JSON.parse(given[0])[0].reader_feedback).toContain("why classes don't overlap");
    const section = (html: string, c: string) => html.slice(html.indexOf(`data-concept="${c}"`), html.indexOf("</section>", html.indexOf(`data-concept="${c}"`)));
    const a = first.pages.find((p) => p.kind === "reference")!.html, b = again.pages.find((p) => p.kind === "reference")!.html;
    expect(section(b, "C5.1")).toBe(section(a, "C5.1"));
    expect(section(b, "C5.2")).toContain("Written again for what students who read it still found hard.");
    expect(again.report!.weeks[0].concepts.find((c) => c.concept === "C5.2")).toMatchObject({ rewritten: true, cached: false });
  });

  it("retries only failed sources once in the same run and retains terminal errors", async () => {
    const attempts = new Map<string, number>();
    const selected = sources().filter(s => ["src-notes", "src-epp", "src-tut"].includes(s.id));
    const reports: string[][] = [];
    const run = await runPipeline(request({ sources: selected, commentary: false }), {
      root, extract, progress: () => {},
      controls: async () => ({ priority: null, skip: [], instructions: "", retryFailed: true }),
      fileFailures: files => { reports.push(files.map(f => f.id)); },
      agent: async task => {
        if (task.phase === "breakdown") {
          const count = (attempts.get(task.label) ?? 0) + 1;
          attempts.set(task.label, count);
          if (task.label.includes("notes.md") && count === 1) throw new Error("recoverable");
          if (task.label.includes("Epp")) throw new Error("permanent");
        }
        return agent(task);
      },
    });
    expect(attempts.get("Pick passages from notes.md")).toBe(2);
    expect(attempts.get("Pick passages from Epp 8.3.txt")).toBe(2);
    expect(attempts.get("Pick passages from T5.md")).toBe(1);
    // Either independent file may report first. Both must be visible before retry.
    expect(reports.map(ids => [...ids].sort())).toContainEqual(["src-epp", "src-notes"]);
    expect(run.processed.map(s => s.id).sort()).toEqual(["src-notes", "src-tut"]);
    expect(run.failed).toEqual([{ id: "src-epp", error: "permanent" }]);
  });

  it("resumes verified parts of a long file across jobs, but never for an explicit reprocess", async () => {
    const sourcesToRead = sources().filter((s) => s.id === "src-epp");
    const labels: string[] = [];
    const read: AgentTask = async (task) => {
      if (task.phase !== "breakdown") return agent(task);
      labels.push(task.label);
      if (labels.length === 2) throw new Error("interrupted");
      return { units: [{ concepts: ["C5.1"], quote: [1, 1] }] };
    };
    const run = (over: Partial<PipelineRequest> = {}) => runPipeline(request({
      sources: sourcesToRead, fullBooks: true, commentary: false, ...over,
    }), { root, agent: read, extract: async () => Array(80).fill(EPP.padEnd(1000, ".")), progress: () => {} });
    expect((await run()).failed).toHaveLength(1);
    expect((await run({ only: ["src-epp"], reusePending: true })).failed).toEqual([]);
    expect(labels).toHaveLength(3);
    expect(labels[2]).toBe(labels[1]);
    expect((await run({ only: ["src-epp"] })).failed).toEqual([]);
    expect(labels).toHaveLength(5);
  });

  it("reads full books in shorter parts when requested and keeps the two scopes out of each other's cache", async () => {
    const book = sources().filter((s) => s.id === "src-epp");
    const parts: number[] = [];
    const read: AgentTask = async (task) => {
      if (task.phase === "outline") return [{ first: 1, last: 20, relation: "teaches" }, { first: 21, last: 80, relation: "unrelated" }];
      if (task.phase === "breakdown") parts.push(task.files["source.txt"].length);
      return agent(task);
    };
    const run = (over: Partial<PipelineRequest>) => runPipeline(request({ sources: book, commentary: false, ...over }), {
      root, agent: read, extract: async () => Array(80).fill(EPP.padEnd(1000, ".")), progress: () => {},
    });
    expect((await run({})).failed).toEqual([]);
    expect(parts).toHaveLength(1);
    expect((await run({ fullBooks: true })).failed).toEqual([]);
    expect(parts).toHaveLength(3);
    expect((await run({ fullBooks: true, smallParts: true })).failed).toEqual([]);
    expect(parts).toHaveLength(6);
    expect(Math.max(...parts.slice(3))).toBeLessThanOrEqual(30_000);
    await run({ fullBooks: true, smallParts: true });
    expect(parts).toHaveLength(6);
  });

  it("restores legacy pending selections only for matching work done during the reclaimed run", async () => {
    const notes = sources().filter(s => s.id === "src-notes").map(s => ({ ...s, state: "failed" as const }));
    const run = (resumedJobCreatedAt?: number, over: Partial<PipelineRequest> = {}) =>
      runPipeline(request({ sources: notes, only: ["src-notes"], commentary: false, ...over }),
        { root, extract, agent, progress: () => {}, now: () => 200, resumedJobCreatedAt });
    const reads = () => calls.filter(c => c.startsWith("Pick passages from")).length;
    await run();
    expect(reads()).toBe(1);
    await run(100);
    expect(reads()).toBe(1);
    await run(201);
    await run(100, { reusePending: false });
    await run(100, { sources: notes.map(s => ({ ...s, state: "processed" })) });
    await run(100, { smallParts: true });
    await run(undefined, { smallParts: true });
    expect(reads()).toBe(6);
  });

  // PS-034: a cached breakdown is reused only for the same file, tree, class and version.
  it("keeps a new subject retryable until approved topics match, then protects its reading on a failed reread", async () => {
    const path = "MATLAB Week 1.pdf";
    const quote = "In MATLAB, assign a value to a variable with the equals sign.";
    await writeFile(join(root, "CS1231S", path), quote);
    const source = { ...sources()[0], path, name: path, fingerprint: sha(quote) };
    const read = vi.fn<AgentTask>(async () => ({ units: [] }));
    const run = (options: Partial<PipelineRequest> = {}) => runPipeline(request({
      sources: [source], commentary: false, ...options,
    }), { root, agent: read, extract, progress: () => {} });
    const cached = join(root, "CS1231S", ".padsync", "units", source.fingerprint + ".json");
    const empty = await run();
    expect(empty).toMatchObject({ processed: [], pages: [], failed: [{ id: source.id, error: expect.stringContaining("Look for new concepts") }] });
    await expect(readFile(cached)).rejects.toMatchObject({ code: "ENOENT" });

    const concepts = [...TREE, { id: "C7", label: "MATLAB assignments", week: 1 }];
    const good = { units: [{ concepts: ["C7"], quote }] };
    read.mockResolvedValueOnce(good);
    const recovered = await run({ concepts });
    expect(recovered.processed[0].units).toBe(1);
    expect(recovered.pages.map(p => p.week)).toEqual([1, 1]);
    const original = await readFile(cached, "utf8");
    const processed = { ...source, state: "processed" as const, processed: source.fingerprint };
    const pick = { concepts, sources: [processed], only: [source.id], reusePending: true };
    expect(await run(pick)).toMatchObject({ processed: [], failed: [{ id: source.id }], pages: [], touched: [] });
    expect(await readFile(cached, "utf8")).toBe(original);
    const failed = { ...processed, state: "failed" as const };
    const render = await run({ concepts, sources: [failed], step: "pages", weeksToRender: [1] });
    expect(render.pages.some(page => page.html.includes(quote))).toBe(true);
    read.mockResolvedValueOnce({ units: [{ concepts: ["C7"], quote: "Invented text" }] });
    expect((await run({ ...pick, sources: [failed] })).failed[0].error).toContain("failed validation");
    expect(await readFile(cached, "utf8")).toBe(original);

    // Old versions saved a successful receipt for an empty breakdown.
    await writeFile(cached, JSON.stringify({ ...JSON.parse(original), units: [] }));
    read.mockResolvedValueOnce(good);
    expect((await run({ concepts })).processed[0].units).toBe(1);
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("makes a file's breakdown again for a new concept tree, an explicit reprocess or an old cache", async () => {
    const notes = sources().filter((s) => s.id === "src-notes");
    let extracted = 0;
    const counting = async (file: string) => (extracted++, [await readFile(file, "utf8")]);
    const breakdowns = () => calls.filter((c) => c.startsWith("Pick passages from")).length;
    const run = (over: Partial<PipelineRequest>) => runPipeline(request({ sources: notes, commentary: false, ...over }), { root, agent, extract: counting, progress: () => {} });

    await run({});
    expect(breakdowns()).toBe(1);
    // Same file, same tree: reused.
    await run({});
    expect(breakdowns()).toBe(1);
    // Selecting a pending file in the board is not a forced refresh.
    await run({ only: ["src-notes"], reusePending: true });
    expect(breakdowns()).toBe(1);
    // A concept approved since: made again, and both old and new concepts' pages rebuilt.
    const grown = [...TREE, { id: "C5.3", label: "Equivalence classes", parent: "C5" }];
    const r = await run({ concepts: grown });
    expect(breakdowns()).toBe(2);
    expect(r.touched).toEqual(expect.arrayContaining(["C5.1", "C5.2"]));
    // Asked to reprocess it: made again even with the same tree, from the cached text.
    await run({ concepts: grown, only: ["src-notes"] });
    expect(breakdowns()).toBe(3);
    expect(extracted).toBe(1);
    // A cache from another version is never trusted.
    const cached = join(root, "CS1231S", ".padsync", "units", `${notes[0].fingerprint}.json`);
    await writeFile(cached, JSON.stringify({ ...JSON.parse(await readFile(cached, "utf8")), version: -1 }));
    await run({ concepts: grown });
    expect(breakdowns()).toBe(4);
    expect(JSON.parse(await readFile(cached, "utf8")).version).toBe(2);
  });

  it("prints a deck's code as code, extracting again text saved without its spaces only when the file is read again", async () => {
    const program = "boolean has(int x) {\n    for (int a : arr)\n        if (a == x) return true;\n    return false;\n}";
    const deck: PipelineRequest["sources"][number] = { id: "src-deck", path: "Week 5/L05.pdf", name: "L05.pdf", fingerprint: sha("deck"), class: "readable", state: "new", modifiedAt: 1 };
    const glued = "Search\nThis one looks at each:\nbooleanhas(intx){\nfor(inta:arr)\nif(a==x)returntrue;\nreturnfalse;\n}\nQ1. Write its body.\nreturntrue;";
    const saved = join(root, "CS1231S", ".padsync", "text", `${deck.fingerprint}.json`);
    await mkdir(join(saved, ".."), { recursive: true });
    await writeFile(join(root, "CS1231S", deck.path), "deck");
    const extract = vi.fn(async () => ({ pages: [`Search\nThis one looks at each:\n${program}\nQ1. Write its body.\nif (a == x)\n    return true;`], code: [[[2, 6], [8, 9]]] as [number, number][][] }));
    const reader: AgentTask = async ({ files }) => ({ units: String(files["source.txt"]).includes("boolean has") ? [
      { kind: "passage", concepts: ["C5.1"], title: "Search", quote: `This one looks at each: ${program}` },
      { kind: "problem", concepts: ["C5.1"], title: "Q1", quote: "Q1. Write its body.", solution: "if (a == x)" },
    ] : [{ kind: "passage", concepts: ["C5.1"], quote: "This one looks at each:" }] });
    const run = (over: Partial<PipelineRequest> = {}) => runPipeline(request({ sources: [deck], commentary: false, ...over }), { root, agent: reader, extract, progress: () => {} });

    // Read by the older extractor and never broken down: extracted again, once.
    await writeFile(saved, JSON.stringify({ pages: [glued] }));
    const { pages } = await run();
    expect(extract).toHaveBeenCalledTimes(1);
    for (const kind of ["reference", "overview"]) {
      const { html } = pages.find((p) => p.kind === kind)!;
      expect(html).toContain(`<p>This one looks at each:</p><pre><code>${program}</code></pre>`);
    }
    const lesson = pages.find((p) => p.kind === "reference")!;
    expect(lesson.html).toContain("<pre><code>if (a == x)\n    return true;</code></pre>");
    // The AI that grades the problem gets the program with its lines too.
    expect(lesson.solutions!["C5.1"]).toContain("> ```\n> if (a == x)\n>     return true;\n> ```");
    // Rendering the week again, or reading the file again now its code is known, needs no extraction.
    await run({ step: "pages" });
    await run({ only: [deck.id] });
    expect(extract).toHaveBeenCalledTimes(1);

    // A scan has no code to space, and text that can't be read again is still the file's text.
    await writeFile(saved, JSON.stringify({ pages: [glued], ocr: [1] }));
    await run({ only: [deck.id] });
    expect(extract).toHaveBeenCalledTimes(1);
    await writeFile(saved, JSON.stringify({ pages: [glued] }));
    extract.mockRejectedValueOnce(new Error("no uv"));
    expect((await run({ only: [deck.id] })).failed).toEqual([]);
    expect(extract).toHaveBeenCalledTimes(2);
  });

  it("transcribes a recording and files what the lecturer says under the concepts, cited by time", async () => {
    const transcribe = vi.fn(async () => ({ segments: [
      [0, 4.2, "Okay, let's start."],
      [65.5, 70, "So an equivalence relation is one that is reflexive,"],
      [70, 80.4, "symmetric and transitive, all three at once."],
      [81, 90, "Any questions about the midterm?"],
    ] as [number, number, string][] }));
    const lectern = vi.fn(async () => ({ module: "CS1231S", id: "ps-abc" }));
    answers["Okay, let's start"] = { units: [{ kind: "passage", concepts: ["C5.1"], title: "All three properties", quote: "So an equivalence relation is one that is reflexive, symmetric and transitive, all three at once." }] };
    const r = await runPipeline(request({ only: ["src-video"], commentary: false }), { root, agent, extract, progress: () => {}, transcribe, lectern });
    expect(r.processed).toEqual([expect.objectContaining({ id: "src-video", units: 1 })]);
    const b = JSON.parse(await readFile(join(root, "CS1231S", ".padsync", "units", `${sha("video")}.json`), "utf8"));
    expect(b.units[0]).toMatchObject({ t: 65.5, tEnd: 80.4 });
    expect(b.units[0].page).toBeUndefined();
    expect(r.pages[0].html).toContain('<figure class="quote lecture" data-source="src-video"');
    expect(r.pages[0].html).toContain("L09.mp4, 1:05–1:20 (transcript)");
    // It went into Lectern, words and all, and the quote links to the moment.
    expect(lectern).toHaveBeenCalledWith(expect.objectContaining({ course: "CS1231S", words: expect.arrayContaining([[65.5, 70, "So an equivalence relation is one that is reflexive,"]]) }));
    expect(r.pages[0].html).toContain('data-watch="/watch/CS1231S/ps-abc?t=65"');
    // The transcript is kept: processing it again doesn't transcribe again.
    await runPipeline(request({ only: ["src-video"], commentary: false, sources: sources().map((s) => ({ ...s, state: "changed" as const })) }), { root, agent, extract, progress: () => {}, transcribe, lectern });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(lectern).toHaveBeenCalledTimes(1);
  });

  it("puts figures and key frames on the pages, and leaves pictures out of a week too big for one result", async () => {
    answers["Week 5 notes"] = { units: [
      ...(answers["Week 5 notes"] as { units: unknown[] }).units,
      { kind: "figure", concepts: ["C5.2"], page: 1, title: "Classes partition A" },
    ] };
    const jpeg = (bytes: number) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(bytes, 7)]);
    let size = 2000;
    const figure = vi.fn(async (_f: string, _p: number, out: string) => writeFile(out, jpeg(size)));
    const fig = (await import("node:fs/promises")).mkdir;
    const ext = async (file: string) => ({ pages: [await readFile(file, "utf8")], figures: [1] });
    const deps = { root, agent, extract: ext, progress: () => {}, figure: async (f: string, p: number, out: string) => { await fig(join(out, ".."), { recursive: true }); await figure(f, p, out); } };
    let r = await runPipeline(request({ only: ["src-notes"], commentary: false }), deps);
    expect(figure).toHaveBeenCalledWith(expect.stringContaining("notes.md"), 1, expect.stringMatching(/figures\/[0-9a-f]{16}-p1\.jpg$/));
    const [ref, overview] = r.pages;
    expect(overview.html).toMatch(/<figure class="fig" data-source="src-notes"[^>]*>\n<img src="data:image\/jpeg;base64,/);
    const c52 = overview.html.slice(overview.html.indexOf('data-concept="C5.2"'));
    expect(c52.indexOf('class="fig"')).toBeLessThan(c52.indexOf('class="quote"'));
    expect(ref.html).toContain("<b>Classes partition A</b>");
    expect(r.warnings.filter((w) => w.includes("pictures"))).toEqual([]);

    // A huge picture: the Lesson loses its pictures first, then the Overview.
    await import("node:fs/promises").then((f) => f.rm(join(root, "CS1231S", ".padsync"), { recursive: true }));
    size = 1_000_000;
    r = await runPipeline(request({ only: ["src-notes"], commentary: false }), deps);
    expect(r.warnings).toContain("Week 5: left out the Lesson's pictures (too big for one result)");
    expect(r.pages[0].html).not.toContain("<img");
    expect(r.pages[1].html).toContain("<img");
  });

  it("keeps what reading a slide said its figure shows, when the slide has no caption for it", async () => {
    const name = "slopes.pdf";
    const source = { ...sources()[0], name, path: name, fingerprint: sha(name) };
    await writeFile(join(root, "CS1231S", name), name);
    const layers = ["A slope is the limit of a ratio, as ∫ is the limit of a sum.", "A partition cuts ∫ into pieces.\nFigure 2: four pieces."];
    const r = await runPipeline(request({ commentary: false, sources: [source] }), {
      root, progress: () => {}, extract: async () => ({ pages: layers, figures: [1, 1] }),
      pdfPages: async () => ({ "page-1.jpg": new Uint8Array([1]), "page-2.jpg": new Uint8Array([2]) }),
      agent: async (task) => task.phase === "maths"
        ? { "page-1.jpg": `${layers[0]}\n[Figure: a line touches a curve at P]`, "page-2.jpg": `${layers[1]}\n[Figure: a square cut in four]` }
        : { units: [
          { kind: "figure", concepts: ["C5.1"], page: 1, title: "Slope" }, { kind: "figure", concepts: ["C5.2"], page: 2, quote: "Figure 2: four pieces." },
          { kind: "passage", concepts: ["C5.1"], quote: "A slope is the limit of a ratio" },
        ] },
    });
    expect(r.failed).toEqual([]);
    const { units } = JSON.parse(await readFile(join(root, "CS1231S", ".padsync", "units", `${sha(name)}.json`), "utf8")) as { units: { title?: string; kind: string; quote: string; shows?: string }[] };
    expect(units.map((u) => [u.kind, u.quote, u.shows])).toEqual([
      ["figure", "", "a line touches a curve at P"], ["figure", "Figure 2: four pieces.", undefined], ["passage", "A slope is the limit of a ratio", undefined],
    ]);
  });

  it("opens the whole page under a lecture's unanswered exercise, for the student and not a model", async () => {
    const files = ([["Week 5/L05.pdf", "readable"], ["Tutorials/T05.pdf", "problem"], ["Textbooks/Epp.pdf", "readable"]] as const).map(([path, kind], i) =>
      ({ id: `src-${i}`, path, name: path.split("/")[1], fingerprint: sha(path), class: kind, state: "new" as const, modifiedAt: 1 }));
    for (const { path } of files) {
      await mkdir(join(root, "CS1231S", path, ".."), { recursive: true });
      await writeFile(join(root, "CS1231S", path), path);
    }
    const asked: string[] = [];
    const reader: AgentTask = async (task) => {
      asked.push(...Object.keys(task.files));
      const from = /L05|T05|Epp/.exec(String(task.files["source.txt"]))![0];
      return { units: [
        { kind: "passage", concepts: ["C5.1"], quote: `${from} compares two things at a time, and says which pairs belong together.` },
        { kind: "problem", concepts: ["C5.1"], title: `${from} quiz`, quote: `Is ${from} a relation?` },
        { kind: "problem", concepts: ["C5.1"], title: `${from} solved`, quote: `Is ${from} order a relation?`, solution: `Yes, ${from} on pairs.` },
      ] };
    };
    const paged = async (file: string) => {
      const from = /L05|T05|Epp/.exec(await readFile(file, "utf8"))![0];
      return [`${from} compares two things at a time, and says which pairs belong together.`, `Is ${from} a relation?`, `Is ${from} order a relation?\nYes, ${from} on pairs.`];
    };
    let slide = Buffer.from("the whole slide");
    const slides = vi.fn(async (_file: string, numbers: number[]) => Object.fromEntries(numbers.map((n) => [`page-${n}.jpg`, slide])));
    const run = (over: Partial<PipelineRequest> = {}) => runPipeline(request({ sources: files, commentary: false, ...over }), { root, agent: reader, extract: paged, slides, progress: () => {} });
    const label = "<summary>Original page, with any handwritten answer</summary>";

    const first = await run();
    expect(slides.mock.calls).toEqual([[join(root, "CS1231S", "Week 5/L05.pdf"), [2]]]);
    // Under the question wherever a page shows it, and under nothing else.
    const open = `<cite><details class="src" data-source="src-0" data-source-page="2">${label}\n<img src="data:image/jpeg;base64,${slide.toString("base64")}" alt="The whole of L05.pdf, p. 2"></details></div>`;
    for (const { html } of first.pages) {
      const [, ...shown] = html.split("<blockquote><p>Is L05 a relation?</p></blockquote>");
      expect(shown.length).toBeGreaterThan(0);
      expect(html.split(label)).toHaveLength(shown.length + 1);
      for (const after of shown) expect(after.replace(/^\s*<p class="cite">[^<]*<\/p>\s*/, "<cite>").startsWith(open)).toBe(true);
    }
    expect(asked.filter((name) => /\.(jpe?g|png|webp)$/.test(name))).toEqual([]);
    expect(first.warnings).toEqual([]);
    // Kept on this Mac: showing the week again renders nothing.
    const again: Partial<PipelineRequest> = { step: "pages", weeksToRender: [5], sources: files.map((s) => ({ ...s, state: "processed", processed: s.fingerprint })) };
    expect((await run(again)).pages.map((p) => p.html)).toEqual(first.pages.map((p) => p.html));
    expect(slides).toHaveBeenCalledTimes(1);

    // A page that can't be rendered, or doesn't fit an older padSync's one result, costs only itself.
    const figures = join(root, "CS1231S", ".padsync", "figures");
    await rm(figures, { recursive: true });
    slides.mockRejectedValueOnce(new Error("no uv"));
    const failed = await run(again);
    expect(failed.warnings).toEqual(["L05.pdf: its exercises are shown without their original pages (no uv)"]);
    slide = Buffer.alloc(1_000_000, 7);
    const big = await run(again);
    expect(big.warnings).toEqual(["Week 5: left out the original pages of its exercises (too big for one result)"]);
    for (const { pages } of [failed, big]) for (const { html } of pages) {
      expect(html).toContain("Is L05 a relation?");
      expect(html).not.toContain(label);
    }
  });

  it("shows the page a solution is on when its words can't be used, and not the question's own", async () => {
    const files = (["Week 5/L05.pdf", "Tutorials/T05.pdf"] as const).map((path, i) =>
      ({ id: `src-${i}`, path, name: path.split("/")[1], fingerprint: sha(path), class: i ? "problem" as const : "readable" as const, state: "new" as const, modifiedAt: 1 }));
    for (const { path } of files) {
      await mkdir(join(root, "CS1231S", path, ".."), { recursive: true });
      await writeFile(join(root, "CS1231S", path), path);
    }
    const from = (s: unknown) => /L05|T05/.exec(String(s))![0];
    const idea = (name: string) => `${name} says what it means to cover a shape.`;
    const pages = (name: string) => [
      `${idea(name)}\n${"A shape is covered when no part of it is left out. ".repeat(32)}\nQ1. What area does ${name} cover?`, `Solution. The area for ${name} is ∫ x dx = 8.`,
      `Q2. What length does ${name} cover?`, `Solution. The length for ${name} is 5.`,
      `Q3. What volume does ${name} cover?`, `Solution. The volume for ${name} is 7.`,
    ];
    let reads = 0;
    const reader: AgentTask = async (task) => {
      // The maths on page 2 never reads the same way twice, so its words aren't used.
      if (task.phase === "maths") return { "page-2.jpg": pages(from(task.label))[1].replace("8", String(++reads)) };
      const text = String(task.files["source.txt"]), name = from(text);
      const problem = (concept: string, what: string, solution: unknown) =>
        ({ kind: "problem", concepts: [concept], title: `${name} ${what}`, quote: /Q\d\. What /.exec(text.slice(0, text.indexOf(`What ${what} does`) + 5).slice(-9))![0] + `${what} does ${name} cover?`, solution });
      // The words the reader gave for the length's solution aren't there, only its place is.
      const [, block] = new RegExp(`\\[(\\d+)\\] Solution\\. The length for ${name}`).exec(text)!;
      return { units: [
        { kind: "passage", concepts: ["C5.1"], quote: idea(name) },
        problem("C5.1", "area", `Solution. The area for ${name} is`),
        problem("C5.1", "length", [Number(block), Number(block), "Answer. A length", "is six."]),
        problem("C5.2", "volume", `Solution. The volume for ${name} is`),
      ] };
    };
    const slides = vi.fn(async (_file: string, numbers: number[]) => Object.fromEntries(numbers.map((n) => [`page-${n}.jpg`, Buffer.from(`page ${n}`)])));
    const run = (over: Partial<PipelineRequest> = {}) => runPipeline(request({ sources: files, commentary: false, ...over }), { root, agent: reader, extract: async (file) => pages(from(file)), slides,
      pdfPages: async (_file, numbers) => Object.fromEntries(numbers.map((n) => [`page-${n}.jpg`, Buffer.from(`page ${n}`)])), progress: () => {} });

    const first = await run();
    expect(first.failed).toEqual([]);
    // Page 2's picture is there from reading it.
    expect(slides.mock.calls.map(([file, numbers]) => [from(file), numbers]).sort()).toEqual([["L05", [4]], ["T05", [4]]]);
    const lesson = first.pages.find((p) => p.kind === "reference")!.html;
    const section = (id: string) => lesson.slice(lesson.indexOf(`data-concept="${id}"`)).split("</section>")[0];
    for (const [i, name] of ["L05", "T05"].entries()) {
      // Where its words would be, and cited by its own page.
      const solution = (page: number, shown: string) => `<details class="solution" data-source="src-${i}" data-source-page="${page}"><summary>Solution</summary>${shown}<p class="cite">${name}.pdf, p. ${page}</p></details>`;
      for (const page of [2, 4])
        expect(section("C5.1")).toContain(solution(page, `<img src="data:image/jpeg;base64,${Buffer.from(`page ${page}`).toString("base64")}" alt="The whole of ${name}.pdf, p. ${page}">`));
      expect(section("C5.2")).toContain(solution(6, `<blockquote><p>Solution. The volume for ${name} is 7.</p></blockquote>`));
    }
    expect(lesson).not.toContain("∫");
    expect(lesson).not.toContain("with any handwritten answer");
    // The files do have a worked example for it.
    expect(section("C5.1")).not.toMatch(/have no [^.]*worked example/);
    // Shown again from what this Mac kept.
    const again = await run({ step: "pages", weeksToRender: [5], sources: files.map((s) => ({ ...s, state: "processed", processed: s.fingerprint })) });
    expect(again.pages.map((p) => p.html)).toEqual(first.pages.map((p) => p.html));
    expect(slides).toHaveBeenCalledTimes(2);
  });

  it("won't process a file that changed since the scan, and reports it", async () => {
    await writeFile(join(root, "CS1231S", "Week 5/notes.md"), NOTES + "\nMore.");
    const r = await runPipeline(request({ only: ["src-notes"] }), { root, agent, extract, progress: () => {} });
    expect(r.failed).toEqual([{ id: "src-notes", error: expect.stringContaining("changed since the last Update sources") }]);
    expect(calls).toEqual([]);
  });

  it("renders an emptied week as empty pages, so its old sections go to the orphan tray", async () => {
    const r = await runPipeline(request({ step: "pages", sources: [], weeksToRender: [5] }), { root, agent, extract, progress: () => {} });
    expect(r.pages.map((p) => p.html.includes("<section"))).toEqual([false, false]);
  });

  it("revises a week's saved lesson, or leaves it alone and says why", async () => {
    const pages = (over: Partial<PipelineRequest>) => request({ step: "pages", weeksToRender: [5], sources: sources("processed").map((s) => ({ ...s, processed: s.fingerprint })), ...over });
    const asked: string[] = [];
    const deps = { root, extract, progress: () => {}, jobId: "job-1", agent: async (task: Parameters<typeof agent>[0]) => {
      if (!task.files["draft.json"]) return agent(task);
      asked.push(String(task.files["draft.json"]));
      const { sections } = JSON.parse(asked.at(-1)!) as { sections: Record<string, { body: { n: number; t: string; cite?: string[] }[] }> };
      const say = sections["C5.1"].body.find((b) => b.t === "say")!;
      return { "C5.1": { body: [{ at: say.n, instead: true, t: "say", text: "Three properties make an equivalence relation.", cite: say.cite }] } };
    } };
    const revise = { instruction: "Shorter", concepts: ["C5.1"] };
    await runPipeline(request(), deps);
    const before = (await runPipeline(pages({}), deps)).pages[0].html;
    const got = await runPipeline(pages({ revise }), deps);
    expect(got.change).toBe("revise");
    expect(Object.keys(JSON.parse(asked[0]).sections)).toEqual(["C5.1"]);
    expect(got.pages[0].html).toContain("Three properties make an equivalence relation.");
    const section = (html: string, id: string) => html.slice(html.indexOf(`data-concept="${id}"`)).split("</section>")[0];
    expect(section(got.pages[0].html, "C5.2")).toBe(section(before, "C5.2"));
    // The review was discarded: the next page job goes on from the lesson before it.
    const after = await runPipeline(pages({ discarded: ["job-1"] }), deps);
    expect(after.change).toBeUndefined();
    expect(after.pages[0].html).toBe(before);

    await rm(join(root, "CS1231S", ".padsync", "compose"), { recursive: true });
    await expect(runPipeline(pages({ revise }), deps)).rejects.toThrow(/^Week 5 stays as it was: there is no finished lesson saved for/);
    for (const bad of [{ revise, weeksToRender: [5, 6] }, { revise, rewrite: {} }, { revise: { instruction: " " } }, { revise: { instruction: "x", concepts: ["C99"] } }])
      await expect(runPipeline(pages(bad), deps)).rejects.toThrow();
  });

  it("needs an approved tree to process", async () => {
    await expect(runPipeline(request({ concepts: [] }), { root, agent, extract, progress: () => {} })).rejects.toThrow("Approve");
  });
});

describe("pages", () => {
  it("puts past-year problems first and escapes what the files say", () => {
    const u = (over: Partial<PageUnit>): PageUnit => ({ id: "u", kind: "problem", concepts: ["C5.1"], quote: "q", solution: "True.", sourceId: "s", sourceName: "n.pdf", sourcePath: "n.pdf", sourceClass: "problem", ...over });
    const { html } = renderReference({
      course: "CS1231S", week: 5, concepts: [TREE[1]], tree: new Map(TREE.map((c) => [c.id, c])),
      units: new Map([["C5.1", [u({ id: "a", title: "T5 Q1", quote: "x < y & <script>" }), u({ id: "b", title: "PYP 2023 Q4", pastYear: true, page: 3 })]]]),
    });
    expect(html.indexOf("PYP 2023 Q4")).toBeLessThan(html.indexOf("T5 Q1"));
    expect(html).toContain("x &lt; y &amp; &lt;script&gt;");
    expect(html).toContain("n.pdf, p. 3");
    expect(html).toContain('<p class="crumbs" data-frame>C5 Relations</p>');
  });
});

describe("calendar", () => {
  const cal = { clientId: "id", refreshToken: "rt", timeZone: "Asia/Singapore" };

  function fakeGoogle(existing: unknown[]) {
    const calls: string[] = [];
    const f = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      const method = init?.method ?? "GET";
      if (u.includes("oauth2")) return Response.json({ access_token: "at" });
      calls.push(`${method} ${u.replace(/^.*\/events/, "")}`);
      if (method === "GET") return Response.json({ items: existing });
      return method === "DELETE" ? new Response(null, { status: 204 }) : Response.json({});
    });
    return { f: f as unknown as typeof fetch, calls };
  }

  it("adds, moves and deletes only the course's own events", async () => {
    const midterm = { key: "midterm", kind: "exam" as const, title: "Midterm", start: "2026-10-04T10:00+08:00" };
    const moved = googleEvent("CS1231S", { ...midterm, start: "2026-10-03T10:00+08:00" }, "Asia/Singapore");
    const { f, calls } = fakeGoogle([
      { id: "g1", ...moved },
      { id: "g2", ...googleEvent("CS1231S", { key: "L13", kind: "lecture", title: "Lecture 13", start: "2026-11-20" }, "Asia/Singapore") },
    ]);
    const count = await syncCalendar(cal, "CS1231S", [midterm, { key: "final", kind: "exam", title: "Final", start: "2026-11-28" }], f);
    expect(count).toEqual({ created: 1, updated: 1, deleted: 1 });
    expect(calls[0]).toBe("GET ?privateExtendedProperty=padsyncCourse%3DCS1231S&maxResults=2500");
    expect(calls.slice(1)).toEqual(["PUT /g1", "POST ", "DELETE /g2"]);
  });

  it("changes nothing when a course has no events (more likely a failed read)", async () => {
    const { f, calls } = fakeGoogle([{ id: "g1" }]);
    expect(await syncCalendar(cal, "CS1231S", [], f)).toEqual({ created: 0, updated: 0, deleted: 0 });
    expect(calls).toEqual([]);
  });

  it("makes all-day events a day long and timed ones an hour by default", () => {
    expect(googleEvent("C", { key: "k", kind: "other", title: "t", start: "2026-10-04" }, "Asia/Singapore")).toMatchObject({ start: { date: "2026-10-04" }, end: { date: "2026-10-05" } });
    expect(googleEvent("C", { key: "k", kind: "other", title: "t", start: "2026-10-04T10:00+08:00" }, "Asia/Singapore")).toMatchObject({ start: { dateTime: "2026-10-04T10:00:00+08:00" }, end: { dateTime: "2026-10-04T03:00:00.000Z" } });
  });
});

describe("lectern export", () => {
  it("adds the recording with concept chapters, and defers to the skill's copy of the same recording", async () => {
    const lib = await mkdtemp(join(tmpdir(), "padsync-lectern-"));
    const file = join(lib, "L09.mp4");
    await writeFile(file, "video");
    const words: [number, number, string][] = [[0, 1, "Okay"], [65.5, 66, "So"], [300, 301, "done"]];
    const units = [
      { kind: "passage" as const, concepts: ["C5.1"], title: "All three", t: 65.5, tEnd: 80 },
      { kind: "passage" as const, concepts: ["C5.1"], title: "Again", t: 90, tEnd: 95 },
      { kind: "problem" as const, concepts: ["C5.2"], title: "Example 2", t: 120, tEnd: 200 },
      { kind: "passage" as const, concepts: ["C5.2"], t: 210, tEnd: 220 },
    ];
    const labels = new Map([["C5.1", "Equivalence relations"], ["C5.2", "Partitions"]]);
    const r = await exportRecording({ library: lib, course: "CS1231S", file, fingerprint: "f".repeat(64), title: "L09.mp4", words, units, labels });
    expect(r).toEqual({ module: "CS1231S", id: "ps-ffffffffffff", existing: false });
    const src = JSON.parse(await readFile(join(lib, "CS1231S", "sources", "ps-ffffffffffff.json"), "utf8"));
    expect(src.chapters).toEqual([{ start: 65, title: "C5.1 Equivalence relations · All three" }, { start: 210, title: "C5.2 Partitions" }]);
    expect(src.examples).toEqual([expect.objectContaining({ label: "Example 2", start: 120, end: 200 })]);
    expect(await readFile(join(lib, "CS1231S", "media", "ps-ffffffffffff.mp4"), "utf8")).toBe("video");
    const mod = JSON.parse(await readFile(join(lib, "CS1231S", "module.json"), "utf8"));
    expect(mod.sources.map((s: { id: string; duration: number }) => [s.id, s.duration])).toEqual([["ps-ffffffffffff", 301]]);

    // The skill's version of a recording (same length) is used instead of adding another.
    await writeFile(join(lib, "CS1231S", "module.json"), JSON.stringify({ ...mod, sources: [{ id: "cs09", duration: 1800.4, order: 0 }, ...mod.sources] }));
    expect(await exportRecording({ library: lib, course: "CS1231S", file, fingerprint: "e".repeat(64), title: "L10.mp4", words, units, labels, duration: 1799 })).toEqual({ module: "CS1231S", id: "cs09", existing: true });
  });
});

describe("panopto", () => {
  it("lists the course's folders and downloads the recordings it hasn't got", async () => {
    const folder = await mkdtemp(join(tmpdir(), "padsync-panopto-"));
    const calls: string[][] = [];
    const run = (async (args: string[], opts: { onLine?: (l: string) => void }) => {
      calls.push(args);
      if (args.includes("--flat-playlist")) {
        return { code: 0, stderr: "", stdout: JSON.stringify({ entries: [
          { id: "aaaaaaaa-1", title: "CS1231S Lecture 9", url: "https://x.panopto.com/Panopto/Pages/Viewer.aspx?id=aaaaaaaa-1" },
          { id: "bbbbbbbb-2", title: "CS1231S Lecture 9" },
          { id: "cccccccc-3", title: "Locked" },
        ] }) };
      }
      const url = args.at(-1)!;
      if (url.includes("cccccccc")) return { code: 1, stdout: "", stderr: "ERROR: [Panopto] cccccccc-3: HTTP Error 403: Forbidden" };
      const out = args[args.indexOf("-o") + 1].replace(".%(ext)s", ".mp4");
      await mkdir(join(out, ".."), { recursive: true });
      await writeFile(out, "mp4");
      opts.onLine?.("[download]  57.3% of 300MiB");
      return { code: 0, stderr: "", stdout: `${out}\n` };
    }) as unknown as import("../bridge/panopto").YtDlp;
    const cfg = { browser: "chrome", courses: { CS1231S: ["https://x.panopto.com/Panopto/Pages/Sessions/List.aspx#folderID=f"] } };
    const lines: string[] = [];
    const r = await pullPanopto(cfg, "CS1231S", folder, { run, progress: (l) => lines.push(l) });
    expect(r.listed).toBe(3);
    expect(r.downloaded).toEqual(["Recordings/CS1231S Lecture 9.mp4", "Recordings/CS1231S Lecture 9 (bbbbbbbb).mp4"]);
    expect(r.errors).toEqual([expect.stringContaining("sign in to Panopto in chrome")]);
    expect(calls[0]).toEqual(expect.arrayContaining(["--cookies-from-browser", "chrome"]));
    expect(calls[2].at(-1)).toBe("https://x.panopto.com/Panopto/Pages/Viewer.aspx?id=bbbbbbbb-2");
    expect(lines).toContain("Panopto (1/3): CS1231S Lecture 9 · 50%");
    // Again: only the one that failed is tried.
    calls.length = 0;
    expect((await pullPanopto(cfg, "CS1231S", folder, { run })).downloaded).toEqual([]);
    expect(calls.map((c) => c.at(-1))).toEqual([cfg.courses.CS1231S[0], "https://x.panopto.com/Panopto/Pages/Viewer.aspx?id=cccccccc-3"]);
  });

  it("treats an empty folder Panopto refused as a sign-in problem", async () => {
    const folder = await mkdtemp(join(tmpdir(), "padsync-panopto-"));
    const run = (async () => ({ code: 0, stdout: JSON.stringify({ _type: "playlist", entries: [] }), stderr: "WARNING: [PanoptoList] f: Unable to download JSON metadata: HTTP Error 500: Internal Server Error" })) as unknown as import("../bridge/panopto").YtDlp;
    const r = await pullPanopto({ cookies: "~/c.txt", courses: { C: ["https://x.panopto.com/Panopto/Pages/Sessions/List.aspx#folderID=f"] } }, "C", folder, { run });
    expect(r.errors).toEqual([expect.stringContaining("export the cookies again")]);
  });

  it("explains failures", () => {
    expect(explain("ERROR: unable to download: .panobf3 not supported", {})).toMatch(/panobf/);
    expect(explain("ERROR: This video is only available for registered users", { cookies: "~/c.txt" })).toMatch(/export the cookies again/);
  });
});

describe("canvas", () => {
  it("downloads new and updated files and announcements, never over a file of yours", async () => {
    const folder = await mkdtemp(join(tmpdir(), "padsync-canvas-"));
    await mkdir(join(folder, "Canvas", "Lecture Notes"), { recursive: true });
    await writeFile(join(folder, "Canvas", "Lecture Notes", "L01.pdf"), "mine");
    let version = "2026-08-01";
    const f = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes("/folders")) return Response.json([{ id: 1, full_name: "course files/Lecture Notes" }]);
      if (u.includes("/files?")) {
        // Two pages, as Canvas sends them.
        if (!u.includes("page=2")) return new Response(JSON.stringify([{ id: 10, display_name: "L01.pdf", folder_id: 1, size: 3, updated_at: version, url: "https://c/dl/10" }]), { headers: { link: '<https://c/api/v1/courses/7/files?page=2&per_page=100>; rel="next"' } });
        return Response.json([{ id: 11, display_name: ".hidden/../x.pdf", folder_id: 1, size: 1, updated_at: "x", url: "https://c/dl/11" }, { id: 12, display_name: "Locked.pdf", folder_id: 1, size: 1, updated_at: "x", url: "https://c/dl/12", locked_for_user: true }]);
      }
      if (u.includes("/dl/")) return new Response(`file ${u.slice(-2)} ${version}`);
      if (u.includes("/announcements")) return Response.json([{ id: 5, title: "Midterm venue", message: "<p>MPSH&nbsp;1</p><p>Bring ID</p>", posted_at: "2026-09-30T02:00:00Z" }]);
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const cfg = { base: "https://c", token: "t", courses: { CS1231S: 7 } };
    const r = await pullCanvas(cfg, "CS1231S", folder, { fetch: f });
    expect(r).toMatchObject({ files: 2, downloaded: ["Canvas/Lecture Notes/L01 (Canvas).pdf", "Canvas/Lecture Notes/hidden-..-x.pdf"], announcements: 1, errors: [] });
    expect(await readFile(join(folder, "Canvas", "Lecture Notes", "L01.pdf"), "utf8")).toBe("mine");
    expect(await readFile(join(folder, "Canvas", "Announcements", "2026-09-30 Midterm venue.md"), "utf8")).toContain("MPSH 1\nBring ID");
    // Nothing new: nothing downloaded. A newer version replaces Canvas's copy, at the same path.
    expect((await pullCanvas(cfg, "CS1231S", folder, { fetch: f })).downloaded).toEqual([]);
    version = "2026-08-02";
    expect((await pullCanvas(cfg, "CS1231S", folder, { fetch: f })).downloaded).toEqual(["Canvas/Lecture Notes/L01 (Canvas).pdf"]);
  });

  it("helpers", () => {
    expect(safeName("../.env")).toBe("-.env");
    expect(nextLink('<a>; rel="current",<b>; rel="next"')).toBe("b");
    expect(htmlToText("<ul><li>One</li><li>Two &amp; three</li></ul>")).toBe("- One\n- Two & three");
  });
});

describe("extracted text", () => {
  it("drops control characters an agent would take for binary, and reads the Symbol font", async () => {
    const { cleanText } = await import("../bridge/pipeline");
    expect(cleanText("a\u0000b\u0012c\fd")).toBe("a b c\nd");
    // ∀x ∃y, and a probability tutorial's card suits.
    expect(cleanText("x y:  ")).toBe("∀x ∃y: ♣♦♥♠ ⇒");
    expect(cleanText("tab\tand\nnewline stay; é and — too")).toBe("tab\tand\nnewline stay; é and — too");
  });
});

describe("readable lecture clips", () => {
  it("drops fillers and stutters, and leaves meaning alone", () => {
    expect(readable("Um, so the the relation R is, uh, reflexive. Uh we we say it's symmetric.")).toBe("So the relation R is reflexive. We say it's symmetric.");
    expect(readable("He said that that was wrong, and we had had enough.")).toBe("He said that that was wrong, and we had had enough.");
    expect(readable("Umbrella terms are fine. Ahmed asked about the error term.")).toBe("Umbrella terms are fine. Ahmed asked about the error term.");
  });
});

// PS-035: cancelling or timing out the extractor stops everything it started.
describe("runGroup", () => {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  /** A launcher that starts a child ignoring SIGTERM (so only SIGKILL stops it) and notes both pids. */
  async function launcher() {
    const dir = await mkdtemp(join(tmpdir(), "padsync-group-"));
    const pids = join(dir, "pids");
    return { pids, args: ["-c", `trap "" TERM; sleep 30 & echo "$$ $!" > "${pids}"; wait`] };
  }
  const readPids = async (file: string) => {
    for (let i = 0; i < 200; i++) {
      const text = await readFile(file, "utf8").catch(() => "");
      if (text.trim().split(" ").length === 2) return text.trim().split(" ").map(Number);
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error("the launcher never started");
  };
  const gone = async (pid: number) => {
    // A killed process may wait a moment to be reaped by launchd.
    for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 5));
    return !alive(pid);
  };

  it("cancels the launcher and what it started before settling", async () => {
    const { pids, args } = await launcher();
    const abort = new AbortController();
    const run = runGroup("sh", args, { signal: abort.signal, graceMs: 50 });
    const [shell, child] = await readPids(pids);
    abort.abort();
    await expect(run).rejects.toThrow("cancelled");
    expect(await gone(shell)).toBe(true);
    expect(await gone(child)).toBe(true);
  });

  it("times out the launcher and what it started before settling", async () => {
    const { pids, args } = await launcher();
    const run = runGroup("sh", args, { timeoutMs: 80, graceMs: 50 });
    const [shell, child] = await readPids(pids);
    await expect(run).rejects.toThrow(/timed out/);
    expect(await gone(shell)).toBe(true);
    expect(await gone(child)).toBe(true);
  });

  it("starts nothing when already cancelled", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(runGroup("sh", ["-c", "exit 0"], { signal: abort.signal })).rejects.toThrow("cancelled");
  });
});
