import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cachedComposed, checkComposed, teachingReviewer, writeWeek } from "../bridge/compose";
import { lectureDecks, lectureEntries, readingOrder, type Reading } from "../bridge/lecture-decks";
import { overviewPage, referencePage, type PageUnit } from "../bridge/pages";
import type { AgentTask } from "../bridge/pipeline";
import { validExtraction } from "../bridge/pipeline-opt";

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
