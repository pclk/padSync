import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cachedComposed, checkComposed, teachingReviewer, writeWeek } from "../bridge/compose";
import { lectureDecks, lectureEntries, readingOrder, type Reading } from "../bridge/lecture-decks";
import { overviewPage, referencePage, type PageUnit } from "../bridge/pages";
import type { AgentTask } from "../bridge/pipeline";
import { validExtraction } from "../bridge/pipeline-opt";
import { keptWriting } from "../bridge/kept";

const concepts = [
  { id:"C1", label:"Vectors" }, { id:"C1.1", parent:"C1", label:"Arrows" },
  { id:"C1.4", parent:"C1", label:"Matrices" }, { id:"C2", label:"MATLAB" },
  { id:"C2.1", parent:"C2", label:"Variables" },
];
const tree = new Map(concepts.map(c=>[c.id,c]));
function slides(sourceId:string, count:number, topics:string[]):PageUnit[] {
  return Array.from({ length:count }, (_,i)=>({
    id: sourceId+"-"+(i+1), kind:"figure", concepts:i===0 ? topics : [topics[0]],
    quote:"", page:i+1, visual:"page", image:"data:image/jpeg;base64,AAAA",
    sourceId, sourceName:sourceId+".pdf", sourcePath:sourceId+".pdf", sourceClass:"readable",
  }));
}
const vectors = slides("Chapter1_Week_1",25,["C1","C1.1","C1.4"]);
const matlab = slides("MATLAB_Week_1",16,["C2","C2.1"]);
const both = [...vectors,...matlab];
const units = (id:string)=>both.filter(u=>u.concepts.includes(id));
const title = async (u:PageUnit)=>"Slide "+u.page;
const say = (text:string,source="s1")=>({ t:"say", text, cite:[source] });
const practice = { ...say("Both vectors have length one.","s3"), origin:"generated", question:"What are the lengths?", hint:"Square each component." };
const algebra = {
  R1:{ title:"Arrows <together>", concepts:["C1","C1.1","C999"], body:[say("Translate an arrow.","s25"),practice],
    preview:{text:"First look at direction.",cite:["s2"]},
    recall:Array.from({length:6},(_,i)=>({q:"Is the length "+(i+2)+"?",a:"No.",cite:["s3"]})) },
  R2:{ title:"Addition", concepts:["C1"], body:[say("Add the components.")], preview:{text:"Sums.",cite:["s1"]} },
  R3:{ title:"Length", concepts:["C1"], body:[say("Measure length.")], preview:{text:"Lengths.",cite:["s1"]} },
  missing:[{concept:"C1.4",kind:"outline_only",cite:["s1"]}],
};
const technical = { C2:{ body:[say("The desktop.")] }, "C2.1":{ body:[say("Assign a variable.","s16")] } };
let cacheDir:string;
beforeEach(async()=>{ cacheDir=await mkdtemp(join(tmpdir(),"padsync-lectures-")); });
afterEach(async()=>{ await rm(cacheDir,{force:true,recursive:true}); });
async function options(agent:AgentTask) {
  return { concepts, tree, units, agent, cacheDir, lectures:await lectureDecks("LinAlg",concepts,both,title),
    teaching:"balanced" as const, inspect:async()=>Buffer.from("slide"), label:"Week 1", warnings:[] as string[],
    progress:()=>{}, pageTitle:title, writers:1 };
}

