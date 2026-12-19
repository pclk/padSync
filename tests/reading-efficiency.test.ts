import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { agree } from "../bridge/math-pages";
import { applyVerdict, checkComposed, evidenceFor, reviewEffort, sameFormula, verifyClaims, writeWeek } from "../bridge/compose";
import { pageEntry, pageKeys, prosePrefix } from "../bridge/page-reuse";
import { batchReadings } from "../bridge/reading-batches";
import { joinAnswers } from "../bridge/pairs";
import { scoreCoverage, type GenerationReport } from "../bridge/report";
import type { AgentTask } from "../bridge/pipeline";
import type { PageUnit } from "../bridge/pages";

const dirs: string[] = [];
async function temp() {
  const dir = await mkdtemp(join(tmpdir(), "padsync-reuse-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

type Task = Parameters<AgentTask>[0];
function task(id: string, maths = false): Task {
  return {
    source: { id, name: id + ".pdf" }, phase: maths ? "maths" : "breakdown",
    label: "Read: " + id, outFile: maths ? "pages.json" : "units.json", prompt: () => "",
    ...(maths ? { images: ["page-2.jpg"], files: { "page-2.jpg": Buffer.from(id) } }
      : { files: { "concepts.json": "[]", "source.txt": id, "source.md": "lecture" } }),
  };
}

it("batches a week, retries a missing slot alone, and keeps weeks, escalation and cancellation separate", async () => {
  const calls: Task[] = [];
  const { enqueue } = batchReadings(async t => {
    calls.push(t);
    if (!t.source) return { units: [{ slot: 0, units: ["first"] }] };
    return { units: [t.source.id] };
  }, 1);
  const stop = new AbortController();
  const cancelled = enqueue(1, task("cancel"), stop.signal);
  stop.abort();
  const rejection = expect(cancelled).rejects.toThrow();
  const results = await Promise.all([enqueue(1, task("a")), enqueue(1, task("b")), enqueue(2, task("c")),
    enqueue(1, { ...task("d"), escalate: true })]);
  await rejection;
  expect(results).toEqual(["first","b","c","d"].map(id => ({ units: [id] })));
  expect(calls).toHaveLength(4);
  expect(JSON.parse(String(calls.find(c => !c.source)!.files["sources.json"])).map((x: {text:string}) => x.text)).toEqual(["a","b"]);
});

it("maps same-numbered images back to their own source and releases a peer on early exit", async () => {
  const { enqueue, finish } = batchReadings(async t => t.images
    ? Object.fromEntries(t.images.map(name => [name, String(t.files[name])])) : t.source?.id, 1);
  expect(await Promise.all(["a","b"].map(id => enqueue(1, task(id,true))))).toEqual([{"page-2.jpg":"a"},{"page-2.jpg":"b"}]);
  const next = enqueue(1, task("a"));
  finish("b");
  expect(await next).toBe("a");
});

const topic = { id: "C1", label: "Limits", week: 1 };
const tree = new Map([[topic.id,topic]]);
function unit(id: string, quote: string, extra: Partial<PageUnit> = {}): PageUnit {
  return { id, kind:"passage", quote, page:1, sourceId:"notes", sourceName:"Notes", sourcePath:"Notes.pdf",
    concepts:["C1"], sourceClass:"readable", ...extra };
}
it("keeps different operators, functions and variables distinct even in long shared prose", () => {
  const intro = "On this page we differentiate the following expression. ".repeat(14);
  for (const [a,b] of [["\\(x^2\\sin x\\)", "\\(x^2\\tan x\\)"],["x + 3","y + 3"],["x^2","x_2"]]) {
    expect(agree(intro+a,intro+b)).toBe(false);
    expect(sameFormula(intro+a,intro+b)).toBe(false);
  }
  expect(agree("\\(\\frac{x}{y}\\)", "\\(\\dfrac{x}{y}\\)")).toBe(true);
});

it("requires the same visible page, text and teaching context and excludes uncertain working", () => {
  const quote = "What is the limit?";
  const keys = (week=1,digest="a") => pageKeys({1:{digest}}, [quote], "tree", week, new Set());
  expect(keys().get(1)).not.toBe(keys(2).get(1));
  expect(keys().get(1)).not.toBe(keys(1,"edit").get(1));
  const q = { id:"q", kind:"problem" as const, concepts:["C1"], quote, page:1 };
  expect(pageEntry(keys(),1,[q],quote,true)?.key).toBe(keys().get(1));
  expect(pageEntry(keys(),1,[{...q,solution:"next page"}],quote,true)).toBeUndefined();
  expect(pageEntry(keys(),1,[{...q,originalPage:true}],quote,true)).toBeUndefined();
  const question = unit("q", quote, {kind:"problem"});
  const a = {...question,sourceId:"answer",solution:"untrusted",originalPage:true};
  joinAnswers([question,a],new Map([["answer","notes"]]));
  expect(question.solution ?? a.solution).toBeUndefined();
  const prefix = "This introduction consists entirely of plain text and has a safe margin.";
  const text = prefix+"\nCalculate the limit of this expression.";
  expect(prosePrefix({digest:"a",cut:0.4,prefix},text)).toBe(prefix+"\n");
  expect(prosePrefix({digest:"a",cut:0.4,prefix:prefix+"x"},text)).toBe("");
  expect(prosePrefix({digest:"a",cut:0.4,prefix:prefix+" = 2"},text.replace(prefix,prefix+" = 2"))).toBe("");
});

it("removes summaries supported by rejected previews and only lets solved problems support explanations", () => {
  const week = { summary:{text:"bad",cite:["C1"]}, why:{text:"ok",cite:["C2"]} };
  expect(applyVerdict([],week,new Set(["C1/preview"]))).toBe(1);
  expect(week.summary).toBeUndefined();
  expect(week.why.text).toBe("ok");
  const q = unit("q","Find the limit.",{kind:"problem"});
  for (const solution of [undefined,"It is one."]) {
    const ev = evidenceFor(topic,[{...q,solution}],tree);
    const raw = { body:[{t:"say",text:"The limit is one.",cite:["p1"]},{t:"example",id:"p1"}] };
    expect(checkComposed(raw,"C1",ev,[]).body).toHaveLength(solution ? 2 : 0);
  }
});

it("caches accepted and rejected claims by evidence, ignores positions, and fails closed on malformed checks", async () => {
  const cacheDir = await temp();
  const claim = {key:"C1/body/0",text:"The limit is one.",cites:[{source:"A",text:"Limit one."}]};
  expect(reviewEffort([claim])).toBe("low");
  expect(reviewEffort([{...claim,text:"x^2"}])).toBe("medium");
  let calls = 0;
  const agent: AgentTask = async () => ({reject: ++calls === 1 ? [{key:"not-present"}] : calls === 2 ? [{key:claim.key,why:"missing"}] : []});
  const run = (c=claim,reviewer="r") => verifyClaims({cacheDir,agent,reviewer},"check",[c]);
  await expect(run()).rejects.toThrow("unrecognized");
  await run();
  expect((await run({...claim,key:"C1/body/8"})).get("C1/body/8")).toBe("missing");
  expect(calls).toBe(2);
  const edit = {...claim,cites:[{source:"A",text:"Changed working."}]};
  await run(edit); await run(edit); await run(edit,"another");
  expect(calls).toBe(4);
});

it("sends only changed passages for rewriting, retaining supported paragraphs and skipping practice-only material", async () => {
  const cacheDir = await temp();
  const batches: string[][] = [];
  const agent: AgentTask = async t => {
    if (t.phase === "check") return {reject:[]};
    const [{sources}] = JSON.parse(String(t.files["concepts.json"])) as {sources:{id:string;text:string}[]}[];
    batches.push(sources.map(s => s.text));
    return { C1:{body:sources.flatMap(s => [{t:"show",id:s.id},{t:"say",cite:[s.id],text:s.text}])} };
  };
  const run = (units:PageUnit[]) => writeWeek({agent,cacheDir,tree,concepts:[topic],units:()=>units,warnings:[],label:"W",progress:()=>{}});
  await run([unit("q","Practice",{kind:"problem"})]);
  const stable = unit("a","Stable passage.");
  await run([stable,unit("b","Old passage.")]);
  const current = [stable,unit("c","Edited passage.")];
  const result = await run(current);
  await run(current);
  expect(batches).toEqual([["Stable passage.","Old passage."],["Edited passage."]]);
  expect(result.composed.get("C1")?.body.filter(b=>b.t==="say").map(b=>b.text)).toEqual(["Stable passage.","Edited passage."]);
});

it("scores only reviewed evidence with complete usage", () => {
  const report = {weeks:[{concepts:[{concept:"C1",written:true}]}]} as GenerationReport;
  const usage = {calls:2,reported:2,input:30,output:10,phases:{}};
  expect(scoreCoverage(report,usage,["C1","C1"]).tokensPerCorrectConcept).toBe(40);
  expect(scoreCoverage(report,{...usage,reported:1},["C1"]).tokensPerCorrectConcept).toBeNull();
  expect(()=>scoreCoverage(report,usage,["C9"])).toThrow("Missing evidence");
});
