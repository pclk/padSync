import { createContext, useEffect, useMemo, useState } from "react";
import { onRoomFrame, roomSocketOpen } from "@/lib/sync-socket";
import { Link } from "react-router";
import { readJob } from "@/lib/ask-job";
import { canRevealFeedback, isActiveTimedExam, remainingExamMs } from "@/lib/exam-clock";
// The exam actions load on use: src/lib/exams.ts brings zod, which the notebook doesn't load at startup.
const exams = () => import("@/lib/exams");
import { renderMarkdown } from "@/lib/markdown";
import type { QuestionGrade } from "@/lib/method-mark-types";
import type { ExamMeta } from "@/lib/types";

// A course exam in its notebook (FT-020, FT-023, FT-024): start a timed paper, its clock (kept in
// the notebook, so a reload or the iPad shows the same time), the permitted materials, Submit — and
// afterwards the marks, method mark by method mark, and what to revisit.

/** False while answers and AI help stay away (a timed paper being sat, or not yet submitted). */
export const FeedbackContext = createContext(true);

const clock = (ms: number) => { const s = Math.ceil(ms / 1000); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
const gradingKey = (id: string) => `padsync.exam.grading.${id}`;

export function ExamBar({ notebookId, exam, topInset, leftInset, rightInset }: { notebookId: string; exam: ExamMeta; topInset: number; leftInset: number; rightInset: number }) {
  const [now, setNow] = useState(() => Date.now());
  const [materials, setMaterials] = useState(false);
  const [status, setStatus] = useState("");
  // Submitting: capturing each page of working, then handing it to the Mac (performance plan 2.6).
  const [submitting, setSubmitting] = useState<string | null>(null);
  const [grading, setGrading] = useState<string | null>(() => { try { return localStorage.getItem(gradingKey(notebookId)); } catch { return null; } });
  const active = isActiveTimedExam(exam);
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => { const n = Date.now(); setNow(n); void exams().then((m) => m.expireIfDue(notebookId, n)); }, 1000);
    return () => clearInterval(t);
  }, [active, notebookId]);
  // The Mac grading the working: its grades complete the submission. The room says when the job
  // changes ({t: "job"}), so the marks land as soon as the Mac finishes; polling is the backstop.
  useEffect(() => {
    if (!grading) return;
    let stop = false, looking = false;
    const look = async () => {
      if (stop || looking) return;
      looking = true;
      try {
        const r = await readJob(grading, "grades.json");
        if (stop || r.status === "running") return;
        stop = true;
        try { localStorage.removeItem(gradingKey(notebookId)); } catch {}
        setGrading(null);
        if (r.status === "failed") return setStatus(r.error);
        const { parseGrades } = await import("@/lib/method-marks");
        const graded = parseGrades(r.text, exam.questions.map((q) => ({ sectionId: q.sectionId, rubric: q.rubric ?? [] })));
        await (await exams()).submitExam(notebookId, [...(exam.grades ?? []).filter((g) => !graded.some((x) => x.sectionId === g.sectionId)), ...graded]);
      } catch {
        // A failed look (offline) tries again at the next hint or poll.
      } finally { looking = false; }
    };
    const off = onRoomFrame((f) => { if (f.t === "job" && f.jobId === grading) void look(); });
    let timer: ReturnType<typeof setTimeout>;
    const poll = () => { timer = setTimeout(() => { void look().finally(() => !stop && poll()); }, roomSocketOpen() ? 15_000 : 4000); };
    void look();
    poll();
    return () => { stop = true; off(); clearTimeout(timer); };
  }, [grading, notebookId, exam]);

  const submit = async () => {
    if (submitting) return;
    setStatus("");
    setSubmitting("Submitting…");
    try {
      const { submitExam } = await exams();
      await submitExam(notebookId, exam.grades ?? []);
      try {
        const { gradeExamWorking } = await import("@/lib/method-marks");
        const { jobId, blank } = await gradeExamWorking(notebookId, exam.questions.map((q) => ({ sectionId: q.sectionId, rubric: q.rubric ?? [] })), undefined, (done, total) =>
          setSubmitting(done < total ? `Capturing pages (${done + 1} / ${total})…` : "Sending to the Mac…"));
        await submitExam(notebookId, blank);
        if (jobId) { try { localStorage.setItem(gradingKey(notebookId), jobId); } catch {} setGrading(jobId); }
      } catch (e) { setStatus(`Submitted; marking couldn't start: ${(e as Error).message}`); }
    } finally { setSubmitting(null); }
  };

  const left = remainingExamMs(exam, now);
  return (
    <div style={{ top: topInset, left: leftInset, marginLeft: leftInset, width: `calc(100vw - ${leftInset + rightInset}px)` }} className="sticky z-30 mb-3">
    <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2 rounded-2xl border border-slate-200 bg-white/95 px-3 py-2 text-sm shadow-card backdrop-blur" data-exam-bar={exam.submittedAt ? "submitted" : active ? "active" : "ready"}>
      <span className="font-medium">{exam.mode === "timed-mock" ? "Timed paper" : "Practice exam"}</span>
      {exam.mode === "timed-mock" && !exam.startedAt && (
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void exams().then((m) => m.startTimedExam(notebookId))} data-start-exam>Start ({exam.durationMinutes} min)</button>
      )}
      {active && <span role="timer" aria-live="off" className={`tabular-nums ${left < 5 * 60_000 ? "text-rose-700" : "text-slate-700"}`} data-exam-remaining>{clock(left)} left</span>}
      {active && !!exam.permittedMaterials?.length && <button type="button" className="btn btn-ghost btn-sm" onClick={() => setMaterials(!materials)} aria-expanded={materials}>Permitted materials</button>}
      {!exam.submittedAt && (exam.mode === "practice" || exam.startedAt) && <button type="button" className="btn btn-secondary btn-sm ml-auto" onClick={() => void submit()} disabled={!!submitting} data-submit-exam>{submitting ?? "Submit paper"}</button>}
      {exam.submittedAt && <span role="status" className="ml-auto" data-exam-marking={submitting ? "capturing" : grading ? "marking" : "done"}>{submitting ?? (grading ? "Marking on the Mac…" : `${exam.summary?.totalAwarded ?? 0} / ${exam.summary?.totalMarks ?? 0}`)}</span>}
      {status && <p role="status" className="w-full text-xs text-slate-600">{status}</p>}
      {materials && active && (
        <div role="region" aria-label="Permitted materials" className="w-full space-y-2 border-t border-slate-100 pt-2" data-permitted-materials>
          {exam.permittedMaterials!.map((m, i) => (
            <div key={i}>
              <p className="text-xs font-medium text-slate-500">{m.label}</p>
              {m.contentMd ? <div className="prose-pad max-h-80 overflow-auto text-sm" dangerouslySetInnerHTML={{ __html: renderMarkdown(m.contentMd) }} /> : m.notebookId ? <Link className="text-brand-700 underline" to={`/notebook?id=${m.notebookId}`} target="_blank">Open (read only)</Link> : null}
            </div>
          ))}
        </div>
      )}
      {exam.submittedAt && exam.summary && (
        <div className="w-full space-y-2 border-t border-slate-100 pt-2" data-exam-review>
          {exam.summary.revisit.length ? (
            <div>
              <p className="text-xs font-medium text-slate-500">Topics to revisit</p>
              <ul className="space-y-0.5">{exam.summary.revisit.map((r) => (
                <li key={r.conceptId} data-revisit={r.conceptId}>
                  {r.notebookId ? <Link className="text-brand-700 underline" to={`/notebook?id=${r.notebookId}#section-${r.sectionId}`}>{r.conceptId} {r.label}</Link> : `${r.conceptId} ${r.label}`}
                  <span className="text-xs text-slate-500"> — {r.reason}{r.week ? `, week ${r.week}` : ""}</span>
                </li>))}
              </ul>
            </div>
          ) : <p className="text-xs text-slate-600">Nothing below 75%: well done.</p>}
          {(exam.grades ?? []).map((g) => <MethodMarkBreakdown key={g.sectionId} grade={g} />)}
        </div>
      )}
    </div>
    </div>
  );
}

