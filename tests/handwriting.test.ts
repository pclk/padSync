import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { attachInk, handwriting, packReviews, resolveInk, type InkReview, type InkDecision, type InkRun } from "../bridge/handwriting";
import { agree, transcribeBatch } from "../bridge/math-pages";
import { addressedParts, resolveSpan } from "../bridge/source-spans";
import { writeWeek } from "../bridge/compose";
import type { PageUnit } from "../bridge/pages";
import type { Breakdown, PipelineRequest, PipelineResult } from "../bridge/pipeline";

const region = {index:0, page:2, questionPage:2, registered:true, red:false, digest:"pixels", image:"AQ=="};
const question = {id:"p",page:2,week:1,quote:"Evaluate \\(\\frac{d}{dx}x^{2}\\)."};
const read = {q:1,lines:["y'=2x"],answer:"2x",unsure:false,correction:"",continues:false};
const candidate = {id:"a",region,questions:[question],readings:[read,{...read}]};

describe("checked handwritten solutions",()=>{
  it("keeps harmless script braces separate from changes of value or grouping",()=>{
    const formula="\\(\\frac{x^{2}}{y_{2}}\\)";
    expect(agree(formula,"\\(\\frac{x^2}{y_2}\\)")).toBe(true);
    for(const changed of ["\\frac{x_2}{y_2}","-\\frac{x^2}{y_2}","\\frac{x^2}{y^2}","\\frac{x^2}{z_2}","\\frac{x^{23}}{y_2}"])
      expect(agree(formula,"\\("+changed+"\\)")).toBe(false);
    expect(agree("\\(x^{23}\\)","\\(x^23\\)")).toBe(false);
  });
  it("requires independent agreement on a scan even when the text matches",async()=>{
    let calls=0;
    const result=await transcribeBatch(async()=>{
      calls++;
      return {"page-2.jpg":calls===2?"\\(x^3\\)":"\\(x^{2}\\)"};
    },{"page-2.jpg":new Uint8Array([1])},["","x^2"],{scanned:new Set([2])});
    expect(calls).toBe(3);
    expect(result["page-2.jpg"]).toBe("\\(x^{2}\\)");
  });
  it("selects short exercises independently by reference without retyping their digits",()=>{
    const page="Evaluate \\(x+3\\).\n\nEvaluate \\(x+1\\).";
    const [part]=addressedParts([page],[0],false,1000,true);
    expect(resolveSpan([1,1],part.spans,2400)?.quote).toBe(page.split("\n")[0]);
    expect(part.spans.map(s=>s.text).join("")).toBe(page);
  });
  it("holds corrections, contradictory results and uncertain question links",()=>{
    expect(resolveInk(candidate,"balanced","verified").status).toBe("auto");
    expect(resolveInk(candidate,"manual","verified").status).toBe("pending");
    expect(resolveInk(candidate,"strict","unknown").status).toBe("pending");
    expect(resolveInk(candidate,"balanced","mismatch").text).toBeUndefined();
    expect(resolveInk({...candidate,region:{...region,index:1}},"balanced","verified").text).toBeUndefined();
    const corrected={...candidate,readings:[read,{...read,correction:"sign replaced"}]};
    const held=resolveInk(corrected,"balanced","verified");
    expect(held.status).toBe("pending");
    expect(held.choices[0]).toBe("\\(2x\\)");
    const single={...candidate,readings:[read]};
    expect(resolveInk(single,"balanced","verified").text).toBeUndefined();
    expect(resolveInk(single,"economy","verified").status).toBe("auto");
    expect(resolveInk(corrected,"economy","verified").status).toBe("image");
    expect(resolveInk(candidate,"manual","verified",{id:"a",target:"other",nonce:"1",action:"approve",text:"incorrect"}).status).toBe("pending");
  });
  it("checks the link and the maths for a next-page continuation",()=>{
    const joined={...candidate,region:{...region,endPage:3}};
    expect(resolveInk(joined,"balanced","verified").status).toBe("pending");
    const linked={...joined,readings:joined.readings.map(r=>({...r,continues:true}))};
    expect(resolveInk(linked,"balanced","verified").status).toBe("auto");
    expect(resolveInk(linked,"balanced","unknown").status).toBe("pending");
    expect(resolveInk({...linked,region:{...region,endPage:4}},"balanced","verified").status).toBe("pending");
  });
  it("applies an approved solution with no writer call even for a newly answered topic",async()=>{
    const cacheDir=await mkdtemp(join(tmpdir(),"ink-review-"));
    try{
      let attempts=0;
      const c={id:"C1",label:"Derivative",week:1};
      const problem:PageUnit={...question,kind:"problem",concepts:["C1"],sourceId:"q",sourceName:"Question",sourcePath:"q.pdf",sourceClass:"problem",solution:"2x"};
      const result=await writeWeek({cacheDir,cacheOnly:true,reviewOnly:true,concepts:[c],tree:new Map([["C1",c]]),
        units:()=>[problem],agent:async()=>{attempts++;throw Error("No new writing")},progress:()=>{},warnings:[],label:"Week 1"});
      expect(attempts).toBe(0);
      expect(result.concepts[0].written).toBe(false);
      expect(result.concepts[0].problems).toBe(1);
    }finally{await rm(cacheDir,{recursive:true,force:true})}
  });
  it("reserves space for study pages and prioritizes pending images over optional previews",()=>{
    const auto={id:"1",status:"auto",week:1,image:"A".repeat(2000)} as InkReview;
    const todo={...auto,id:"2",status:"pending" as const,week:2};
    const saved={...auto,id:"3",status:"approved" as const,applied:"n"};
    const packed=packReviews([auto,todo,saved],2500);
    expect(packed.kept).toEqual([todo,{...saved,image:""}]);
    expect(packed.deferred).toEqual([1]);
    expect(packed.bytes).toBeLessThanOrEqual(2500);
  });
  it("isolates weeks, rereads just a marked area once and reuses a reviewed answer",async()=>{
    const work=await mkdtemp(join(tmpdir(),"ink-test-"));
    try{
      const sources=[{id:"q",path:"L1 qns.pdf",fingerprint:"v1"},{id:"a",name:"L1 solns",path:"L1 solns.pdf",fingerprint:"v2"}];
      const req={step:"process",sources,weekScope:[1],handwriting:"manual"} as PipelineRequest;
      const result={processed:sources,warnings:[]} as unknown as PipelineResult;
      const done=new Map<string,Breakdown>([["q",{units:[{...question,kind:"problem",concepts:["c"]}]} as unknown as Breakdown],
        ["a",{units:[],inkPages:[2,6]} as unknown as Breakdown]]);
      let reads=0,opened=0;
      const ink:InkRun=async<T,>(data:object):Promise<T>=>{
        if("pages" in data){expect(data.pages).toEqual([2]);return [region] as T}
        if("validate" in data)return ["verified"] as T;
        return ["AQ=="] as T;
      };
      const run=()=>handwriting({req,result,work,done,ink,week:()=>1,progress:()=>{},fileOf:async s=>{opened++;return s.path},
        agent:async task=>{
          if(++reads===3)expect(task.images).toEqual(["ink-1.jpg","detail.jpg"]);
          return {"ink-1.jpg":read};
        }});
      const [first]=await run();
      expect(first.status).toBe("pending");
      expect(reads).toBe(2);
      const q={...question,sourceId:"q",kind:"problem"} as unknown as PageUnit;
      attachInk([q],[first]);
      expect(q.solution).toBeUndefined();
      req.step="pages";req.weeksToRender=[1];result.processed=[];
      const decision:InkDecision={id:first.id,action:"reread",nonce:"a",rect:[0.1,0.2,0.4,0.5]};
      req.inkDecisions=[decision];
      expect((await run())[0].status).toBe("pending");
      await run();
      expect(reads).toBe(3);
      req.inkDecisions=[{id:first.id,action:"approve",nonce:"b",text:"\\(2x\\)",target:"p"}];
      const approved=await run();
      expect(approved[0].status).toBe("approved");
      const other={...q,sourceId:"other"};
      attachInk([q,other],approved);
      expect(q.solution).toBe("\\(2x\\)");
      expect(other.solution).toBeUndefined();
      expect(opened).toBe(2);
      expect(reads).toBe(3);
      req.weekScope=[2];
      expect(await run()).toEqual([]);
      req.weekScope=[1];sources[0].fingerprint="new";
      expect(await run()).toEqual([]);
    }finally{await rm(work,{recursive:true,force:true})}
  });
});
