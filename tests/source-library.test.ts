import { createHash } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BREAKDOWN_VERSION, runPipeline, writeJson, type PipelineSource, type AgentTask } from "../bridge/pipeline";
import {
  indexText,
  mapPassages,
  nearbySources,
  visualTopics,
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

it("keeps Week 1 lecture originals with an undated topic even when the router abstains", async () => {
  await mkdir(join(root, "T1"));
  await writeFile(join(root, "T1", source.path), "file");
  const concepts = [{ id: "C1", label: "Binary search" }, second,
    ...Array.from({length: 8}, (_, i) => ({ id: "C" + (i+3), label: "Other topic " + i, week: 1 }))];
  const request = {version: 3, course: "T1", step: "process", weeks: [{n:1},{n:2}],
    concepts, teaching: "balanced", commentary: false, sources: [source], sourceWeeks: {a: 1}, weekScope: [1]};
  const agent = vi.fn<AgentTask>(async task => {
    expect(task.phase).toBe("assign");
    expect(JSON.stringify(task.files)).not.toContain(second.label);
    return {matches:[{page:2,topics:["C2"]}]};
  });
  const deps = {root, progress, agent, extract: async () => ({
    pages:[quote,"Continuation",quote,"Diagram"], figures:[1,1,1,1], ocr:[2,4],
  }), pdfPages: async (_:string, ns:number[]) => Object.fromEntries(ns.map(n=>["page-"+n+".jpg", Buffer.from("image")]))};
  const result = await runPipeline(request,deps);
  expect(result.failed).toEqual([]);
  expect(result.skipped).toEqual([]);
  expect(result.processed).toMatchObject([{units:4}]);
  expect(result.pages.map(p=>p.week)).toEqual([1,1]);
  expect(result.pages[0].html).toContain("Binary search");
  expect(result.pages[0].html).not.toContain("Insertion sort");
  expect(concepts[0]).not.toHaveProperty("week");
  const again = await runPipeline({...request,step:"pages",sources:[{...source,state:"processed",processed:source.fingerprint}],
    sourceWeeks:undefined,weeksToRender:[1]},deps);
  expect(again.pages[0].html).toContain("Binary search");
  expect(agent).toHaveBeenCalledTimes(1);
});

it("does not fill a gap across different sections, weeks or unselected pages", async () => {
  const matches = new Map([[1,["C1"]],[3,["C2"]]]);
  const result = await visualTopics([topic,second], ["","","","",""],[1,2,3,5],matches,"Slides",async()=>({matches:[]}),{lecture:true});
  expect([...result]).toEqual([...matches]);
});

it("files a deck's slides under what each teaches, not a heading or a topic it only names", async () => {
  const tree = [{ id: "C1", label: "Vectors", week: 1 }, { id: "C1.1", label: "Vectors as arrows", week: 1, parent: "C1" },
    { id: "C1.2", label: "Dot product", week: 1, parent: "C1" }, { id: "C1.3", label: "Angles", week: 1, parent: "C1" }];
  // The heading is on every slide, and slide 2 mentions the next topic.
  const matches = new Map([[1, ["C1"]], [2, ["C1", "C1.2"]], [3, ["C1", "C1.2"]], [4, ["C1", "C1.3"]]]);
  let offered: { id: string; section?: string }[] = [];
  const result = await visualTopics(tree, ["a", "b", "c", "d"], [1, 2, 3, 4], matches, "Slides", async ({ files }) => {
    const { topics, hints } = JSON.parse(files["hints.json"] as string);
    offered = topics;
    expect(hints.map((h: { page: number }) => h.page)).toEqual([1, 2, 3, 4]);
    return { matches: [{ page: 1, topics: ["C1"] }, { page: 2, topics: ["C1.1"] }, { page: 3, topics: ["C1.2"] }] };
  });
  expect(offered.map((t) => [t.id, t.section])).toEqual([["C1.1", "Vectors"], ["C1.2", "Vectors"], ["C1.3", "Vectors"]]);
  // Slide 4 wasn't placed, so the topic it names is the best there is; slide 1 names only the heading.
  expect([...result].sort()).toEqual([[2, ["C1.1"]], [3, ["C1.2"]], [4, ["C1.3"]]]);
  // In a lecture a title goes with the slide after it, never to a section of its own.
  const deck = await visualTopics(tree, ["a", "b", "c", "d"], [1, 2, 3, 4], matches, "Slides",
    async () => ({ matches: [{ page: 2, topics: ["C1.1"] }, { page: 3, topics: ["C1.2"] }] }), { lecture: true });
  expect(deck.get(1)).toEqual(["C1.1"]);
});

it("does not place an undated topic solely because the syllabus is short", async () => {
  const result = await visualTopics([topic], ["Unknown"], [1], new Map(), "Slides",
    async()=>({matches:[]}), {lecture:true,hasUndated:true});
  expect(result.size).toBe(0);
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
      expect(input.claims).toHaveLength(1);
      expect(input.claims[0].text).toBe("Never true.");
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
          { t: "say", origin: "derived", text: "Never true.", uncertain:true, cite: ["p1"] },
          { t: "say", origin: "derived", text: "Unknown source.", cite: ["p1", "s99"] },
        ],
        preview: { text: "Search sorted arrays and count the steps.", cite: ["s1", "p1"] },
        recall: [{ q: "How many?", a: "An unsupported answer", cite: ["p1"] }],
      },
      week: { summary: { text: "Halve the interval.", cite: ["C1"] } },
      missing: [{ concept: "C1", reason: "No official key." }, { concept: "C1", reason: "No official key." }],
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
    label: "Week 2",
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
  // The third call is the second look at the sentence whose source doesn't exist (bridge/second-look.ts).
  expect(stages).toEqual(["write", "write", "write", "check"]);
  expect(writing.composed.get("C1")?.preview?.cite).toEqual(["u", "p"]);
  expect(writing.composed.get("C1")?.recall).toEqual([]);
  expect(page.html).toContain("AI example");
  expect(page.html).toContain("AI derivation");
  expect(page.html).not.toMatch(/Never true|Unknown source/);
  expect(page.solutions).toEqual({});
  expect(warnings.filter(w => w.includes("No official key"))).toEqual(["Week 2 · C1 · source note · No official key."]);
  expect(writing.week.summary?.text).toContain("Halve");
  await writeWeek(options);
  expect(stages).toHaveLength(4);
  expect(needsReview({ key: "a", text: "Try it.", origin: "generated", cites: [{ source: "s", text: quote }] })).toBe(
    false,
  );
});

