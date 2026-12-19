import { useLiveQuery } from "dexie-react-hooks";
import { useRef, useState, type PointerEvent } from "react";
import type { InkDecision, Rect } from "../../../bridge/handwriting";
import { courseInk, decideInk, waiting, type ReviewEntity } from "@/lib/handwriting";
import { tex } from "@/lib/tex";
import { courseKeys, useCourseValue, startPipeline, useCourseJobs } from "@/lib/course-jobs";
import { courseWeeks, defaultPlan, scopeWeeks, inLectureGroup } from "@/lib/source-plan";
import type { FolderEntity } from "@/lib/types";

function Formula({value}:{value:string}){
  return <div className="overflow-x-auto whitespace-pre-wrap py-1">{value.split(/(\\\([\s\S]*?\\\))/g).map((s,i)=>i%2?
    <span key={i} dangerouslySetInnerHTML={{__html:tex(s.slice(2,-2),false)}}/>:<span key={i}>{s}</span>)}</div>;
}

function HandwritingItem({row,busy}:{row:ReviewEntity;busy:boolean}){
  const r=row.data;
  const [target,setTarget]=useState(r.decision?.target??r.target??"");
  const [text,setText]=useState(r.decision?.text??r.draft??r.text??r.choices[0]??"");
  const [error,setError]=useState("");
  const [rect,setRect]=useState<Rect>();
  const [saving,setSaving]=useState(false);
  const start=useRef<[number,number]|null>(null);
  function draw(e:PointerEvent<HTMLDivElement>){
    const box=e.currentTarget.getBoundingClientRect();
    const x=Math.max(0,Math.min(1,(e.clientX-box.left)/box.width));
    const y=Math.max(0,Math.min(1,(e.clientY-box.top)/box.height));
    if(e.type==="pointerdown"){
      e.currentTarget.setPointerCapture(e.pointerId);
      start.current=[x,y]; setRect(undefined);
    }else if(start.current){
      const [a,b]=start.current;
      if(Math.abs(x-a)>.025 && Math.abs(y-b)>.025)setRect([Math.min(x,a),Math.min(y,b),Math.max(x,a),Math.max(y,b)]);
      if(e.type!=="pointermove")start.current=null;
    }
  }
  const [aspect,setAspect]=useState(1);
  const [selected,select]=useState<number>();
  const step=selected===undefined?undefined:r.steps?.[selected];
  const disputed=r.steps?.filter(s=>s.status!=="confirmed").length;
  function replaceStep(value:string){
    if(!step)return;
    const pieces=text.split("\n\n");
    const index=r.steps!.slice(0,selected).filter(s=>s.tex).length;
    if(!step.tex)pieces.splice(index,0,"\\("+value+"\\)");
    else if([step.tex,...step.choices].some(t=>pieces[index]==="\\("+t+"\\)"))pieces[index]="\\("+value+"\\)";
    else {setError("This line was edited. Change it in the solution editor to keep your edits.");return}
    setText(pieces.join("\n\n"));setError("");
  }
  async function act(action:InkDecision["action"]){
    setSaving(true);setError("");
    try{
      await decideInk(row.notebookId,row.hlc,{id:r.id,action,nonce:crypto.randomUUID(),
        ...(action==="approve"?{text:text.trim(),target}:action==="reread"?{rect}:{})});
    }catch(e){setError((e as Error).message)}finally{setSaving(false)}
  }
  return <details className="border-t border-slate-200 py-3">
    <summary className="cursor-pointer font-medium">Week {r.week} · {r.file} · p. {r.page}{r.endPage && "–"+r.endPage} · {waiting(r)?"Awaiting render":r.status}</summary>
    <div className="space-y-2 pt-3">
      <p>{r.reason} <span className="text-slate-500">Answer check · {r.check}</span></p>
      <div className="relative touch-none select-none overflow-hidden rounded border bg-white" onPointerDown={draw} onPointerMove={draw} onPointerUp={draw} onPointerCancel={()=>{start.current=null}}>
        <img onLoad={e=>setAspect(e.currentTarget.naturalWidth/e.currentTarget.naturalHeight)} draggable={false} className="w-full" alt="Original handwritten working" src={"data:image/jpeg;base64,"+r.image}/>
        {rect && <div className="pointer-events-none absolute rounded-lg border-2 border-blue-600 bg-blue-400/10" style={{left:rect[0]*100+"%",top:rect[1]*100+"%",width:(rect[2]-rect[0])*100+"%",height:(rect[3]-rect[1])*100+"%"}}/>}
      </div>
      <p className="text-xs">Drag over a detail to read again. {rect && <button className="underline" onClick={()=>setRect(undefined)}>Clear selection</button>}</p>
      {!!r.steps?.length && <div className="space-y-2">
        <p className="text-xs text-slate-600">{r.steps.length} steps · {disputed} to check{r.partial && " · Only agreed steps and the answer are used for grading."}</p>
        <div className="flex flex-wrap gap-1">{r.steps.map((s,i)=>
          <button className={"rounded border px-2 py-1 text-xs "+(selected===i?"bg-blue-700 text-white":s.status==="confirmed"?"bg-slate-50":"bg-amber-50 text-amber-950")}
            key={i} onClick={()=>{select(i);setRect(s.mark??s.rect)}}>Step {i+1} · {s.status}</button>)}</div>
        {step && <div className="space-y-1 rounded border p-2">
          {rect && <svg className="mx-auto max-h-36 w-full" role="img" aria-label="Selected detail"
            viewBox={[rect[0]*1000*aspect-28,rect[1]*1000-30,(rect[2]-rect[0])*1000*aspect+56,(rect[3]-rect[1])*1000+60].join(" ")}>
            <image href={"data:image/jpeg;base64,"+r.image} width={1000*aspect} height={1000} preserveAspectRatio="none"/>
          </svg>}
          <p className="text-xs">Step {selected!+1} · Algebra check {step.check??"unknown"}</p>
          {step.signSuggestion && <p className="text-xs">The second sign passes the algebra check. Confirm it against the handwritten correction.</p>}
          {step.choices.map((choice,i)=><div key={i} className="flex items-center gap-2">
            <button className="btn btn-secondary btn-sm shrink-0" onClick={()=>replaceStep(choice)}>Use {step.symbols?.[i]??"option "+(i+1)}</button>
            <Formula value={"\\("+choice+"\\)"}/>
          </div>)}
          {!step.tex && <p>Check for missing working here. Add it in the editor or reread the selection.</p>}
        </div>}
      </div>}
      <label className="block">Link to question
        <select className="field w-full" value={target} onChange={e=>setTarget(e.target.value)}>
          <option value="">Select a question</option>
          {r.questions.map((q,i)=><option key={q.id} value={q.id}>p. {q.page} · {i+1} · {q.quote.slice(0,100)}</option>)}
        </select>
      </label>
      <Formula value={r.questions.find(q=>q.id===target)?.quote??""}/>
      {r.draft && <button className="btn btn-secondary btn-sm mr-1" onClick={()=>setText(r.draft!)}>Restore steps</button>}
      {r.choices.map((choice,i)=><button className="btn btn-secondary btn-sm mr-1" key={i} onClick={()=>setText(choice)}>Use reading {i+1}</button>)}
      <textarea maxLength={4000} className="field w-full font-mono text-xs" rows={4} aria-label="Edit solution" value={text} onChange={e=>setText(e.target.value)}/>
      <Formula value={text}/>
      <div className="flex flex-wrap gap-2">
        <button className="btn btn-primary btn-sm" disabled={busy||saving||!text.trim()||!target} onClick={()=>void act("approve")}>Approve edited solution</button>
        <button className="btn btn-secondary btn-sm" disabled={busy||saving} onClick={()=>void act("reread")}>{rect?"Reread selection":"Read again"}</button>
        <button className="btn btn-secondary btn-sm" disabled={busy||saving} onClick={()=>void act("image")}>Keep image only</button>
      </div>
      {error && <p role="alert">{error}</p>}
    </div>
  </details>;
}

