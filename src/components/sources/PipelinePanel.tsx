"use client";

import { TaskModelPicker } from "../TaskModelPicker";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useStoredState } from "@/lib/hooks";
import {
  applyResult,
  applySummary,
  approveConcepts,
  approveLink,
  conceptDepth,
  dismissLink,
  suggestedLinks,
  getPipelineJob,
  parseResult,
  requestPipeline,
  type PipelineJob,
  type PipelineResult,
  type PipelineStep,
} from "@/lib/pipeline";
import { useLiveQuery } from "dexie-react-hooks";
import { cardStates, liveCards } from "@/lib/cards";
import { priorities, type ConceptPriority } from "@/lib/priority";
import { courseNotebooks } from "@/lib/sources";
import { courseStudy, officeHours } from "@/lib/study";
import { downloadFile } from "@/lib/download";
import type { CourseConcept, CourseData, FolderEntity, SourceEntity } from "@/lib/types";
import { Icon } from "../Icons";

// The pipeline on the Sources page (docs/pipeline.md): the course's concept tree (proposed by the
// Mac from the syllabus, approved here) and Process, which turns new and changed files into the
// weekly Overview and Reference pages. One pipeline job per course at a time; its id is kept so a
// reload, or another device, still picks the result up.

const AWAY_MS = 15_000;

interface Running {
  id: string;
  step: PipelineStep;
}

