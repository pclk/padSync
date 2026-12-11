import { useLiveQuery } from "dexie-react-hooks";
import { Link, useNavigate, useSearchParams } from "react-router";
import { useEffect, useState } from "react";
import { readJob } from "@/lib/ask-job";
import { completeDiagnostic, parseDiagnostic, requestDiagnostic, type DiagnosticPlan } from "@/lib/diagnostics";
import { dueFollowUps, materializeFollowUp, saveFollowUpProblem } from "@/lib/follow-ups";
import { courseStudy } from "@/lib/study";
import { findPracticeProblem, requestTransferProblem, saveTransferProblem } from "@/lib/transfer-practice";
import type { FolderEntity } from "@/lib/types";
import { Dialog } from "../Dialog";

// Per concept on the course page: a short diagnostic when an error could have more than one cause
// (FT-025), a problem in an unfamiliar setting (FT-026), and the delayed checks on corrected
// misconceptions that are due (FT-027). Each asks the Mac and follows its job.

type Pending = { kind: "diagnostic" | "transfer" | "followup" | "exam"; jobId: string; concept: string; checkId?: string; mode?: "practice" | "timed-mock" };
const key = (courseId: string) => `padsync.studytools.${courseId}`;
const load = (courseId: string): Pending[] => { try { return JSON.parse(localStorage.getItem(key(courseId)) ?? "[]"); } catch { return []; } };
const store = (courseId: string, p: Pending[]) => { try { localStorage.setItem(key(courseId), JSON.stringify(p)); } catch {} };
const FILE: Record<Pending["kind"], string> = { diagnostic: "diagnostic.json", transfer: "transfer.json", followup: "follow-up.json", exam: "exam.json" };

export function StudyTools({ course }: { course: FolderEntity }) {
  const concepts = course.data.course?.concepts ?? [];
  // Started from Today's plan (daily-session.ts): ?tool=diagnostic|practice&concept=…[&exam=1].
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const [concept, setConcept] = useState(() => { const c = params.get("concept"); return c && concepts.some((x) => x.id === c) ? c : (concepts[0]?.id ?? ""); });
  const [pending, setPending] = useState<Pending[]>(() => load(course.id));
  const [status, setStatus] = useState("");
  const [made, setMade] = useState<{ notebookId: string; label: string } | null>(null);
  const [diagnostic, setDiagnostic] = useState<{ concept: string; plan: DiagnosticPlan } | null>(null);
  // Read with the clock when the records change (not on every render).
  const due = useLiveQuery(async () => dueFollowUps(await courseStudy(course.id), Date.now()).filter((d) => !d.check.sectionId && !d.check.jobId), [course.id]) ?? [];

  const add = (p: Pending) => setPending((all) => { const next = [...all, p]; store(course.id, next); return next; });
  useEffect(() => {
    if (!pending.length) return;
    let live = true;
    const t = setInterval(async () => {
      for (const p of pending) {
        const r = await readJob(p.jobId, FILE[p.kind]);
        if (!live || r.status === "running") continue;
        setPending((all) => { const next = all.filter((x) => x.jobId !== p.jobId); store(course.id, next); return next; });
        if (r.status === "failed") { setStatus(r.error); continue; }
        try {
          if (p.kind === "diagnostic") {
            const plan = parseDiagnostic(r.text);
            if (!plan) setStatus("The Mac's diagnostic couldn't be read.");
            else setDiagnostic({ concept: p.concept, plan });
          } else if (p.kind === "exam") {
            const { parseExam, createExamNotebook } = await import("@/lib/exams");
            const paper = parseExam(r.text);
            if (!paper) setStatus("The Mac's exam was incomplete (each question needs a solution and a scheme adding up to its marks).");
            else setMade({ notebookId: await createExamNotebook(course, paper, p.mode ?? "practice"), label: paper.title });
          } else if (p.kind === "transfer") {
            setMade({ notebookId: await saveTransferProblem(course, p.concept, r.text), label: `${p.concept} in a new setting` });
          } else {
            const { notebookId } = await saveFollowUpProblem(course, p.concept, p.checkId!, r.text);
            setMade({ notebookId, label: `Follow-up check on ${p.concept}` });
          }
        } catch (e) { setStatus((e as Error).message); }
      }
    }, 4000);
    return () => { live = false; clearInterval(t); };
  }, [pending, course]);

  const run = (kind: Pending["kind"], ask: () => Promise<string>, extra: Partial<Pending> = {}) => async () => {
    setStatus("");
    try { add({ kind, jobId: await ask(), concept: extra.concept ?? concept, ...extra }); } catch (e) { setStatus((e as Error).message); }
  };
  // Today's tool runs once: the parameters are dropped, so coming back doesn't start it again.
  useEffect(() => {
    const tool = params.get("tool");
    const c = params.get("concept");
    if (!tool || !c || !concepts.some((x) => x.id === c)) return;
    const exam = params.get("exam") === "1";
    const next = new URLSearchParams(params);
    for (const k of ["tool", "concept", "exam"]) next.delete(k);
    setParams(next, { replace: true });
    if (tool === "diagnostic") void run("diagnostic", () => requestDiagnostic(course.id, c), { concept: c })();
    else if (tool === "practice") {
      void (async () => {
        // The course's own problems first; a new one is written only when none is left untried.
        const own = await findPracticeProblem(course.id, c, { examMode: exam }).catch(() => null);
        if (own) return navigate(`/notebook?id=${own.notebookId}#section-${own.sectionId}`);
        await run("transfer", () => requestTransferProblem(course.id, c, undefined, { examMode: exam }), { concept: c })();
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
        <button type="button" className="btn btn-secondary btn-sm" onClick={run("transfer", () => requestTransferProblem(course.id, concept))} data-try-transfer>Try unfamiliar application</button>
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
      {diagnostic && <DiagnosticRunner course={course} {...diagnostic} onClose={() => setDiagnostic(null)} onExercise={(id, label) => setMade({ notebookId: id, label })} />}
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
