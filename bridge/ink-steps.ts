// Keep visual agreement distinct from mathematical equivalence. Only independent
// observations of the same expression may become a confirmed transcription.
import { formulaTokens } from "./math-pages.ts";
import type { InkRun, Rect } from "./handwriting.ts";

export const detailLevels = ["answers","standard","complete","archival"] as const;
export type InkDetail = typeof detailLevels[number];
export type InkOptions = { inkDetail?:InkDetail; inkRetries?:number; inkBudget?:number };
export type InkLine = { tex:string; rect?:Rect; unsure?:boolean; note?:boolean };
export type InkStep = InkLine & {
  status:"confirmed"|"equivalent"|"uncertain"|"conflict";
  choices:string[]; check?:"verified"|"mismatch"|"unknown"; mark?:Rect;
  symbols?:string[]; signSuggestion?:boolean;
};
export type InkVote = { tex:string; mark?:Rect; absent?:boolean };
type Check = NonNullable<InkStep["check"]>;

export function rectangle(v:unknown): Rect|undefined {
  if(!Array.isArray(v) || v.length!==4 || v.some(n=>!Number.isFinite(n) || n<0 || n>1000))return;
  const [x,y,r,b]=v;
  if(r>x && b>y)return [x/1000,y/1000,r/1000,b/1000];
}
export function padded([x,y,r,b]:Rect):Rect {
  return [Math.max(0,x-.045),Math.max(0,y-.05),Math.min(1,r+.045),Math.min(1,b+.05)];
}
export const displayLine=(tex:string)=>"\\("+tex+"\\)";
export const workingText=(steps:InkLine[])=>steps.map(s=>displayLine(s.tex)).join("\n\n");

// A leading equals continues the preceding line. Never cancel factors, sort
// terms or conflate superscripts with subscripts when comparing handwriting.
function key(tex:string) {
  return formulaTokens(displayLine(tex.replace(/^\s*=/,"").replace(/\\(?:big|Big)[lr]?\b/g,"")));
}

// A gap must remain visible. Concatenating equations across an omitted
// operation can assert a false equality. An agreed answer stands on its own.
export function publishWorking(steps:InkStep[],answer:string) {
  const lines=steps.filter(s=>!s.note);
  const hasAnswer=key(lines.at(-1)?.tex.split("=").at(-1)??"")===key(answer);
  const body=hasAnswer ? lines.slice(0,-1) : lines;
  if(!body.some(s=>s.status==="confirmed"))return displayLine(answer);
  const result:string[]=[];
  for(const step of body){
    if(step.status==="confirmed")result.push(displayLine(step.tex));
    else if(result.at(-1)!=="[Working awaiting review]")result.push("[Working awaiting review]");
  }
  const last=lines.at(-1);
  result.push(displayLine(hasAnswer && last?.status==="confirmed" ? last.tex:answer));
  return result.join("\n\n");
}

type Pair = [InkLine|undefined,InkLine|undefined];
function overlap(a:Rect,b:Rect) {
  const area=([x,y,r,d]:Rect)=>(r-x)*(d-y);
  const shared=Math.max(0,Math.min(a[2],b[2])-Math.max(a[0],b[0]))*
    Math.max(0,Math.min(a[3],b[3])-Math.max(a[1],b[1]));
  return shared/Math.min(area(a),area(b));
}

// Ordered alignment permits an omitted line without shifting every later
// comparison. The same formula elsewhere on the sheet is not a second vote.
function align(a:InkLine[], b:InkLine[]) {
  const rows=Array.from({length:a.length+1},()=>new Array<number>(b.length+1).fill(0));
  const scores=a.map(l=>b.map(r=>{
    const hit=l.rect && r.rect ? overlap(l.rect,r.rect) : undefined;
    if(hit===0 || !!l.note!==!!r.note)return -1;
    return key(l.tex)===key(r.tex) ? 6 : (hit??.25)>.18 ? 1 : -1;
  }));
  for(let i=1;i<=a.length;i++)for(let j=1;j<=b.length;j++)
    rows[i][j]=Math.max(rows[i-1][j],rows[i][j-1],rows[i-1][j-1]+scores[i-1][j-1]);
  const result:Pair[]=[];
  let i=a.length,j=b.length;
  while(i || j){
    if(i && j && rows[i][j]===rows[i-1][j-1]+scores[i-1][j-1])result.push([a[--i],b[--j]]);
    else if(i && (!j || rows[i][j]===rows[i-1][j]))result.push([a[--i],undefined]);
    else result.push([undefined,b[--j]]);
  }
  return result.reverse();
}