/** One question's marks: each criterion awarded or lost and why, the first incorrect step, the steps as read. */
export function MethodMarkBreakdown({ grade: g }: { grade: QuestionGrade }) {
  const first = useMemo(() => g.steps.find((s) => s.stepNumber === g.firstErrorStep), [g]);
  return (
    <details className="rounded-lg border border-slate-200 p-2 text-sm" data-method-marks={g.sectionId}>
      <summary className="cursor-pointer"><span className="font-medium">{g.awarded} / {g.maxMarks}</span> {g.criteria.map((c) => <span key={c.id} className={`ml-1 rounded px-1 text-xs ${c.awarded === c.maxMarks ? "bg-emerald-50 text-emerald-800" : "bg-rose-50 text-rose-800"}`} data-criterion={c.code}>{c.code} {c.awarded === c.maxMarks ? "✓" : "✗"}</span>)}</summary>
      {g.legibilityWarning && <p role="alert" className="mt-1 text-xs text-amber-800">Couldn&apos;t read: {g.legibilityWarning}</p>}
      {first && <p className="mt-1 text-xs text-rose-800" data-first-error>First incorrect step: {first.stepNumber}. {first.transcribed} — {first.explanation}</p>}
      <ul className="mt-1 space-y-0.5 text-xs text-slate-700">{g.criteria.map((c) => <li key={c.id}>{c.code}: {c.awarded}/{c.maxMarks} — {c.reason}</li>)}</ul>
      {g.summary && <p className="mt-1 text-xs text-slate-600">{g.summary}</p>}
    </details>
  );
}

/** Whether feedback may show for this notebook's exam (none: always). */
export const feedbackAllowed = (exam: ExamMeta | undefined) => canRevealFeedback(exam);
