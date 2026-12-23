import { useState } from "react";
import type { FolderEntity } from "@/lib/types";
import type { PipelineResult } from "@/lib/pipeline";
import { approveWaitingWeek, proposedTopics, rereadWeek, saveAssessment, startWeekTopics, topicsOf } from "@/lib/week-topics";

// A week at a time (src/lib/week-topics.ts): its topics worked out again from what its files teach,
// and its files read and written again.

/** The weeks that have topics, what is in each, and what can be done again. */
export function CourseWeeks({ course, busy, waiting, onError }: { course: FolderEntity; busy: boolean; waiting: boolean; onError(message: string): void }) {
  const [starting, setStarting] = useState(false);
  const concepts = course.data.course?.concepts ?? [];
  const weeks = [...new Set(concepts.flatMap((c) => (c.week ? [c.week] : [])))].sort((a, b) => a - b);
  const run = async (fn: () => Promise<unknown>) => {
    setStarting(true);
    try { await fn(); } catch (e) { onError((e as Error).message); } finally { setStarting(false); }
  };
  if (!weeks.length) return null;
  const off = busy || starting || waiting;
  return (
    <div className="mt-3" data-testid="course-weeks">
      <h3 className="text-xs font-semibold text-slate-500">Weeks</h3>
      <ul className="divide-y divide-slate-100">
        {weeks.map((week) => {
          const topics = topicsOf(concepts, week);
          return (
            <li key={week} className="flex flex-wrap items-center gap-2 py-1.5">
              <details className="min-w-0 flex-1">
                <summary className="cursor-pointer text-slate-700">Week {week} · {topics.length} topic{topics.length === 1 ? "" : "s"}</summary>
                <ol className="mt-1 space-y-0.5 text-xs text-slate-600">{topics.map((c) => <li key={c.id}>{c.label}</li>)}</ol>
              </details>
              <button className="btn btn-ghost btn-sm" disabled={off} title="The Mac reads how every slide of this week begins and proposes its topics again. You review them first."
                onClick={() => void run(() => startWeekTopics(course, week))}>Work out topics again</button>
              <button className="btn btn-ghost btn-sm" disabled={off} title="Read this week's files again and write its Overview and Lesson again"
                onClick={() => void run(() => rereadWeek(course, week))}>Read files again</button>
            </li>
          );
        })}
      </ul>
      <Assessment key={course.data.course?.assessment ?? ""} course={course} />
    </div>
  );
}

/** How you're assessed, for the examples and practice on the Lesson pages. */
function Assessment({ course }: { course: FolderEntity }) {
  const saved = course.data.course?.assessment ?? "";
  const [text, setText] = useState(saved);
  const save = () => {
    const next = text.trim().slice(0, 600);
    if (next !== saved) void saveAssessment(course.id, next);
  };
  return (
    <label className="mt-2 block text-xs text-slate-500">
      How you&apos;re assessed
      <textarea className="field mt-1 min-h-14 w-full text-sm" maxLength={600} value={text} onChange={(e) => setText(e.target.value)} onBlur={save}
        placeholder="Midterm and final on paper, with MATLAB as a calculator" />
      <span className="mt-0.5 block">Worked examples and practice lean towards this the next time a page is written.</span>
    </label>
  );
}

/** A week's proposed topics, in teaching order, with what each takes over. Nothing changes until you approve. */
export function WeekProposal({ course, saved, busy, onDone, onError }: { course: FolderEntity; saved: { result: PipelineResult }; busy: boolean; onDone(): void; onError(message: string): void }) {
  const [note, setNote] = useState("");
  const [working, setWorking] = useState(false);
  const p = saved.result.proposal?.reorganised;
  if (!p) return null;
  const labels = new Map((course.data.course?.concepts ?? []).map((c) => [c.id, c.label]));
  const run = async (fn: () => Promise<unknown>) => {
    setWorking(true);
    try { await fn(); } catch (e) { onError((e as Error).message); } finally { setWorking(false); }
  };
  const off = busy || working;
  return (
    <div className="border-b border-slate-100 bg-sky-50/40 p-3 text-sm" data-testid="week-proposal">
      <p className="mb-2 text-slate-700">Week {p.week} as {p.topics.length} topics. Your cards, dialogues and notes move to the topic that takes theirs over.</p>
      <ol className="max-h-96 overflow-auto rounded-lg border border-slate-200 bg-white p-2">
        {p.topics.map((t) => (
          <li key={t.id} className="py-1">
            <p className="text-slate-900">{t.label}{t.covers && <span className="text-xs text-slate-500"> · {t.covers}</span>}</p>
            {!!t.from.length && <p className="text-xs text-slate-500">Takes over {t.from.map((id) => labels.get(id) ?? id).join(", ")}</p>}
          </li>
        ))}
      </ol>
      {!!p.missing?.length && <p className="mt-2 text-xs text-amber-700">In none of these topics: {p.missing.join("; ")}. Ask for them below if they teach something.</p>}
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button className="btn btn-primary btn-sm" disabled={off} onClick={() => void run(() => approveWaitingWeek(course, saved, true))}>Approve and rewrite Week {p.week}</button>
        <button className="btn btn-secondary btn-sm" disabled={off} onClick={() => void run(() => approveWaitingWeek(course, saved, false))}>Approve only</button>
        <button className="btn btn-ghost btn-sm" disabled={off} onClick={onDone}>Dismiss</button>
        <input className="field ml-auto min-w-0 flex-1 sm:max-w-xs" placeholder="Or say what to change…" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What to change" />
        <button className="btn btn-secondary btn-sm" disabled={off || !note.trim()} onClick={() => void run(() => startWeekTopics(course, p.week, { note: note.trim(), previous: proposedTopics(p) }))}>Ask again</button>
      </div>
    </div>
  );
}