export function PipelinePanel({ course, sources, onError, picked = [], onPicked }: { course: FolderEntity; sources: SourceEntity[]; onError(e: string): void; picked?: string[]; onPicked?(): void }) {
  const [running, setRunning] = useStoredState<Running | null>(`padsync.pipeline.job.${course.id}`, null);
  const [job, setJob] = useState<(PipelineJob & { away?: boolean }) | null>(null);
  const [proposal, setProposal] = useStoredState<{ jobId: string; result: PipelineResult } | null>(`padsync.pipeline.proposal.${course.id}`, null);
  const [last, setLast] = useStoredState<string | null>(`padsync.pipeline.last.${course.id}`, null);
  const [deferred, setDeferred] = useStoredState<number[]>(`padsync.pipeline.deferred.${course.id}`, []);
  const concepts = useMemo(() => course.data.course?.concepts ?? [], [course]);
  // Read when a result comes in, so a changing list doesn't restart the polling.
  const names = useRef(new Map<string, string>());
  useEffect(() => {
    names.current = new Map(sources.map((s) => [s.id, s.data.name]));
  }, [sources]);

  const finish = useCallback(async (r: Running, done: PipelineJob) => {
    const result = parseResult(done);
    if (!result) throw new Error("The Mac's result couldn't be read. Is its bridge up to date?");
    if (r.step === "concepts") {
      setProposal({ jobId: r.id, result });
      return;
    }
    const applied = await applyResult(course.id, r.id, result);
    setDeferred(result.deferredWeeks);
    setLast(`${applySummary(applied, result)} · ${new Date().toLocaleString()}`);
    const notes = [...result.failed.map((f) => `${names.current.get(f.id) ?? f.id}: ${f.error}`), ...result.warnings];
    if (notes.length) onError(notes.slice(0, 6).join("\n"));
  }, [course.id, setProposal, setDeferred, setLast, onError]);

  useEffect(() => {
    if (!running) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const j = await getPipelineJob(running.id);
        if (!live) return;
        setJob({ ...j, away: j.status === "queued" && Date.now() - Date.parse(j.createdAt) > AWAY_MS });
        if (j.status === "done" || j.status === "error" || j.status === "cancelled") {
          setRunning(null);
          setJob(null);
          if (j.status === "done") await finish(running, j).catch((e: Error) => onError(e.message));
          else if (j.status === "error") onError(j.error ?? "The pipeline failed.");
          return;
        }
      } catch (e) {
        if (!live) return;
        setJob((j) => (j ? { ...j, error: (e as Error).message } : j));
      }
      timer = setTimeout(poll, 2000);
    };
    void poll();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [running, setRunning, finish, onError]);

  const start = async (step: PipelineStep, extra: Parameters<typeof requestPipeline>[2] = {}) => {
    onError("");
    try {
      const id = await requestPipeline(course, step, extra);
      setRunning({ id, step });
      if (step === "concepts") setProposal(null);
    } catch (e) {
      onError((e as Error).message);
    }
  };

  const todo = sources.filter((s) => s.data.state === "new" || s.data.state === "changed" || s.data.state === "failed");
  const videos = todo.filter((s) => s.data.class === "video").length;
  const weeks = [...new Set(concepts.map((c) => c.week).filter((w): w is number => w !== undefined))].sort((a, b) => a - b);
  const busy = !!running;
  const away = !!job?.away;

  return (
    <section className="mb-6 rounded-2xl border border-slate-200 bg-white" aria-labelledby="pipeline">
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 p-3">
        <h2 id="pipeline" className="text-sm font-semibold uppercase tracking-wide text-slate-500">Study pages</h2>
        <span className="mr-auto min-w-0"><TaskModelPicker task="pipeline" /></span>
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start("concepts")}>
          {concepts.length ? "Look for new concepts" : "Propose concepts from the syllabus"}
        </button>
        {picked.length ? (
          <button className="btn btn-primary btn-sm" disabled={busy || !concepts.length} onClick={() => { void start("process", { only: picked }); onPicked?.(); }} title={concepts.length ? "Process only the ticked sources" : "Approve the concept tree first"}>
            <Icon name="refresh" className={busy && running?.step !== "concepts" ? "animate-spin motion-reduce:animate-none" : ""} /> Process {picked.length} ticked
          </button>
        ) : (
          <button className="btn btn-primary btn-sm" disabled={busy || !concepts.length || !todo.length} onClick={() => void start("process")} title={concepts.length ? "Tick sources below to process only those" : "Approve the concept tree first"}>
            <Icon name="refresh" className={busy && running?.step !== "concepts" ? "animate-spin motion-reduce:animate-none" : ""} /> Process {todo.length || ""} source{todo.length === 1 ? "" : "s"}
          </button>
        )}
      </div>

      {busy && (
        <div className="border-b border-slate-100 p-3 text-sm" role="status">
          <div className="flex items-center gap-2">
            <span className="text-slate-700">
              {away ? "Waiting for the Mac. Is it awake, with an up-to-date bridge running?" : job?.status === "running" ? (running!.step === "concepts" ? "The Mac is reading the syllabus…" : "The Mac is working…") : "Asking the Mac…"}
            </span>
            <button className="btn btn-ghost btn-sm ml-auto" onClick={() => { void fetch(`/api/jobs/${encodeURIComponent(running!.id)}/cancel`, { method: "POST" }); setRunning(null); setJob(null); }}>
              Cancel
            </button>
          </div>
          {job?.status === "running" && job.output && (
            <pre className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-2 text-xs text-slate-600" data-testid="pipeline-progress">{job.output.split("\n").slice(-8).join("\n")}</pre>
          )}
        </div>
      )}

      {proposal && <Proposal course={course} proposal={proposal.result} onDone={() => setProposal(null)} onAgain={(note) => void start("concepts", { note, previous: proposal.result.proposal?.concepts })} busy={busy} />}

      <div className="p-3 text-sm text-slate-600">
        {!concepts.length && !proposal ? (
          <p>
            Everything is filed under the course&apos;s concepts. Put the syllabus (and the schedule, if it&apos;s separate) in the course folder, Update sources, then <strong>Propose concepts</strong>.
          </p>
        ) : (
          <ConceptTree concepts={concepts} course={course} />
        )}
        {last && <p className="mt-2 text-slate-700" data-testid="pipeline-last">{last}</p>}
        {!!videos && <p className="mt-1 text-xs text-slate-500">{videos} of them {videos === 1 ? "is a recording" : "are recordings"}: the Mac transcribes {videos === 1 ? "it" : "them"} first (a few minutes each), then files what the lecturer says under the concepts.</p>}
        {!!concepts.length && (
          <div className="mt-2 flex flex-wrap gap-2">
            {!!deferred.length && (
              <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start("pages", { weeksToRender: deferred })}>
                Render weeks {deferred.join(", ")}
              </button>
            )}
            {!!weeks.length && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void start("pages", { weeksToRender: weeks })} title="Render every week's pages again from what the Mac has, e.g. after approving new concepts">
                Render all pages again
              </button>
            )}
            <button
              className="btn btn-ghost btn-sm"
              title="The questions and gaps your dialogues left open, per concept, as Markdown"
              onClick={async () => {
                const md = officeHours(await courseStudy(course.id), course);
                downloadFile(`${course.data.course?.code ?? "course"} office hours.md`, md, "text/markdown");
              }}
            >
              Office-hours list
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