it("drops symbolic contradictions locally without asking another model", async () => {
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
    agent: async (task) => {
      expect(task.phase).toBe("write");
      return { C1: { body: [{ t: "say", origin: "derived", text: "\\(y'=2\\)", cite: ["p1"] }] } };
    },
  });
  expect(writing.composed.get("C1")?.body).toEqual([]);
  expect(writing.composed.get("C1")?.report?.rejected[0].why).toContain("symbolic");
});

it.each(["balanced", "learning"])("sends only admitted images once and never builds grading keys in %s", async teaching => {
  await mkdir(join(root, "T1"));
  const sheets = ["Week 1 qns.pdf", "Week 1 solns.pdf"].map((name, i) => ({
    ...source, name, path:name, id:String(i), fingerprint:createHash("sha256").update(name).digest("hex")
  }));
  for(const s of sheets) await writeFile(join(root, "T1", s.path), s.name);
  const options = {
    version:3, course:"T1", step:"process", teaching, commentary:true,
    // Simulate a saved plan from before the change.
    inkDetail:"complete", handwriting:"balanced", quality:{wholeMathsPages:true},
    sources:sheets, weeks:[{n:1},{n:2}], concepts:[topic,second], weekScope:[1],
    pageRanges:{"0":"2","1":"2"}, sourceWeeks:{"0":1,"1":1}
  };
  const stages:string[] = [];
  const renders:number[][]=[];
  const deps = {
    root, progress,
    extract:async()=>({pages:["NEVER send this page", "This is OCR, with a corrupted formula x = 2 and one more sentence."],ocr:[2]}),
    pdfPages:async(file:string,pages:number[])=>{
      renders.push(pages);
      return {"page-2.jpg":Buffer.from(file.endsWith("qns.pdf")?"question":"answer")};
    },
    ink:async()=>{throw Error("Unexpected handwriting task")},
    agent: (async task=>{
      stages.push(task.phase!);
      expect(task.images).toHaveLength(2);
      expect(JSON.stringify(task.files)).not.toMatch(/NEVER|corrupted|Insertion sort/);
      const [concept]=JSON.parse(String(task.files["concepts.json"]));
      const pages=JSON.parse(String(task.files["pages.json"]));
      const question=concept.sources.find((s:{pageIndex:number})=>pages[s.pageIndex-1].material==="question");
      const answer=concept.sources.find((s:{pageIndex:number})=>pages[s.pageIndex-1].material==="answer");
      expect(String(task.files[pages[question.pageIndex-1].image])).toBe("question");
      return {C1:{body:[
        {t:"say",origin:"derived",question:"Find the midpoint",text:"Halve the interval.",cite:[question.id]},
        {t:"say",origin:"derived",question:"Copied key",text:"Bad answer",cite:[answer.id]},
        {t:"say",text:"Invisible",cite:["s99"]}
      ],preview:{text:"Find a midpoint.",cite:[question.id]}},week:{summary:{text:"Search.",cite:["C1"]}}};
    }) as AgentTask
  };
  for(const step of ["process","process","pages"]){
    const r=await runPipeline(step==="pages"?{...options,step,weeksToRender:[1],
      sources:sheets.map(s=>({...s,processed:s.fingerprint,state:"processed",readParts:["2"]}))}:options,deps);
    expect(r.failed).toEqual([]);
    expect(r.inkReviews).toBeUndefined();
    const ref=r.pages.find(p=>p.kind==="reference")!;
    expect(ref?.html).toContain("Practice from sources");
    expect(ref.html).toContain("AI derivation");
    expect(ref.html).not.toMatch(/Bad answer|Invisible|corrupted|Insertion sort/);
    expect(ref.solutions).toEqual({});
    expect(r.report?.weeks[0].concepts[0].coverage).toMatchObject({practice:true,example:true});
    expect(r.pages.every(p=>p.week===1)).toBe(true);
  }
  // Written once and looked at once more for what it cited wrongly; never again after that.
  expect(stages).toEqual(["write", "write"]);
  expect(renders).toEqual([[2],[2]]);
});