it("writes independent lectures, retains notebook IDs and reuses checked results, including refresh questions",async()=>{
  const writer = vi.fn(async (task:Parameters<AgentTask>[0])=>{
    if (task.phase==="summary") return {summary:{text:"This week.",cite:["C1"]}};
    return task.images?.length===25 ? algebra : technical;
  });
  const o=await options(writer);
  const writing=await writeWeek(o);
  const writes=()=>writer.mock.calls.map(([t])=>t).filter(t=>t.phase==="write");
  const [a,b]=writes();
  expect(writes().map(t=>t.images?.length)).toEqual([25,16]);
  expect(a.prompt("/tmp")).toContain("Choose the section boundaries");
  expect(b.prompt("/tmp")).toContain("one section per supported concept");
  expect(JSON.parse(String(a.files["pages.json"]))[24]).toMatchObject({id:"s25",page:25,caption:"Slide 25"});
  expect(String(b.files["pages.json"])).not.toContain("Chapter1");
  expect(writing.composed.get("C2.1")?.body[0]).toMatchObject({cite:[matlab[15].id]});
  expect(o.warnings).toEqual([expect.stringContaining("Mentioned only")]);
  const ctx={week:1,course:"LinAlg",tree,concepts,units:new Map(concepts.map(c=>[c.id,units(c.id)])),
    byId:new Map(both.map(u=>[u.id,u])), writing};
  const lesson=referencePage(ctx);
  expect(lesson.solutions).toEqual({});
  for (const {html} of [lesson,overviewPage(ctx)]) {
    for (const c of concepts) expect(html.split('data-concept="'+c.id+'"')).toHaveLength(2);
    expect(html).not.toMatch(/data-concept="(?:R|L)|C999/);
    expect(html).toContain('data-topics="C1 C1.1"');
    expect(html).toContain("Arrows &lt;together&gt;");
    expect(html.indexOf("Arrows &lt;")).toBeLessThan(html.indexOf(">Addition<"));
    expect(html.indexOf(">Addition<")).toBeLessThan(html.indexOf(">Length<"));
  }
  expect(lesson.html).toMatch(/AI practice[\s\S]*What are the lengths\?[\s\S]*<summary>Hint<\/summary>[\s\S]*<details><summary>Answer<\/summary>[\s\S]*Both vectors/);
  expect(lesson.html.match(/Is the length \d\?/g)).toHaveLength(6);
  const prior=await cachedComposed(concepts[1],units("C1.1"),tree,cacheDir,undefined,teachingReviewer("balanced"));
  expect(prior?.recall[0]).toMatchObject({q:"Is the length 2?",cite:[vectors[2].id]});
  const cached=await writeWeek({...o,cacheOnly:true});
  expect(cached.missing).toBeUndefined();
  expect(referencePage({...ctx,writing:cached}).html).toEqual(lesson.html);
  expect(writes()).toHaveLength(2);
  await writeWeek({...o,notes:{C2:"Use my variable names."}});
  expect(writes().map(t=>t.images?.length)).toEqual([25,16,16]);
});

it("keeps a joint method findable on its own pad on a fresh run, a rebuild and a rewrite", async()=>{
  const paired = [{id:"C5.11",label:"Inverse algorithm"},{id:"C5.12",label:"Solving a system"}];
  const pages = slides("Chapter3",2,paired.map(t=>t.id));
  pages[1].concepts = ["C5.12"];
  pages[1].resultLabels = ["Theorem 3.3.5"];
  const agent = vi.fn(async(task:Parameters<AgentTask>[0])=>{
    if(task.phase==="summary") return {};
    expect(JSON.parse(String(task.files["pages.json"]))[1].resultLabels).toEqual(["Theorem 3.3.5"]);
    expect(task.prompt(".")).toContain("Keep printed result labels");
    return {R1:{title:"Inverting and solving",concepts:paired.map(c=>c.id),
      body:[say("Reduce the augmented matrix."),say("### Solving\n\nMultiply on the left by the inverse.","s2")],
      preview:{text:"One shared preview.",cite:["s1"]},
      recall:[{q:"How do we solve it?",a:"Multiply by the inverse on the left.",cite:["s2"]}]}};
  });
  const o = {...await options(agent),concepts:paired,tree:new Map(paired.map(c=>[c.id,c])),
    units:(id:string)=>pages.filter(p=>p.concepts.includes(id)),lectures:await lectureDecks("LinAlg",paired,pages,title)};
  for(const update of [{},{cacheOnly:true},{rewrite:true}]) {
    const writing = await writeWeek({...o,...update});
    expect(writing.concepts[1]).toMatchObject({written:false,sharedWith:["C5.11"]});
    expect(writing.composed.get("C5.11")?.recall).toHaveLength(0);
    expect(writing.composed.get("C5.12")?.sharedExcerpt?.cite).toEqual([pages[1].id]);
    const ctx = {writing,tree:o.tree,concepts:paired,units:new Map(paired.map(t=>[t.id,o.units(t.id)])),byId:new Map(pages.map(p=>[p.id,p])),course:"LinAlg",week:3};
    const ref = referencePage(ctx);
    expect(ref.sections[1].semantic.text).toContain("Multiply on the left by the inverse");
    expect(ref.sections[1].semantic.text).toContain("How do we solve it?");
    expect(overviewPage(ctx).sections.at(-1)?.semantic.text).not.toContain("One shared preview");
  }
  expect(agent.mock.calls.filter(([t])=>t.phase==="write")).toHaveLength(2);
});

it("checks short counterexamples in old lecture caches once without rewriting either deck",async()=>{
  const o = await options(async task=>task.phase==="summary" ? {} : task.images?.length===25 ? algebra : technical);
  await writeWeek(o);
  const dir = join(cacheDir,"compose");
  for (const file of (await readdir(dir)).filter(s=>s.startsWith("lecture-"))) {
    const saved = JSON.parse(await readFile(join(dir,file),"utf8"));
    if(!saved.readings[0].flexible) continue;
    delete saved.checkedArguments;
    saved.readings[0].body.push({...practice,cite:[vectors[2].id],question:"True or false?",text:"No single row operation changes both diagonal entries."});
    await writeFile(join(dir,file),JSON.stringify(saved));
  }
  const agent = vi.fn(async(task:Parameters<AgentTask>[0])=>{
    expect(task.phase).toBe("check");
    const {claims}=JSON.parse(String(task.files["claims.json"]));
    expect(claims).toHaveLength(1);
    return {reject:[{key:claims[0].key,why:"A swap does."}]};
  });
  await writeWeek({...o,agent,cacheOnly:true});
  expect(agent).not.toHaveBeenCalled();
  for(let i=0;i<2;i++){
    const w = await writeWeek({...o,agent});
    expect(JSON.stringify(w.composed.get("C1.1")?.body)).not.toContain("No single");
    expect(w.composed.get("C1.1")?.report?.rejected[0]?.why).toBe("A swap does.");
  }
  expect(agent).toHaveBeenCalledOnce();
});

it("keeps a saved lesson whole when its new check can't run, and checks it on the next run",async()=>{
  const text="No single swap changes both lengths.";
  const o=await options(async task=>task.phase==="summary" ? {} : task.images?.length===25 ? algebra : technical);
  await writeWeek(o);
  const dir=join(cacheDir,"compose");
  for (const file of (await readdir(dir)).filter(s=>s.startsWith("lecture-"))) {
    const saved=JSON.parse(await readFile(join(dir,file),"utf8"));
    if (!saved.readings[0].flexible) continue;
    delete saved.checkedArguments;
    saved.readings[0].body.push({...practice,cite:[vectors[2].id],question:"True or false?",text});
    await writeFile(join(dir,file),JSON.stringify(saved));
  }
  let available=false;
  const outcome=vi.fn();
  const agent=vi.fn(async(task:Parameters<AgentTask>[0])=>{
    if (!available) throw new Error("no usage left");
    return {accept:JSON.parse(String(task.files["claims.json"])).claims.map((c:{key:string})=>c.key),reject:[]};
  });
  const run=async()=>{
    const warnings:string[]=[];
    const w=await writeWeek({...o,agent,warnings,outcome});
    expect(JSON.stringify(w.composed.get("C1.1")?.body)).toContain(text);
    expect(w.composed.get("C1.1")?.report?.rejected).toEqual([]);
    return warnings.filter(s=>!s.includes("Mentioned only"));
  };
  expect(await run()).toEqual([expect.stringMatching(/left 1 saved explanation as it was.*no usage left/)]);
  expect(outcome.mock.lastCall?.[1]).toMatch(/Not checked/);
  expect(outcome.mock.lastCall?.[1]).not.toMatch(/Passed|Rejected/);
  available=true;
  for (let i=0;i<2;i++) expect(await run()).toEqual([]);
  expect(agent).toHaveBeenCalledTimes(2);
});

it("drops failed claims and dependent summaries, and retries when the check could not run",async()=>{
  let available=false;
  const o=await options(async task=>{
    if(task.phase==="summary") return {summary:{text:"Depends on the preview.",cite:["C1"]}};
    if(task.phase==="check"){
      if(!available) throw new Error("offline");
      const {claims}=JSON.parse(String(task.files["claims.json"]));
      return {reject:claims.map((c:{key:string})=>({key:c.key,why:"unsupported"}))};
    }
    return {R1:{title:"Test",concepts:["C1"],body:[say("Kept."),{...practice,uncertain:true}],
      preview:{text:"Dubious.",cite:["s1"],uncertain:true}}};
  });
  const one={...o,concepts:concepts.slice(0,1),lectures:[{...o.lectures[0],topics:concepts.slice(0,1)}]};
  const result=await writeWeek(one);
  expect(result.composed.get("C1")?.body).toHaveLength(1);
  expect(result.week.summary).toBeUndefined();
  expect((await writeWeek({...one,cacheOnly:true})).missing).toContain("C1");
  available=true;
  const checked=await writeWeek(one);
  expect(checked.composed.get("C1")?.report?.rejected).toHaveLength(2);
  expect(checked.week.summary).toBeUndefined();
  expect((await writeWeek({...one,cacheOnly:true})).composed.get("C1")?.body).toHaveLength(1);
});

it("saves a finished lecture though another call on one of its topics failed",async()=>{
  // A handout filed under C1.1 whose original can't be opened (Chapter2 Week 2, p. 6 in a Week 1 run).
  const handout:PageUnit={...vectors[0],id:"handout",concepts:["C1.1"],visual:"question",sourceId:"handout",sourceName:"Handout.pdf",sourcePath:"Handout.pdf"};
  const writer=vi.fn(async (task:Parameters<AgentTask>[0])=>{
    if (task.phase==="summary") return {summary:{text:"This week.",cite:["C1"]}};
    if (task.images?.length===25) return algebra;
    return task.images?.length===16 ? technical : {"C1.1":{body:[say("From the handout.")]}};
  });
  const decks=()=>writer.mock.calls.filter(([t])=>t.phase==="write" && (t.images?.length??0)>1).length;
  let open=false;
  const o={...await options(writer),units:(id:string)=>[...units(id),...(id==="C1.1" ? [handout] : [])],
    inspect:async(u:PageUnit)=>u.id==="handout" && !open ? undefined : Buffer.from("slide")};
  await writeWeek(o);
  expect(o.warnings).toContainEqual(expect.stringContaining("Original unavailable"));
  expect(decks()).toBe(2);
  const refresh=(id:string,list=o.units(id))=>cachedComposed(tree.get(id)!,list,tree,cacheDir,undefined,teachingReviewer("balanced"));
  expect((await refresh("C1"))?.recall).toHaveLength(1);
  open=true;
  const again=await writeWeek({...o,warnings:[]});
  expect(decks()).toBe(2);
  expect(again.composed.get("C1.1")?.body.some(b=>b.t==="say" && b.text==="From the handout.")).toBe(true);
  expect((await refresh("C1.1"))?.recall).toHaveLength(1);
});

it("accepts a section repair but never lets the writer invent a pad, cite an absent slide or lead with an answer",async()=>{
  const [deck]=await lectureDecks("LinAlg",concepts,vectors,title);
  expect(validExtraction({R1:{body:[]}},"write")).toBe(true);
  expect(lectureEntries(deck,{R1:{...algebra.R1,concepts:["C999"]}})).toEqual([]);
  const ev={ids:new Map([["s1",vectors[0]],["s2",{...vectors[1],visual:"answer" as const}]]),rest:[],json:{}};
  const dropped:string[]=[];
  const made=checkComposed({body:["s2","s90"].map(id=>({...practice,cite:[id]}))},"C1",ev,dropped,"balanced");
  expect(made.body).toEqual([]);
  expect(dropped).toHaveLength(2);
});

it("keeps nonconsecutive repeat topics on the right pad and splits oversized lectures without worksheets",async()=>{
  const reading=(id:string):Reading=>({concept:id,title:id,flexible:true,topics:[id],body:[],recall:[],problems:[]});
  expect([...readingOrder(["C1","C2","C1"].map(reading))].map(([id,rs])=>[id,rs.length])).toEqual([["C1",2],["C2",1]]);
  const long=slides("Lecture",63,["C1"]);
  const decks=await lectureDecks("LinAlg",concepts,[...long,...slides("Worksheet",4,["C1"]),
    {...long[0],visual:"question"}, {...long[0],sourcePath:"books/text.pdf"}],title);
  expect(decks).toHaveLength(2);
  expect(decks.every(d=>d.pages.length<=48)).toBe(true);
  expect(decks.flatMap(d=>d.pages)).toEqual(long);
});

/** A week already written, then changed: `reply` answers the revision's or the rewrite's writing calls. */
async function written(reply:(task:Parameters<AgentTask>[0])=>unknown) {
  let first=true;
  const agent=vi.fn(async (task:Parameters<AgentTask>[0])=>{
    if (task.phase==="summary") return {summary:{text:"This week.",cite:["C1"]}};
    if (task.phase==="check") return {accept:JSON.parse(String(task.files["claims.json"])).claims.map((c:{key:string})=>c.key),reject:[]};
    if (!first) return reply(task);
    return task.images?.length===25 ? algebra : technical;
  });
  const o={...await options(agent),teaching:"learning" as const};
  const before=await writeWeek(o);
  first=false;
  agent.mockClear();
  const calls=(phase:string)=>agent.mock.calls.map(([t])=>t).filter(t=>t.phase===phase);
  const texts=(w:Awaited<ReturnType<typeof writeWeek>>,id:string)=>w.composed.get(id)!.body.flatMap(b=>"text" in b ? [b.text] : []);
  return {o,before,agent,calls,texts};
}
const change=(id:string,...undone:string[])=>keptWriting([...undone,id],id);

it("revises one topic: its slides only, its new blocks only, and nothing else moves",async()=>{
  const t=await written(()=>({R1:{body:[{at:0,instead:true,...say("Move the whole arrow.","s25")},{at:1,t:"say",text:"No source."}],remove:[]},R2:{body:[say("Not asked for.")]}}));
  const o={...t.o,warnings:[]};
  const next=await writeWeek({...o,revise:{instruction:"Say it more simply",concepts:["C1.1"]},kept:change("job-1")});
  const [ask,...more]=t.calls("write");
  expect(more).toEqual([]);
  // The section rests on slides 1–3 and 25; slide 1 is the one filed under C1.1.
  expect(JSON.parse(String(ask.files["pages.json"])).map((p:{id:string})=>p.id)).toEqual(expect.arrayContaining(["s1","s2","s3","s25"]));
  const draft=JSON.parse(String(ask.files["draft.json"]));
  expect(draft).toMatchObject({asked:"Say it more simply",others:["Addition","Length"],sections:{R1:{body:[{n:0,t:"say",text:"Translate an arrow.",cite:["s25"]},{n:1,question:"What are the lengths?"}]}}});
  expect(ask.prompt("/tmp")).toContain("Everything you don't send stays word for word");
  expect(t.calls("check")).toEqual([]);
  // The block without a source is left out, and what it stood beside is not touched.
  expect(t.texts(next,"C1.1")).toEqual(["Move the whole arrow.","Both vectors have length one."]);
  expect(t.texts(next,"C1")).toEqual(t.texts(t.before,"C1"));
  expect(next.composed.get("C2.1")).toEqual(t.before.composed.get("C2.1"));
  expect(o.warnings).toContainEqual(expect.stringContaining("1 revised part didn't pass the checks"));
  // Rendering the week again keeps the revision and asks nothing.
  t.agent.mockClear();
  expect(t.texts(await writeWeek({...t.o,warnings:[]}),"C1.1")[0]).toBe("Move the whole arrow.");
  // Discarded, the lesson from before it is back.
  expect(t.texts(await writeWeek({...t.o,warnings:[],kept:keptWriting(["job-1"])}),"C1.1")[0]).toBe("Translate an arrow.");
  expect(t.agent).not.toHaveBeenCalled();
});

it("keeps the old block when its replacement fails the check, and says so when nothing changed",async()=>{
  const wrong={...practice,uncertain:true,text:"Both have length two."};
  const t=await written(()=>({R1:{body:[{at:1,instead:true,...wrong}],remove:[0]}}));
  t.agent.mockImplementationOnce(async()=>({R1:{body:[{at:1,instead:true,...wrong}],remove:[0]}}))
    .mockImplementationOnce(async task=>({accept:[],reject:JSON.parse(String(task.files["claims.json"])).claims.map((c:{key:string})=>({key:c.key,why:"wrong"}))}));
  await expect(writeWeek({...t.o,warnings:[],revise:{instruction:"Another example",concepts:["C1.1"]},kept:change("job-2")})).rejects.toThrow("nothing was changed. What was written didn't pass its checks");
  const [check]=t.calls("check");
  expect(JSON.parse(String(check.files["claims.json"])).claims).toHaveLength(1);
  t.agent.mockImplementation(async()=>({note:"The slides have no projections."}));
  await expect(writeWeek({...t.o,warnings:[],revise:{instruction:"Add projections"},kept:change("job-3")})).rejects.toThrow("The slides have no projections.");
  t.agent.mockClear();
  expect(t.texts(await writeWeek({...t.o,warnings:[]}),"C1.1")).toEqual(t.texts(t.before,"C1.1"));
  expect(t.agent).not.toHaveBeenCalled();
});

it("won't revise a week whose lesson isn't saved, but finds one saved under other settings",async()=>{
  const agent=vi.fn(async()=>({}));
  await expect(writeWeek({...await options(agent),revise:{instruction:"Shorter"}})).rejects.toThrow("no finished lesson saved for Chapter1_Week_1.pdf");
  expect(agent).not.toHaveBeenCalled();
  const t=await written(()=>({"C2.1":{body:[{at:0,...say("Name it first.","s16")}]}}));
  const next=await writeWeek({...t.o,warnings:[],assessment:"One exam on paper",revise:{instruction:"Start with names",concepts:["C2.1"]},kept:change("job-4")});
  expect(t.texts(next,"C2.1")).toEqual(["Name it first.","Assign a variable."]);
  expect(t.calls("write")).toHaveLength(1);
});

it("rewrites every section from nothing, and keeps the saved lesson of a lecture that fails",async()=>{
  let fail=true;
  const t=await written(task=>{
    if (task.images?.length===16) { if (fail) throw new Error("no usage left"); return technical; }
    return {...algebra,R1:{...algebra.R1,body:[say("A fresh start.","s25")]}};
  });
  const o={...t.o,warnings:[] as string[],rewrite:true};
  const next=await writeWeek({...o,kept:change("job-5")});
  expect(t.calls("write").map(c=>c.images?.length)).toEqual([25,16]);
  expect(t.calls("write").every(c=>!c.files["draft.json"])).toBe(true);
  expect(next.changed).toBe(true);
  expect(t.texts(next,"C1.1")).toEqual(["A fresh start."]);
  expect(next.composed.get("C2.1")).toEqual(t.before.composed.get("C2.1"));
  expect(o.warnings).toContainEqual(expect.stringMatching(/MATLAB_Week_1.*the earlier writing is kept/));
  // The same job after a restart begins from the lesson it first replaced, so discarding it still works.
  fail=false;
  await writeWeek({...o,kept:change("job-5")});
  expect(t.texts(await writeWeek({...t.o,warnings:[],kept:keptWriting(["job-5"])}),"C1.1")[0]).toBe("Translate an arrow.");
  expect(t.texts(await writeWeek({...t.o,warnings:[]}),"C1.1")).toEqual(["A fresh start."]);
});

it("starts a new pad at the shared heading that first teaches its primary method", () => {
  const readings = [["A"],["B","A"],["B"],["C","B"],["C","B"],["C"]].map((topics,i): Reading => ({
    title:String(i),topics,flexible:true,body:[],problems:[],recall:[],concept:"R"+i,
  }));
  expect([...readingOrder(readings)].map(([k,v])=>[k,v.map(r=>r.title)])).toEqual([
    ["A",["0"]],["B",["1","2"]],["C",["3","4","5"]],
  ]);
});