export function HandwritingReview({folder}:{folder:FolderEntity}){
  const [plan]=useCourseValue(courseKeys(folder.id).sourcePlan,defaultPlan);
  const rows=useLiveQuery(()=>courseInk(folder.id),[folder.id]);
  const busy=useCourseJobs(folder.id).length>0;
  const dialog=useRef<HTMLDialogElement>(null);
  const [error,setError]=useState("");
  if(!rows?.length || !folder.data.course)return null;
  const weeks=scopeWeeks(plan,courseWeeks(folder.data.course));
  const chosen=rows.filter(r=>inLectureGroup(plan,r.data.path??r.data.file) && (!weeks || weeks.includes(r.data.week)));
  if(!chosen.length)return null;
  const changed=[...new Set(chosen.filter(r=>waiting(r.data)).map(r=>r.data.week))];
  const pending=chosen.filter(r=>r.data.status==="pending" && !waiting(r.data));
  const apply=async()=>{
    try{await startPipeline(folder,"pages",{applyHandwriting:true,weeksToRender:changed,weekScope:changed});dialog.current?.close()}
    catch(e){setError((e as Error).message)}
  };
  return <>
    <button className="btn btn-secondary btn-sm" onClick={()=>dialog.current?.showModal()}>Handwriting · {pending.length} to review{changed.length?" · edits ready":""}</button>
    <dialog ref={dialog} className="m-auto max-h-[90dvh] w-[min(44rem,96vw)] overflow-y-auto rounded-xl bg-white p-5 text-sm text-slate-800 shadow-xl backdrop:bg-black/30">
      <div className="flex items-center justify-between"><h2 className="text-lg font-semibold">Handwritten solutions</h2><button className="btn btn-secondary btn-sm" onClick={()=>dialog.current?.close()}>Close</button></div>
      <p className="my-2 text-slate-500">Review uncertain working before grading. Saved decisions sync across devices. Render to apply them to the selected weeks.</p>
      {!!changed.length && <button className="btn btn-primary btn-sm mb-3" disabled={busy} onClick={()=>void apply()}>Render reviewed weeks ({changed.join(", ")})</button>}
      {error && <p role="alert">{error}</p>}
      {[...pending,...chosen.filter(r=>!pending.includes(r))].map(r=><HandwritingItem key={r.id+r.hlc} row={r} busy={busy}/>)}
    </dialog>
  </>;
}