it("bounds a long worksheet without losing later questions or caching a partial failure", async()=>{
  const units:PageUnit[]=Array.from({length:14},(_,i)=>({...unit,id:"u"+i,kind:"figure",quote:"",visual:"question",image:"data:image/jpeg;base64,YQ==",page:i+1}));
  const seen:number[][]=[];
  let broken=true;
  const opts={
    concepts:[topic],tree,units:()=>units,cacheDir:root,progress,warnings:[],label:"Test",writers:1,
    teaching:"balanced" as const,inspect:async(u:PageUnit)=>Buffer.from([u.page!]),
    agent:(async task=>{
      expect(task.phase).toBe("write");
      const numbers=task.images!.map(n=>(task.files[n] as Uint8Array)[0]);
      seen.push(numbers);
      if (broken && seen.length===2) throw Error("simulated timeout");
      const [row]=JSON.parse(String(task.files["concepts.json"]));
      return {C1:{body:row.sources.map(({id,pageIndex}:{id:string;pageIndex:number})=>({
        t:"say",question:"Exercise "+numbers[pageIndex-1],origin:"derived",text:"Working.",cite:[id]
      }))}};
    }) as AgentTask
  };
  expect((await writeWeek(opts)).composed.get("C1")?.body.length).toBe(7);
  broken=false;
  seen.length=0;
  const recovered=await writeWeek(opts);
  expect(seen.map(v=>v.length)).toEqual([7,7]);
  expect(seen.flat().sort((a,b)=>a-b)).toEqual(units.map(u=>u.page));
  expect(recovered.composed.get("C1")?.body.length).toBe(14);
  await writeWeek(opts);
  expect(seen.length).toBe(2);
});

it("sends only the flagged image to the reviewer and retries a failed review on the next update", async()=>{
  const units:PageUnit[]=[1,2].map(page=>({...unit,id:"u"+page,page,kind:"figure",visual:"page",quote:"",image:"data:image/jpeg;base64,YQ=="}));
  const stages:string[]=[];
  const options={
    concepts:[topic],tree,units:()=>units,cacheDir:root,progress,warnings:[],label:"Test",
    teaching:"learning" as const,inspect:async(u:PageUnit)=>Buffer.from([u.page!]),
    agent:(async task=>{
      stages.push(task.phase!);
      if(task.phase==="check"){
        expect(task.images).toHaveLength(1);
        expect(task.files[task.images![0]]).toEqual(Buffer.from([2]));
        if(stages.length===2)throw Error("simulated failure");
        return {reject:[]};
      }
      return {C1:{body:[
        {t:"say",text:"Routine calculation.",cite:["s1"]},
        {t:"say",text:"The exam requires a proof.",cite:["s2"]}
      ]}};
    }) as AgentTask
  };
  const first=await writeWeek(options);
  expect(first.composed.get("C1")?.body).toEqual([{t:"say",text:"Routine calculation.",cite:["u1"]}]);
  expect((await writeWeek(options)).composed.get("C1")?.body).toHaveLength(2);
  await writeWeek(options);
  expect(stages).toEqual(["write","check","write","check"]);
});