const LEVEL: Record<ConceptPriority["level"], [string, string]> = {
  high: ["High", "bg-rose-50 text-rose-700"],
  medium: ["Medium", "bg-amber-50 text-amber-800"],
  low: ["Low", "bg-slate-100 text-slate-500"],
};

/** The course's concepts by priority (src/lib/priority.ts), recomputed as cards are reviewed. */
function usePriorities(course: FolderEntity, on: boolean) {
  const data = course.data.course;
  const cards = useLiveQuery(async () => {
    if (!on) return null;
    const nbs = new Set((await courseNotebooks(course.id)).map((n) => n.id));
    const all = (await liveCards()).filter((c) => nbs.has(c.notebookId));
    return { cards: all, states: await cardStates(), study: await courseStudy(course.id) };
  }, [course.id, on]);
  const [list, setList] = useState<ConceptPriority[] | null>(null);
  useEffect(() => {
    if (!on || !cards || !data) return;
    let live = true;
    void priorities(data as CourseData, cards.cards, cards.states, Date.now(), cards.study).then((l) => live && setList(l));
    return () => {
      live = false;
    };
  }, [on, cards, data]);
  return list;
}

function ConceptTree({ concepts, course }: { concepts: CourseConcept[]; course: FolderEntity }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useStoredState<"tree" | "priority">(`padsync.concepts.view.${course.id}`, "tree");
  const byId = useMemo(() => new Map(concepts.map((c) => [c.id, c])), [concepts]);
  const ranked = usePriorities(course, open && view === "priority");
  const hasStats = !!course.data.course?.stats;
  return (
    <div>
      <div className="flex flex-wrap items-center gap-2">
        <button className="text-left text-slate-700 underline-offset-2 hover:underline" aria-expanded={open} onClick={() => setOpen(!open)}>
          {concepts.length} concepts {open ? "▾" : "▸"}
        </button>
        {open && (
          <div role="group" aria-label="Show concepts" className="ml-auto flex gap-1">
            <button className="btn btn-ghost btn-sm" aria-pressed={view === "tree"} onClick={() => setView("tree")}>Tree</button>
            <button className="btn btn-ghost btn-sm" aria-pressed={view === "priority"} onClick={() => setView("priority")}>By priority</button>
          </div>
        )}
      </div>
      {open && view === "priority" && (
        <div className="mt-2" data-testid="concept-priority">
          <p className="mb-1 text-xs text-slate-500">
            Importance (what the course&apos;s files spend on it{hasStats ? "" : ": known once sources are processed"}) × how soon the next exam or quiz on it is × what you haven&apos;t mastered (your cards and dialogues).
          </p>
          <ul className="max-h-96 overflow-auto rounded-lg border border-slate-100 p-1 text-sm">
            {(ranked ?? []).map((p) => (
              <li key={p.id} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded px-1.5 py-1 hover:bg-slate-50">
                <span className={`w-16 shrink-0 rounded-full px-2 py-0.5 text-center text-[11px] font-medium ${LEVEL[p.level][1]}`}>{LEVEL[p.level][0]}</span>
                <span className="w-14 shrink-0 font-mono text-xs text-slate-400">{p.id}</span>
                <span className="min-w-0 flex-1 text-slate-800">{p.label}</span>
                <span className="text-xs text-slate-500">
                  {[
                    p.next && `${p.next.title} ${p.next.days === 0 ? "today" : `in ${p.next.days} day${p.next.days === 1 ? "" : "s"}`}`,
                    p.mastery === null ? "not studied yet" : `${Math.round(p.mastery * 100)}% mastered${p.cards ? ` (${p.cards} card${p.cards === 1 ? "" : "s"})` : ""}`,
                    p.open && `${p.open} open`,
                  ].filter(Boolean).join(" · ")}
                </span>
              </li>
            ))}
            {!ranked && <li className="p-2 text-slate-500">Working it out…</li>}
          </ul>
        </div>
      )}
      {open && view === "tree" && <LinkSuggestions course={course} />}
      {open && view === "tree" && (
        <ul className="mt-2 max-h-80 overflow-auto rounded-lg border border-slate-100 p-2 text-sm" data-testid="concept-tree">
          {concepts.map((c) => (
            <li key={c.id} style={{ paddingLeft: `${conceptDepth(c, byId) * 1.25}rem` }} className="flex gap-2 py-0.5">
              <span className="w-14 shrink-0 font-mono text-xs leading-5 text-slate-400">{c.id}</span>
              <span className="text-slate-800">{c.label}</span>
              {!!c.related?.length && <span className="text-xs text-slate-400" title="Related concepts">↔ {c.related.join(", ")}</span>}
              {c.week !== undefined && <span className="ml-auto shrink-0 text-xs text-slate-400">week {c.week}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Connections your dialogues keep making, to add to the tree as related concepts. */
function LinkSuggestions({ course }: { course: FolderEntity }) {
  const rows = useLiveQuery(() => courseStudy(course.id), [course.id]);
  const data = course.data.course;
  const list = useMemo(() => (rows && data ? suggestedLinks(data as CourseData, rows).slice(0, 8) : []), [rows, data]);
  if (!list.length) return null;
  const name = (id: string) => `${id} ${data?.concepts?.find((c) => c.id === id)?.label ?? ""}`;
  return (
    <div className="mt-2 rounded-lg border border-sky-100 bg-sky-50/50 p-2" data-testid="link-suggestions">
      <p className="mb-1 text-xs text-slate-600">Your dialogues keep connecting these. Linked concepts show as related on the pages and in the week&apos;s review.</p>
      <ul className="space-y-1 text-sm">
        {list.map((l) => (
          <li key={`${l.from}>${l.to}`} className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 flex-1 text-slate-800">{name(l.from)} ↔ {name(l.to)}</span>
            <span className="text-xs text-slate-400">{l.count} conversation{l.count === 1 ? "" : "s"}</span>
            <button className="btn btn-secondary btn-sm" onClick={() => void approveLink(course.id, l.from, l.to)}>Link</button>
            <button className="btn btn-ghost btn-sm" onClick={() => void dismissLink(course.id, l.from, l.to)}>Not related</button>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** The Mac's proposal: approved concepts stay as they are; new ones are ticked to add. */
function Proposal({ course, proposal, onDone, onAgain, busy }: { course: FolderEntity; proposal: PipelineResult; onDone(): void; onAgain(note: string): void; busy: boolean }) {
  const p = proposal.proposal;
  const [keep, setKeep] = useState(() => new Set(p?.added ?? []));
  const [note, setNote] = useState("");
  const byId = useMemo(() => new Map((p?.concepts ?? []).map((c) => [c.id, c])), [p]);
  if (!p) return null;
  const added = new Set(p.added);
  return (
    <div className="border-b border-slate-100 bg-sky-50/40 p-3 text-sm" data-testid="concept-proposal">
      <p className="mb-2 text-slate-700">
        {p.added.length ? `The Mac proposes ${p.added.length} new concept${p.added.length === 1 ? "" : "s"}.` : "No new concepts."} Untick any you don&apos;t want. Once approved, a concept&apos;s id never changes.
      </p>
      <ul className="max-h-96 overflow-auto rounded-lg border border-slate-200 bg-white p-2">
        {p.concepts.map((c) => (
          <li key={c.id} style={{ paddingLeft: `${conceptDepth(c, byId) * 1.25}rem` }} className="flex items-center gap-2 py-0.5">
            {added.has(c.id) ? (
              <input type="checkbox" aria-label={`Add ${c.id} ${c.label}`} checked={keep.has(c.id)} onChange={(e) => setKeep((k) => { const n = new Set(k); if (e.target.checked) n.add(c.id); else n.delete(c.id); return n; })} />
            ) : (
              <span className="w-[13px]" aria-hidden />
            )}
            <span className="w-14 shrink-0 font-mono text-xs text-slate-400">{c.id}</span>
            <span className={added.has(c.id) ? "text-slate-900" : "text-slate-500"}>{c.label}</span>
            {added.has(c.id) && <span className="rounded-full bg-sky-100 px-1.5 text-[11px] text-sky-800">new</span>}
            {c.week !== undefined && <span className="ml-auto shrink-0 text-xs text-slate-400">week {c.week}</span>}
          </li>
        ))}
      </ul>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <button className="btn btn-primary btn-sm" disabled={busy} onClick={async () => { await approveConcepts(course.id, p, keep); onDone(); }}>
          Approve {keep.size ? `${keep.size} new` : ""}
        </button>
        <button className="btn btn-ghost btn-sm" onClick={onDone}>Dismiss</button>
        <input className="field ml-auto min-w-0 flex-1 sm:max-w-xs" placeholder="Or say what to change…" value={note} onChange={(e) => setNote(e.target.value)} aria-label="What to change" />
        <button className="btn btn-secondary btn-sm" disabled={busy || !note.trim()} onClick={() => onAgain(note.trim())}>Ask again</button>
      </div>
    </div>
  );
}
