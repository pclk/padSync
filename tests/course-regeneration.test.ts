import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { checkedActivity, codeActivity, predictionSlots } from "../bridge/code-practice";
import { claimsOf, packClaims, verifyClaims, writeWeek } from "../bridge/compose";
import { interactiveActivity } from "../bridge/lesson-activities";
import type { PageUnit } from "../bridge/pages";
import type { AgentTask } from "../bridge/pipeline";
import { outcomeGap, reusedCase, sectionFaults } from "../bridge/second-look";
import { readingPages } from "../bridge/week-book";

let cacheDir: string;
beforeEach(async () => { cacheDir = await mkdtemp(join(tmpdir(), "padsync-regenerate-")); });
afterEach(async () => { await rm(cacheDir, { recursive: true, force: true }); });
const slide: PageUnit = {
  id:"u1", sourceId:"d", sourceClass:"readable", sourceName:"Fieldwork.pdf", sourcePath:"Fieldwork.pdf",
  kind:"figure", page:9, visual:"page", concepts:["C1"], quote:"", image:"data:image/jpeg;base64,QQ==",
};
const say = (text:string) => ({t:"say" as const, text, cite:["u1"]});

it("passes the cited slide in both activity calls, alongside text, and replaces stale visual evidence", async () => {
  const book = {...slide, id:"u2", quote:"Coastline", image:undefined, visual:undefined};
  const seen: string[] = [];
  const agent: AgentTask = async task => {
    const evidence = JSON.parse(String(task.files[task.phase === "write" ? "brief.json" : "evidence.json"])).evidence;
    expect(evidence).toMatchObject([{id:"u2",text:"Coastline"}, {id:"u1",page:9,image:"source-1.jpg",pageIndex:1}]);
    expect(task.images).toEqual(["source-1.jpg"]);
    seen.push(String(task.files["source-1.jpg"]));
    const section = {id:"s",heading:"Trace",text:"Read the map",cite:["u1"],tool:"<button>Trace</button>"};
    if (task.phase === "write") return {sections:[{...section, tool:"<form>"+section.tool+"</form>"}]};
    expect(JSON.parse(String(task.files["diagnostics.json"]))).toMatchObject([{id:"s",issue:expect.stringContaining("No form")}]);
    return {warnings:[], corrected:{sections:[section]}};
  };
  const run = (u:PageUnit) => interactiveActivity("coasts/w01/reference", 1, "C1",
    {reason:"Trace",cite:["u2","u1"]}, new Map([["u1",u],["u2",book]]),
    {root:cacheDir,agent,extract:async()=>[],progress:()=>{}},cacheDir,false,
    async source => source.image ? Buffer.from(source.image.split(",")[1], "base64") : undefined);
  expect(await run(slide)).toBe("<button>Trace</button>");
  await run(slide);
  await run({...slide, image:"data:image/jpeg;base64,Qg=="});
  await expect(run({...slide, visual:"answer"})).rejects.toThrow("Missing activity evidence");
  await expect(run({...slide, image:undefined})).rejects.toThrow("Missing activity source");
  expect(seen).toEqual(["A","A","B","B"]);
});

it("checks a proof with its immediate clarification, stops at the next example and keys verdicts by both", async () => {
  const agent = vi.fn(async () => ({ accept:["C1/body/0"], reject:[] }));
  for (const after of ["It contains zero.", "It contains one.", "It contains zero."]) {
    const [claim] = claimsOf([{concept:"C1",body:[say("Proof. Take a member."),say(after),
      say("### Example 2\nOther givens.")],recall:[],problems:[]}],{}, new Map([["u1",slide]]), new Map());
    expect(packClaims([claim]).claims[0].following).toEqual([after]);
    await verifyClaims({agent,cacheDir},"Review",[{...claim,cites:[],reasoning:"proof"}]);
  }
  expect(agent).toHaveBeenCalledTimes(2);
});