it("shares only matching instructional evidence from the same week's parent and siblings", () => {
  const child = { id: "C1.1", parent: "C1", label: "Binary search" };
  const sibling = { ...child, id: "C1.2" };
  const later = { ...child, id: "C1.3", week: 2 };
  const candidates: PageUnit[] = [
    unit, { ...unit, id: "clip", sourceClass: "video", concepts: [sibling.id], t: 90 },
    { ...unit, id: "already", concepts: [topic.id, child.id] },
    { ...unit, id: "later", concepts: [later.id] },
    { ...unit, id: "unrelated", concepts: ["C2"] },
    { ...unit, id: "off-topic", quote: "Insertion sort" },
    { ...unit, id: "question", kind: "problem" },
    { ...unit, id: "key", kind: "figure", visual: "answer" },
    { ...unit, id: "solutions", sourcePath: "solutions.pdf" },
    { ...unit, id: "unverified", originalPage: true },
  ];
  const nearby = nearbySources([topic, child, sibling, later, { ...second, week: 1 }], candidates,
    id => id === later.id ? 2 : 1, new Map());
  expect(nearby.get(child.id)?.map(u => u.id)).toEqual(["u", "clip"]);
  expect(nearby.get(later.id)).toEqual([]);
  expect(unit.concepts).toEqual(["C1"]);
});

it.each(["balanced", "learning"])("rebuilds outline children from saved originals with local citations in %s", async teaching => {
  const work = join(root, "T1", ".padsync");
  const fp = source.fingerprint;
  const pages = ["Vectors and matrices", "Velocity is a vector\nprivate routing hint", "Vectors as arrows", "Vectors out of range"];
  const units = pages.map((_, i) => ({
    id: "u" + i, kind: "figure", quote: "", visual: "page", page: i + 1, sourceWeek: 1,
    concepts: i ? ["C1"] : ["C1", "C1.1", "C1.4"], image: fp.slice(0,16) + "-v" + (i+1) + ".jpg",
  }));
  await writeJson(join(work, "text", fp + ".json"), { pages });
  await writeJson(join(work, "units", fp + ".json"), { version: BREAKDOWN_VERSION, fingerprint: fp, units, solutionsWhole: true });
  await mkdir(join(work, "figures"));
  for (const u of units) await writeFile(join(work, "figures", u.image), Buffer.from([u.page]));
  const req = {
    version: 3, course: "T1", step: "pages", teaching, weeks: [{ n: 1 }], weeksToRender: [1], weekScope: [1],
    sources: [{ ...source, state: "processed", processed: fp }], sourceWeeks: { a: 1 }, pageRanges: { a: "1-3" },
    concepts: [{ id: "C1", label: "Vectors" }, { id: "C1.1", label: "Geometric vectors", parent: "C1" },
      { id: "C1.4", label: "Matrices", parent: "C1" }],
  };
  const agent = vi.fn<AgentTask>(async task => {
    expect(task.phase).toBe("write");
    if (task.outFile === "diagrams.json") {
      expect(task.files["illustrate.json"]).toContain("Velocity has direction.");
      expect(task.files["illustrate.json"]).not.toMatch(/private routing hint|Borrowed an invalid ID|outline lists matrices/);
      return { diagrams: [] };
    }
    expect(task.images).toHaveLength(3);
    expect(task.files["concepts.json"]).not.toContain("private routing hint");
    const [parent, vectors, matrices] = JSON.parse(String(task.files["concepts.json"]));
    expect(vectors.sources).toEqual(parent.sources.map((s: object) => ({ ...s, mainly_about: "C1" })));
    expect(matrices.sources).toEqual([vectors.sources[0]]);
    expect(task.prompt("dir")).toContain("outline_only");
    return {
      C1: { body: [{ t: "say", text: "Introduction.", cite: ["s1"] }] },
      "C1.1": { body: [{ t: "say", text: "Velocity has direction.", cite: ["s2", "s3"] }] },
      "C1.4": { body: [{ t: "say", text: "The outline lists matrices.", cite: ["s1"] },
        { t: "say", text: "Borrowed an invalid ID.", cite: ["s2"] }] },
      missing: [{ concept: "C1.4", kind: "outline_only", cite: ["s1"] }],
    };
  });
  for (let i = 0; i < 2; i++) {
    const result = await runPipeline(req, { root, progress, agent, extract: async () => { throw Error("unexpected reread"); } });
    const reference = result.pages.find(p => p.kind === "reference")!;
    expect(result.warnings.join(" ")).toContain("C1.4 · Matrices · Mentioned only in notes.pdf, p. 1");
    expect(result.warnings.join(" ")).not.toMatch(/missing evidence|showed no sources/);
    expect(reference.html).toContain("Velocity has direction.");
    expect(JSON.stringify(reference.semantic)).toContain('"units":["u1","u2"]');
    expect(reference.html).not.toContain("Borrowed an invalid ID");
  }
  expect(agent.mock.calls.map(([task]) => task.outFile)).toEqual(["composed.json", "diagrams.json"]);
});