function differentSymbols(strings:string[]) {
  if(strings.length<2)return;
  const tokens=strings.map(s=>s.match(/\\[a-zA-Z]+|[^\s]/gu)??[]);
  while(tokens.every(t=>t.length && t[0]===tokens[0][0]))for(const t of tokens)t.shift();
  while(tokens.every(t=>t.length && t.at(-1)===tokens[0].at(-1)))for(const t of tokens)t.pop();
  const labels=tokens.map(t=>t.join("")||"∅");
  if(labels.every(s=>s.length<=25) && new Set(labels).size===labels.length)return labels;
}

export function reconcile(a:InkLine[], b:InkLine[], votes:Record<number,InkVote[]>={}, bands:Rect[]=[]) {
  const pairs=align(a,b);
  // Flag substantial intervening ink that *both* readers skipped. Exclude
  // neighbouring exercises outside the span of the observed working.
  const seen=[...a,...b].flatMap(l=>l.rect?[l.rect]:[]);
  const top=Math.min(...seen.map(r=>r[1])),bottom=Math.max(...seen.map(r=>r[3]));
  for(const rect of bands){
    if(rect[1]<top || rect[3]>bottom || rect[2]-rect[0]<.22 || rect[3]-rect[1]<.05 ||
      seen.some(r=>overlap(rect,r)>.2))continue;
    const i=pairs.findIndex(([l,r])=>((l?.rect??r?.rect)?.[1]??0)>rect[1]);
    pairs.splice(i<0 ? pairs.length:i,0,[{tex:"",rect,unsure:true},undefined]);
  }
  return pairs.flatMap(([l,r],i):InkStep[]=>{
    const extra=votes[i]??[];
    const observed=[l,r,...extra].filter((v):v is InkLine=>!!v?.tex);
    const trusted=observed.filter(v=>!v.unsure);
    const match=trusted.find(v=>trusted.filter(o=>key(o.tex)===key(v.tex)).length>=2);
    if(!match && extra.filter(v=>v.absent).length>=2)return [];
    const tex=match?.tex??observed[0]?.tex??"";
    const choices=[...new Map(observed.map(v=>[key(v.tex),v.tex])).values()];
    const status=match ? "confirmed" : choices.length>1 ? "conflict":"uncertain";
    return [{tex,rect:l?.rect??r?.rect, note:l?.note||r?.note,choices,status,
      symbols:differentSymbols(choices),mark:extra.find(v=>v.mark)?.mark}];
  });
}

export async function checkWorking(groups:{question:string;steps:InkStep[];correction?:boolean}[],ink:InkRun) {
  const items=groups.flatMap(g=>g.steps.filter(s=>s.tex && !s.note).map(step=>({question:g.question,step,correction:g.correction})));
  if(!items.length)return;
  const checks=await ink<{check:Check;equivalent:boolean;sign?:string}[]>({validate:items.map(({question,step,correction})=>
    ({question,correction,line:step.tex,compare:step.status==="conflict" ? step.choices : []}))});
  for(const [i,{step}] of items.entries()){
    const result=checks[i];
    if(!result?.check)continue;
    step.check=result.check;
    if(result.equivalent && step.status==="conflict")step.status="equivalent";
    if(step.check==="mismatch"){
      step.status="conflict";
      if(result.sign && step.choices.length===1){
        step.signSuggestion=true;
        step.choices.push(result.sign);
        step.symbols=step.choices.map(v=>/^[−-]/.test(v.split("=")[1].trim())?"−":"+");
      }
    }
  }
}
