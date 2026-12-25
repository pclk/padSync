import { useEffect, useState } from "react";
import { readJob } from "@/lib/ask-job";
import { recordFollowUpAttempt } from "@/lib/follow-ups";
// Loaded when used: it brings zod, which the notebook doesn't load at startup.
import type { TransferAssessment } from "@/lib/transfer-practice";
import { db } from "@/lib/db";
import type { SectionEntity } from "@/lib/types";

// On a delayed check's page (FT-027): record how the attempt went — on your own, with a hint or a
// look at the solution first, or not solved. On a transfer problem's page (FT-026): send the attempt
// to be judged against the checkpoints of carrying the concept over.

export function FollowUpRecord({ followUp, revealedBeforeSubmit }: { followUp: NonNullable<SectionEntity["data"]["followUp"]>; revealedBeforeSubmit: boolean }) {
  const [hint, setHint] = useState(false);
  const [done, setDone] = useState("");
  const record = async (solved: boolean) => {
    const r = await recordFollowUpAttempt(followUp.courseId, followUp.concept, followUp.checkId, { at: Date.now(), solved, hintsUsed: hint ? 1 : 0, revealedBeforeSubmit });
    setDone(!r ? "This check is already over: nothing was recorded." : r.check.status === "passed" ? "Solved on your own: one more check in two weeks." : r.check.status === "assisted" ? "Solved with help: another fresh problem in three days." : "Not yet: the misconception is open again on your study record.");
  };
  if (done) return <p role="status" className="pointer-events-auto rounded-lg bg-white/95 p-2 text-xs text-slate-700 shadow" data-follow-up-recorded>{done}</p>;
  return (
    <div className="pointer-events-auto space-y-1 rounded-lg border border-slate-200 bg-white/95 p-2 text-xs shadow" data-follow-up-record>
      <label className="flex items-center gap-1.5"><input type="checkbox" checked={hint} onChange={(e) => setHint(e.target.checked)} /> I used a hint</label>
      <div className="flex gap-1.5">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void record(true)}>I solved it</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void record(false)}>I didn&apos;t</button>
      </div>
    </div>
  );
}

export function TransferCheck({ sectionId }: { sectionId: string }) {
  const [job, setJob] = useState<string | null>(null);
  const [result, setResult] = useState<TransferAssessment | null>(null);
  const [closed, setClosed] = useState<string[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!job) return;
    let live = true;
    const t = setInterval(async () => {
      const r = await readJob(job, "assessment.json");
      if (!live || r.status === "running") return;
      setJob(null);
      if (r.status === "failed") return setError(r.error);
      const { applyTransferAssessment, isIncompletePass, parseAssessment } = await import("@/lib/transfer-practice");
      const a = parseAssessment(r.text);
      if (!a) return setError("The assessment couldn't be read.");
      const section = (await db.entities.get(sectionId)) as SectionEntity;
      if (!section?.data.transferMeta || section.deleted) return setError("This problem is no longer available.");
      if (isIncompletePass(section, a)) return setError("The assessment didn't cover every checkpoint. Try Check transfer again.");
      const { courseOf } = await import("@/lib/study");
      const course = await courseOf(section.notebookId);
      if (course) setClosed(await applyTransferAssessment(course.id, section, a));
      setResult(a);
    }, 4000);
    return () => { live = false; clearInterval(t); };
  }, [job, sectionId]);
  const check = async () => {
    setError("");
    try {
      const section = (await db.entities.get(sectionId)) as SectionEntity;
      const el = document.querySelector<HTMLElement>(`[data-section-id="${CSS.escape(sectionId)}"]`);
      if (!el) throw new Error("Scroll to the page first.");
      const { sectionPng } = await import("@/lib/export");
      const png = await sectionPng(section, el, 1, { notes: false });
      const base64 = await new Promise<string>((ok) => { const r = new FileReader(); r.onload = () => ok(String(r.result).split(",")[1]); r.readAsDataURL(png); });
      const { assessTransferAttempt } = await import("@/lib/transfer-practice");
      setJob(await assessTransferAttempt(section, base64));
    } catch (e) { setError((e as Error).message); }
  };
  return (
    <div className="pointer-events-auto space-y-1 rounded-lg border border-slate-200 bg-white/95 p-2 text-xs shadow" data-transfer-check>
      {!result && <button type="button" className="btn btn-secondary btn-sm" disabled={!!job} onClick={() => void check()}>{job ? "Checking on the Mac…" : "Check transfer"}</button>}
      {error && <p role="alert" className="text-rose-700">{error}</p>}
      {result && (
        <div role="status" data-transferred={result.transferred} className="space-y-1">
          <p className="font-medium">{result.transferred === "full" ? "You carried the idea over." : result.transferred === "partial" ? "Partly carried over." : "The idea wasn't carried over yet."}</p>
          <ul className="space-y-0.5">{result.criteriaResults.map((c, i) => <li key={i}>{c.met ? "✓" : "✗"} {c.criterion}{c.note ? ` — ${c.note}` : ""}</li>)}</ul>
          {result.feedback && <p className="text-slate-700">{result.feedback}</p>}
          {closed.map((t) => <p key={t} className="text-emerald-700" data-gap-closed>Resolved on your study record: {t}. You can reopen it in the Study tab.</p>)}
        </div>
      )}
    </div>
  );
}