it.each([true,false])("repairs a missing restriction only with a fresh passing verdict (pass=%s)", async pass => {
  const c = {id:"C1",week:1,label:"Rates"};
  const original = "Proof. For any time t, the average speed is distance divided by t.";
  const revised = original.replace("any time","positive elapsed time");
  const checked: string[] = [];
  const agent: AgentTask = async task => {
    if (task.files["conditions.json"]) return {"C1/body/0":{from:"any time",to:"positive elapsed time"}};
    if (task.phase==="write") return {C1:{body:[{...say(original), cite:["s1"]}]}};
    const [claim] = JSON.parse(String(task.files["claims.json"])).claims;
    checked.push(claim.text);
    if (claim.text===original) return {accept:[],reject:[{key:claim.key,why:"Omits the required domain restriction. The quotient is undefined at zero."}]};
    if (task.images?.length && pass) return {accept:[claim.key],reject:[]};
    return {accept:[],reject:[]};
  };
  const result = await writeWeek({agent,cacheDir,tree:new Map([[c.id,c]]),concepts:[c],label:"Rates",
    units:()=>[slide],teaching:"balanced",inspect:async()=>Buffer.from("source"),progress:()=>{},warnings:[]});
  expect(checked).toEqual([original,revised]);
  expect(result.composed.get(c.id)?.body).toEqual(pass ? [say(revised)] : []);
});

it("uses other weeks' checked questions to request a different case, without reusing their material as evidence", async () => {
  const topics = [1,2].map(week => ({week,id:"C"+week,label:"Survey methods "+week}));
  const tree = new Map(topics.map(c=>[c.id,c]));
  const original = "Which sample of [4, 3, 8, 15] has the largest error?";
  const replacement = "Estimate the bias after doubling the response rate.";
  const inputs: string[][] = [];
  for (const c of topics) {
    const unit = {...slide,kind:"passage" as const,visual:undefined,image:undefined,concepts:[c.id],quote:"Assess survey bias."};
    const preview = {text:"Compare samples.",cite:["s1"]};
    const agent: AgentTask = async task=>{
      if (task.phase==="check") return {reject:[]};
      if (task.phase==="write") return {[c.id]:{body:[{t:"show",id:"s1"},{t:"say",...preview}],preview}};
      inputs.push(JSON.parse(String(task.files["week.json"])).avoid);
      return {summary:{text:"Compare samples.",cite:[c.id]},application:{question:inputs.length===3?replacement:original,text:"Compare the errors.",cite:[c.id]}};
    };
    const result = await writeWeek({agent,cacheDir,weekNumber:c.week,tree,concepts:[c],label:"Week "+c.week,
      units:()=>[unit],progress:()=>{},warnings:[]});
    expect(result.week.application?.question).toBe(c.week === 1 ? original : replacement);
  }
  expect(inputs).toHaveLength(3);
  expect(inputs[1]).toContain(original);
  expect(reusedCase("Calculate for (4,3,8,15)", [original])).toBe(true);
  expect(reusedCase("Calculate for (4,3,8,16)", [original])).toBe(false);
});

it("requires the outcome tests only for lessons distinguishing all three cases", () => {
  const lesson = "Use rref. A contradiction means no solution. Otherwise a free variable gives infinitely many solutions, a pivot in every column gives one solution.";
  expect(outcomeGap(lesson,"Check for an inverse.")).toBe(true);
  expect(outcomeGap(lesson,lesson)).toBe(false);
  const inverse = lesson + " Use inv(A) only for invertible square matrices.";
  expect(outcomeGap(inverse,lesson)).toBe(true);
  expect(outcomeGap(inverse,inverse)).toBe(false);
  expect(outcomeGap(lesson,"Outside the span there is none. Inside it, a nonzero solution of the homogeneous system gives infinitely many, otherwise one solution.")).toBe(false);
  expect(outcomeGap("Predict the weather.","Check the data.")).toBe(false);
  const entry = {concept:"C1",body:[say("The slides claim this is faster and more accurate.")],recall:[],problems:[]};
  expect(sectionFaults(entry,entry,{dropped:[],pictures:false}).join(" ")).toContain("Qualify");
  const product = {...entry, body:[say("Matrix multiplication in MATLAB.")],preview:say("Check inner dimensions.")};
  expect(sectionFaults(product,product,{dropped:[],pictures:false}).join(" ")).toContain("scalar");
});

