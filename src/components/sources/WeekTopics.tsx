import { useState } from "react";
import type { FolderEntity } from "@/lib/types";
import type { PipelineResult } from "@/lib/pipeline";
import { approveWaitingWeek, proposedTopics, saveAssessment, startWeekTopics } from "@/lib/week-topics";

// One week's topics worked out again from what its files teach (src/lib/week-topics.ts).

/** Proposes changes to existing topics for review. Process can only add a new week's first topics. */
export function TopicsAgain({ course, weeks, disabled, onError }: { course: FolderEntity; weeks: number[]; disabled: boolean; onError(message: string): void }) {
  const [starting, setStarting] = useState(false);
  const start = async (week: number) => {
    setStarting(true);
    try { await startWeekTopics(course, week); } catch (e) { onError((e as Error).message); } finally { setStarting(false); }
  };
  if (!weeks.length) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-1 text-xs text-slate-500" role="group" aria-label="Work out topics again" data-testid="topics-again">
      <span title="The Mac reads how every slide of the week begins and proposes its topics again. You review them first.">Work out topics again</span>
      {weeks.map((week) => (
        <button key={week} className="btn btn-ghost btn-sm" disabled={disabled || starting} onClick={() => void start(week)}>Week {week}</button>
      ))}
    </div>
  );
}

/** How you're assessed, for the examples and practice on the Lesson pages. */
export function Assessment({ course }: { course: FolderEntity }) {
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
        placeholder="For example, midterm and final on paper, with MATLAB as a calculator" />
      <span className="mt-0.5 block">The writer gets these details the next time it writes a page.</span>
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
