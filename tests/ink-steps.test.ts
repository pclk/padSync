import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe,expect,it } from "vitest";
import { handwriting, type InkRun } from "../bridge/handwriting";
import { publishWorking, reconcile, rectangle } from "../bridge/ink-steps";
import type { AgentTask, Breakdown, PipelineRequest, PipelineResult } from "../bridge/pipeline";

const line=(tex:string,y:number)=>({tex,rect:rectangle([50,y,930,y+120])});
describe("recovering handwritten working",()=>{
  it("aligns omissions and keeps explicit factors and repeated equations at separate positions",()=>{
    const a=[line("x^{2}",10),line("1\\cdot x",200),line("x",400)];
    const b=[line("x^2",12),line("x",410)];
    const steps=reconcile(a,b);
    expect(steps.map(s=>s.status)).toEqual(["confirmed","uncertain","confirmed"]);
    expect(reconcile(a,b,{1:[{tex:"1\\cdot x"}]}).map(s=>s.status)).toEqual(["confirmed","confirmed","confirmed"]);
    expect(reconcile([line("x",10)],[line("x",500)])).toHaveLength(2);
    expect(reconcile([line("1\\cdot x",100)],[line("x",100)])[0].status).toBe("conflict");
  });
  it("publishes agreed work on both sides of a visible gap, keeping the disputed text private",()=>{
    const a=[line("x",0),line("x+1",200),line("2x",400),line("=4",700)];
    const b=[a[0],line("x-1",200),a[2],a[3]];
    expect(publishWorking(reconcile(a,b),"4")).toBe("\\(x\\)\n\n[Working awaiting review]\n\n\\(2x\\)\n\n\\(=4\\)");
  });
  it("does not invent a transformation when both readers skipped an intervening band",()=>{
    const a=[line("x",10),line("2x",700)];
    expect(reconcile(a,a,{},[[.2,.4,.8,.6]])[1]).toMatchObject({tex:"",status:"uncertain"});
    expect(rectangle([-2,5,9,10])).toBeUndefined();
    expect(rectangle([1,1,2,1])).toBeUndefined();
  });
  it("exposes the differing symbols and never treats an unsure read as a deciding vote",()=>{
    const a=[line("x+2",10)], b=[line("x-2",10)];
    expect(reconcile(a,b)[0]).toMatchObject({status:"conflict",symbols:["+","-"]});
    expect(reconcile(a,[{...a[0],unsure:true}])[0].status).toBe("uncertain");
    expect(reconcile(a,b,{0:[{tex:"x-2"}]})[0]).toMatchObject({tex:"x-2",status:"confirmed"});
  });
});

async function scenario(options:Partial<PipelineRequest>,answer:string){
  const work=await mkdtemp(join(tmpdir(),"ink-steps-test-"));
  const q={id:"p",page:2,quote:"Evaluate \\(x\\).",kind:"problem",concepts:["c"]};
  const sources=[{id:"q",path:"L1 qns.pdf",fingerprint:"q1"},{id:"a",name:"L1 solns",path:"L1 solns.pdf",fingerprint:"a1"}];
  const req={step:"process",sources,roles:{},weekScope:[1],handwriting:"balanced",...options} as PipelineRequest;
  const result={processed:sources,warnings:[]} as unknown as PipelineResult;
  const done=new Map([["q",{units:[q]}],["a",{units:[],inkPages:[2,8]}]]) as unknown as Map<string,Breakdown>;
  const calls:Parameters<AgentTask>[0][]=[];
  const ink:InkRun=async<T,>(data:object):Promise<T>=>{
    if("pages" in data)return [{index:0,page:2,registered:true,digest:"d",image:"AQ==",layer:"Ag=="}] as T;
    if("validate" in data)return (data.validate as {line?:string;answer?:string}[]).map(e=>e.line?
      {check:"unknown",equivalent:false}:e.answer==="9"?"mismatch":"verified") as T;
    return ["Aw=="] as T;
  };
  const run=async()=>handwriting({req,result,work,done,ink,week:()=>1,progress:()=>{},fileOf:async s=>s.path,
    tokensUsed:()=>calls.length*18000,agent:async task=>{
      calls.push(task);
      if(calls.length>2)return {"ink-1.jpg":{tex:calls.length===3?answer:"x+1",uncertain:false}};
      return {"ink-1.jpg":{q:1,answer:"x",unsure:false,correction:"",continues:false,
        lines:[{tex:calls.length===1?"x+1":"x-1",box:[100,100,600,250]},{tex:"=x",box:[100,500,600,660]}]}};
    }});
  try {
    const [review]=await run();
    expect(result.warnings).toEqual([]);
    const count=calls.length;
    result.processed=[];req.step="pages";req.weeksToRender=[1];
    const [cached]=await run();
    expect(cached.text).toEqual(review.text);
    req.inkDecisions=[{id:review.id,action:"approve",target:q.id,nonce:"bad",text:"\\(9\\)"}];
    const [bad]=await run();
    expect(bad.status).toBe("pending");
    expect(bad.check).toBe("mismatch");
    expect(calls.length).toBe(count);
    return {calls,review};
  }finally{await rm(work,{recursive:true,force:true})}
}
describe("bounded independent detail reads",()=>{
  it("recovers a conflicting step despite identical final answers, then reuses it",async()=>{
    const {review,calls}=await scenario({},"x-1");
    expect(calls).toHaveLength(3);
    expect(calls[2].escalate).toBe(true);
    expect(calls[2].files["ink-1.jpg"]).toEqual(Buffer.from("Aw==","base64"));
    expect(review.text).toBe("\\(x-1\\)\n\n\\(=x\\)");
    expect(review.status).toBe("auto");
  });
  it("uses the independent role only for persistent disagreements",async()=>{
    const {calls,review}=await scenario({},"x+2");
    expect(calls[3].independentInk).toBe(true);
    expect(review.status).toBe("auto");
  });
  it("respects the retry and token limits and withholds disputed working",async()=>{
    for(const options of [{inkRetries:0},{inkBudget:16000},{escalate:false}]){
      const {calls,review}=await scenario(options,"x+2");
      expect(calls).toHaveLength(options.inkRetries===0?2:3);
      expect(review).toMatchObject({partial:true,status:"pending",text:"\\(x\\)"});
    }
  });
  it("skips detail calls in answers-only mode",async()=>{
    const {calls,review}=await scenario({inkDetail:"answers"},"");
    expect(calls).toHaveLength(2);
    expect(review.text).toBe("\\(x\\)");
    expect(review.steps).toBeUndefined();
  });
});