// "C1.6: not written (Original unavailable: Chapter2_2026_YISS Week 2.pdf, p. 6)", in a run of Week 1 alone.
it.each([["a topic it shares", "C1.1"], ["an old topic one of this week's took over", "C1.9"]])(
  "writes a week without another week's slide, filed under %s", async (_, shared) => {
    const work = join(root, "T1", ".padsync");
    const later = { ...source, id: "b", name: "Week 2.pdf", path: "Week 2.pdf", fingerprint: createHash("sha256").update("b").digest("hex") };
    for (const [s, concepts] of [[source, ["C1.1"]], [later, ["C2.1", shared]]] as const) {
      const fp = s.fingerprint;
      const image = fp.slice(0, 16) + "-v1.jpg";
      await writeJson(join(work, "text", fp + ".json"), { pages: ["Slide of " + s.name] });
      await writeJson(join(work, "units", fp + ".json"), { version: BREAKDOWN_VERSION, fingerprint: fp, solutionsWhole: true,
        units: [{ id: "u-" + s.id, kind: "figure", quote: "", visual: "page", page: 1, concepts, image }] });
      await mkdir(join(work, "figures"), { recursive: true });
      await writeFile(join(work, "figures", image), Buffer.from(s.id));
    }
    const agent = vi.fn<AgentTask>(async task => {
      if (task.phase === "summary") return {};
      expect(JSON.stringify(task.files)).not.toContain("Week 2.pdf");
      return { "C1.1": { body: [{ t: "say", text: "An arrow has a direction.", cite: ["s1"] }], preview: { text: "Arrows.", cite: ["s1"] } } };
    });
    const result = await runPipeline({
      version: 3, course: "T1", step: "pages", teaching: "balanced", weeks: [{ n: 1 }, { n: 2 }], weeksToRender: [1], weekScope: [1],
      sources: [source, later].map(s => ({ ...s, state: "processed", processed: s.fingerprint })), sourceWeeks: { a: 1, b: 2 },
      concepts: [{ id: "C1", label: "Vectors", week: 1 }, { id: "C1.1", label: "Arrows", parent: "C1" },
        { id: "C2", label: "Systems", week: 2 }, { id: "C2.1", label: "Augmented matrices", parent: "C2" }], retired: { "C1.9": ["C1.1"] },
    }, { root, progress, agent, extract: async () => { throw Error("unexpected reread"); } });
    expect(result.warnings.join(" ")).not.toMatch(/not written|unavailable/);
    const { html } = result.pages.find(p => p.kind === "reference")!;
    expect(html).toContain("An arrow has a direction.");
    expect(html).not.toContain("Week 2.pdf");
  });

it("reports an outline once without a second failure and clears it when another batch teaches the topic", async () => {
  const slides: PageUnit[] = Array.from({length:13}, (_, i) => ({
    ...unit, id: "slide" + i, page: i+1, kind: "figure", quote: "", visual: "page", image: "x",
  }));
  const options = {
    teaching: "balanced" as const, concepts: [topic], tree, cacheDir: root, label: "w", progress,
    inspect: async () => Buffer.from("image"),
    agent: (async task => String(task.files["concepts.json"]).includes('"id":"s1"')
      ? { missing: [{ concept: "C1", kind: "outline_only", cite: ["s1"] }] }
      : { C1: { body: [{ t: "say", text: "Halve the interval.", cite: ["s13"] }] } }) as AgentTask,
  };
  const warnings: string[] = [];
  await writeWeek({ ...options, units: () => slides.slice(0,12), warnings });
  expect(warnings).toEqual([expect.stringContaining("Mentioned only")]);
  const next: string[] = [];
  const written = await writeWeek({ ...options, units: () => slides, warnings: next });
  expect(written.composed.get("C1")?.body).toHaveLength(1);
  expect(next).toEqual([]);
});