it.each([true,false])("requires explicit approval after a rejected exercise is replaced (pass=%s)", async pass => {
  const step = {kind:"write",title:"Add",hint:"Use +",task:"Increase by one.", explanation:"Add one.",
    output:"value",solution:"y=x+1",tests:[{input:0,expected:1},{input:7,expected:8}]};
  const corrected = {title:"Add one",questions:[step]};
  let checks = 0;
  const agent: AgentTask = async task => {
    if (task.phase==="write") return {title:"Add",questions:[{...step,solution:"y=x"}]};
    if (!checks++) return {approved:false,corrected};
    expect(JSON.parse(String(task.files["candidate.json"]))).toEqual(corrected);
    expect(JSON.parse(String(task.files["runtime.json"]))).toEqual({diagnostic:""});
    return {approved:pass,corrected:null};
  };
  const tool = codeActivity(1,"C1",{language:"matlab",reason:"Compute",cite:["u1"]},
    new Map([["u1",slide]]),cacheDir,false,{root:cacheDir,agent,extract:async()=>[],progress:()=>{}},async()=>Buffer.from("source"));
  if (pass) await expect(tool).resolves.toContain("padsync-practice");
  else await expect(tool).rejects.toThrow("No activity was published");
  expect(checks).toBe(2);
});

it("rewrites a rejected overview from checked previews, then withholds an unsupported retry", async () => {
  const c = {id:"C1",week:1,label:"Survey design"};
  const unit = {...slide, kind:"passage" as const,visual:undefined,image:undefined,quote:"Draw a random sample."};
  const preview = {text:unit.quote,cite:["s1"]};
  const inputs: string[] = [];
  const agent: AgentTask = async task => {
    if (task.phase==="write") return {C1:{body:[{t:"say",...preview}],preview}};
    if (task.phase==="summary") {
      const input = JSON.parse(String(task.files["week.json"]));
      const field = {text:input.issues ? unit.quote : "Always choose the first five.",cite:["C1"]};
      if (input.issues) {
        expect(input.issues.summary).toBe("Unsupported");
        expect(input.concepts[0]).not.toHaveProperty("methodNotes");
      }
      return {summary:field,oneIdea:field,application:{question:"How would you choose a sample?",...field}};
    }
    const {claims} = JSON.parse(String(task.files["claims.json"]));
    inputs.push(claims.find((v:{key:string})=>v.key==="week/summary")?.text);
    return {reject:inputs.length===1 ? [{key:"week/summary",why:"Unsupported"},{key:"week/oneIdea",why:"Unsupported"}]
      : [{key:"week/oneIdea",why:"Still unsupported"}]};
  };
  const r = await writeWeek({agent,cacheDir,tree:new Map([[c.id,c]]),concepts:[c],label:"Survey",
    units:()=>[unit],teaching:"balanced",progress:()=>{},warnings:[]});
  expect(inputs).toEqual(["Always choose the first five.",unit.quote]);
  expect(r.week.summary?.text).toBe(unit.quote);
  expect(r.week.oneIdea).toBeUndefined();
});

it("varies prediction slots deterministically and refuses count-only filter comparisons", async () => {
  const positions = () => Array.from({length:6}, predictionSlots(8));
  expect(positions()).toEqual(positions());
  expect(positions().slice(0,3).sort()).toEqual([0,1,2]);
  expect(positions().slice(3).sort()).toEqual([0,1,2]);
  const q = {kind:"write",title:"Select",hint:"Use find",task:"Filter the values and check both methods agree.",
    explanation:"Trace both.",output:"value",solution:"y=sum(x>=10)",
    tests:[{input:[8,10,11],expected:2},{input:[12,4],expected:1}]};
  await expect(checkedActivity({title:"Selection",questions:[q]},"matlab")).rejects.toThrow("filter exercise");
  const sum = {...q, task:"Find the sum two ways.", solution:"y=sum(x)",
    tests:[{input:[8,10,11],expected:29},{input:[12,4],expected:16}]};
  await expect(checkedActivity({title:"Totals",questions:[sum]},"matlab")).resolves.toMatchObject({title:"Totals"});
});

it("keeps the full pages of every chosen excerpt and retains complete unmatched sections", () => {
  const pages = Array.from({length:16},(_,i)=>i+1);
  const sections = [{id:"A",title:"First",from:1,to:13},{id:"B",title:"Other",from:14,to:16}];
  const picks = [{concept:"C1",title:"Wind",section:"A",kind:"practice" as const,
    from:[{page:7,a:1,b:7},{page:8,a:1,b:2}]}];
  expect(readingPages(pages,sections,picks)).toEqual([1,7,8,14,15,16]);
  expect(readingPages(pages,sections,picks,true)).toEqual(pages);
  expect(readingPages(pages,sections,[])).toEqual(pages);
  const shared = [sections[0], {...sections[1], from:8}];
  expect(readingPages(pages,shared,picks)).toEqual([1,7,8,9,10,11,12,13,14,15,16]);
});
