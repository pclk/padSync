import type { InkDecision, InkReview } from "../../bridge/handwriting";
import { db } from "./db";
import { newEntity, putEntities } from "./store";
import type { Entity, SourceEntity } from "./types";
import { courseSources } from "./sources";

export type ReviewData = InkReview & { decision?: InkDecision };
export type ReviewEntity = Entity<"mathreview", ReviewData>;
const key = (id:string) => "math-"+id;
const live = (sources:SourceEntity[]) => new Map(sources.filter(s=>!s.deleted && s.data.state!=="deleted").map(s=>[s.id,s.data.fingerprint]));
const current = (r:ReviewData, hashes:Map<string,string>) =>
  hashes.get(r.source)===r.fingerprint && hashes.get(r.questionSource)===r.questionFingerprint;
export const waiting = (r:ReviewData) => r.decision && r.decision.nonce!==r.applied;

export async function courseInk(course:string,sources?:SourceEntity[],forProcessing=false) {
  const hashes=live(sources??await courseSources(course));
  const rows=await db.entities.where("[notebookId+kind]").equals([course,"mathreview"]).and(e=>!e.deleted).toArray() as ReviewEntity[];
  // The bridge checks decisions against a digest of the exact pixels, questions
  // and week. A file metadata change alone need not invalidate a correction.
  return rows.filter(({data:r})=>current(r,hashes) ||
    (forProcessing && r.decision && hashes.has(r.source) && hashes.has(r.questionSource))).sort((a,b)=>a.data.week-b.data.week || a.data.page-b.data.page || a.id.localeCompare(b.id));
}

export async function storeInk(course:string,items:InkReview[],sources:SourceEntity[]){
  const hashes=live(sources);
  const writes:ReviewEntity[]=[];
  for(const item of items){
    if(!current(item,hashes) || !/^[a-f0-9]{64}$/.test(item.id))continue;
    const id=key(item.id);
    const old=await db.entities.get(id) as ReviewEntity|undefined;
    if(old && (old.kind!=="mathreview" || old.notebookId!==course)) continue;
    // A decision may have arrived from the iPad while this job was running.
    const decision=old?.data.decision;
    const image=item.image || old?.data.image;
    if(!image)continue;
    const data={...item,image,...(decision?{decision}:{})};
    if(!old || old.deleted || JSON.stringify(old.data)!==JSON.stringify(data))
      writes.push(old?{...old,data,deleted:0}:newEntity("mathreview",course,item.source,data,id));
  }
  if(writes.length)await putEntities(writes);
}

export async function decideInk(course:string,stamp:string,decision:InkDecision){
  const e=(await courseInk(course)).find(e=>e.data.id===decision.id);
  if(!e || e.hlc!==stamp) throw new Error("This reading changed. Reopen it to review the latest version.");
  if(decision.action==="approve" && (!decision.text?.trim() || decision.text.length>4000 || !e.data.questions.some(q=>q.id===decision.target)))
    throw new Error("Choose the question and enter a reading of up to 4,000 characters.");
  if(!["approve","image","reread"].includes(decision.action))throw new Error("Unknown review action.");
  await putEntities([{...e,data:{...e.data,decision:{...decision,nonce:crypto.randomUUID()}}}]);
}
