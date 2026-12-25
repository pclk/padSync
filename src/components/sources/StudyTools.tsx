import { useLiveQuery } from "dexie-react-hooks";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useEffect, useState } from "react";
import { addStudyJob, pendingTools, pollStudyJob, removeStudyJob, requestPractice, type ToolJob as Pending } from "@/lib/study-jobs";
import { completeDiagnostic, requestDiagnostic, type DiagnosticPlan } from "@/lib/diagnostics";
import { dueFollowUps, materializeFollowUp } from "@/lib/follow-ups";
import { courseStudy } from "@/lib/study";
import { findPracticeProblem } from "@/lib/transfer-practice";
import type { FolderEntity } from "@/lib/types";
import { Dialog } from "../Dialog";

// Per concept on the course page: a short diagnostic when an error could have more than one cause
// (FT-025), a problem in an unfamiliar setting (FT-026), and the delayed checks on corrected
// misconceptions that are due (FT-027). Each asks the Mac and follows its job.

export function StudyTools({ course }: { course: FolderEntity }) {
  const concepts = course.data.course?.concepts ?? [];
  // Started from Today's plan (daily-session.ts): ?tool=diagnostic|practice&concept=…[&exam=1], or
  // from an open gap in the Study tab: ?tool=practice&concept=…&gap=….
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [concept, setConcept] = useState(() => { const c = params.get("concept"); return c && concepts.some((x) => x.id === c) ? c : (concepts[0]?.id ?? ""); });
  const [pending, setPending] = useState<Pending[]>(() => pendingTools(course.id));
  const [status, setStatus] = useState("");
  const [made, setMade] = useState<{ notebookId: string; label: string } | null>(null);
  const [diagnostic, setDiagnostic] = useState<{ job: Pending; plan: DiagnosticPlan } | null>(null);
  // Read with the clock when the records change (not on every render).
  const due = useLiveQuery(async () => dueFollowUps(await courseStudy(course.id), Date.now()).filter((d) => !d.check.sectionId && !d.check.jobId), [course.id]) ?? [];

  const add = (p: Pending) => {
    addStudyJob(course.id, p);
    setPending(pendingTools(course.id));
  };
  useEffect(() => {
    if (!pending.length || diagnostic) return;
    let live = true;
    const t = setInterval(async () => {
      for (const p of pending) {
        try {
          const result = await pollStudyJob(course, p);
          if (!live) return;
          if (!result) continue;
          if (result.kind === "diagnostic") {
            setDiagnostic({ job: p, plan: result.plan });
            return;
          }
          setPending(pendingTools(course.id));
          if (result.kind === "failed") setStatus(result.error);
          if (result.kind === "notebook") setMade(result);
          return;
        } catch (e) { if (live) setStatus((e as Error).message); }
      }
    }, 4000);
    return () => { live = false; clearInterval(t); };
  }, [pending, course, diagnostic]);

  const run = (kind: Pending["kind"], ask: () => Promise<string>, extra: Partial<Pending> = {}) => async () => {
    setStatus("");
    try { add({ kind, jobId: await ask(), concept: extra.concept ?? concept, ...extra }); } catch (e) { setStatus((e as Error).message); }
  };
  // Aimed at what's open on the concept; one already written for it and not tried is opened (`go`) or linked.
  const practise = async (c: string, o: { examMode?: boolean; gapId?: string } = {}, go = false) => {
    setStatus("");
    try {
      const page = await requestPractice(course.id, c, o);
      setPending(pendingTools(course.id));
      if (page && go) navigate(`/notebook?id=${page.notebookId}#section-${page.sectionId}`);
      else if (page) setMade({ notebookId: page.notebookId, label: `${page.title}: already written for this, not tried yet` });
    } catch (e) { setStatus((e as Error).message); }
  };
  // Today's tool runs once: the parameters are dropped, so coming back doesn't start it again.
  useEffect(() => {
    const tool = params.get("tool");
    const c = params.get("concept");
    if (!tool || !c || !concepts.some((x) => x.id === c)) return;
    const exam = params.get("exam") === "1";
    const gap = params.get("gap") ?? undefined;
    const next = new URLSearchParams(params);
    for (const k of ["tool", "concept", "exam", "gap"]) next.delete(k);
    setParams(next, { replace: true });
    if (tool === "diagnostic") void run("diagnostic", () => requestDiagnostic(course.id, c), { concept: c })();
    else if (tool === "practice") {
      void (async () => {
        // The course's own problems first; a new one is written only when none is left untried, or for the gap you picked.
        const own = gap ? null : await findPracticeProblem(course.id, c, { examMode: exam }).catch(() => null);
        if (own) return navigate(`/notebook?id=${own.notebookId}#section-${own.sectionId}`);
        await practise(c, { examMode: exam, gapId: gap }, true);
      })();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [params]);
  if (!concepts.length) return null;
  return (
    <section aria-label="Study tools" className="space-y-2 rounded-xl border border-slate-200 bg-white p-2.5 text-sm" data-study-tools>
      <select aria-label="Concept" className="h-8 w-full rounded-lg border border-slate-200 bg-white px-1 text-xs" value={concept} onChange={(e) => setConcept(e.target.value)}>
        {concepts.map((c) => <option key={c.id} value={c.id}>{c.id} {c.label}</option>)}
      </select>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary btn-sm" onClick={run("diagnostic", () => requestDiagnostic(course.id, concept))} data-run-diagnostic>Run diagnostic</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => void practise(concept)} data-try-transfer>Try unfamiliar application</button>
      </div>
      <ExamStart course={course} onAsk={(mode, ask) => run("exam", ask, { concept: "the course", mode })()} />
      {due.length > 0 && (
        <ul className="space-y-1 text-xs" aria-label="Delayed checks due">
          {due.map((d) => (
            <li key={d.check.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1">Check on {d.concept} is due</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={run("followup", () => materializeFollowUp(course.id, d.concept, d.check.id), { concept: d.concept, checkId: d.check.id })}>Make the problem</button>
            </li>
          ))}
        </ul>
      )}
      {pending.length > 0 && <p className="text-xs text-slate-500">Waiting for the Mac: {pending.map((p) => `${p.kind} on ${p.concept}`).join(", ")}</p>}
      {status && <p role="status" className="text-xs text-slate-600">{status}</p>}
      {made && <Link className="text-xs font-medium text-brand-700 underline" to={`/notebook?id=${made.notebookId}`}>{made.label}</Link>}
      {diagnostic && <DiagnosticRunner course={course} concept={diagnostic.job.concept} plan={diagnostic.plan} onClose={() => {
        removeStudyJob(course.id, diagnostic.job);
        setPending(pendingTools(course.id));
        setDiagnostic(null);
      }} onExercise={(id, label) => setMade({ notebookId: id, label })} />}
    </section>
  );
}

/** One question at a time, no feedback until all are answered; then the gap found and its exercise. */
export function DiagnosticRunner({ course, concept, plan, onClose, onExercise }: { course: FolderEntity; concept: string; plan: DiagnosticPlan; onClose(): void; onExercise(notebookId: string, label: string): void }) {
  const [i, setI] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [result, setResult] = useState<Awaited<ReturnType<typeof completeDiagnostic>> | null>(null);
  const finish = async (a: Record<string, string>, choose?: string) => {
    const r = await completeDiagnostic(course, concept, plan, a, { choose });
    setResult(r);
    if (r.summary.nextExercise) onExercise(r.summary.nextExercise.notebookId, `Exercise on ${plan.hypotheses.find((h) => h.id === (r.result.diagnosedHypothesisId ?? choose))?.label ?? concept}`);
  };
  const q = plan.questions[i];
  return (
    <Dialog title={`Diagnostic · ${concept}`} onClose={onClose} onSubmit={onClose} size="max-w-lg">
      <div className="mt-2 space-y-3 text-sm" data-diagnostic>
        {plan.singleCause && !result && (
          <>
            <p>{plan.singleCause} No diagnostic needed: one gap explains it.</p>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void finish({})}>Start targeted exercise</button>
          </>
        )}
        {!plan.singleCause && !result && q && (
          <>
            <p className="text-xs text-slate-500">Question {i + 1} of {plan.questions.length}</p>
            <p className="font-medium">{q.prompt}</p>
            <ul className="space-y-1">
              {q.options.map((o) => (
                <li key={o.id}>
                  <button type="button" className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-left hover:bg-slate-50" data-option={o.id}
                    onClick={() => { const next = { ...answers, [q.id]: o.id }; setAnswers(next); if (i + 1 < plan.questions.length) setI(i + 1); else void finish(next); }}>{o.text}</button>
                </li>
              ))}
            </ul>
          </>
        )}
        {result && (
          <div role="status" data-diagnosed={result.result.diagnosedHypothesisId ?? "inconclusive"}>
            {result.result.confidence === "inconclusive" ? (
              <>
                <p>Your answers don&apos;t point clearly to one gap. Which would you like to drill?</p>
                {!result.summary.nextExercise && plan.hypotheses.map((h) => <button key={h.id} type="button" className="btn btn-secondary btn-sm mr-1 mt-1" onClick={() => void finish(answers, h.id)}>{h.label}</button>)}
              </>
            ) : (
              <p>The gap: <span className="font-medium">{plan.hypotheses.find((h) => h.id === result.result.diagnosedHypothesisId)?.label}</span>{result.result.confidence === "mixed" ? " (likely, not certain)" : ""}. An exercise on it is ready.</p>
            )}
          </div>
        )}
      </div>
      <div className="mt-4 flex justify-end"><button type="submit" className="btn btn-secondary" data-autofocus>Close</button></div>
    </Dialog>
  );
}

/** A course exam: practice, or a timed paper in the course's format (set here). */
function ExamStart({ course, onAsk }: { course: FolderEntity; onAsk(mode: "practice" | "timed-mock", ask: () => Promise<string>): void }) {
  const f = course.data.course?.examFormat;
  const [editing, setEditing] = useState(false);
  const [duration, setDuration] = useState(String(f?.durationMinutes ?? 120));
  const [count, setCount] = useState(String(f?.questionCount ?? 6));
  const [sheet, setSheet] = useState(f?.permittedMaterials.find((m) => m.kind === "formula-sheet")?.contentMd ?? "");
  const ask = (mode: "practice" | "timed-mock") => onAsk(mode, async () => (await import("@/lib/exams")).requestExam(course.id, mode));
  const save = async () => {
    const { updateData } = await import("@/lib/store");
    await updateData<FolderEntity["data"]>(course.id, (d) => ({ ...d, course: { ...d.course!, examFormat: { durationMinutes: Math.max(5, Number(duration) || 120), questionCount: Math.max(1, Number(count) || 6), permittedMaterials: sheet.trim() ? [{ label: "Formula sheet", kind: "formula-sheet", contentMd: sheet }] : [] } } }));
    setEditing(false);
  };
  return (
    <div className="space-y-1 border-t border-slate-100 pt-2" data-exam-start>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn btn-secondary btn-sm" onClick={() => ask("practice")}>Start course exam</button>
        <button type="button" className="btn btn-secondary btn-sm" disabled={!f} title={f ? `${f.questionCount} questions, ${f.durationMinutes} min` : "Set the paper format first"} onClick={() => ask("timed-mock")}>Timed mock paper</button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEditing(!editing)}>Paper format</button>
      </div>
      {editing && (
        <div className="space-y-1 text-xs">
          <label className="flex items-center gap-2">Minutes <input className="h-7 w-16 rounded border border-slate-200 px-1" value={duration} onChange={(e) => setDuration(e.target.value)} inputMode="numeric" /></label>
          <label className="flex items-center gap-2">Questions <input className="h-7 w-16 rounded border border-slate-200 px-1" value={count} onChange={(e) => setCount(e.target.value)} inputMode="numeric" /></label>
          <label className="block">Formula sheet (Markdown, maths in LaTeX)<textarea className="mt-1 h-20 w-full rounded border border-slate-200 p-1" value={sheet} onChange={(e) => setSheet(e.target.value)} /></label>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => void save()}>Save format</button>
        </div>
      )}
    </div>
  );
}
