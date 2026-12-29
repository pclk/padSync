import { Assessment, TopicsAgain, WeekProposal } from "./WeekTopics";
import { CourseModelPicker } from "./CourseModelPicker";
import { CourseWorkflow } from "./CourseWorkflow";
import { RunChecklist } from "./RunChecklist";
import { weeklyPage } from "@/lib/weekly-pages";
import { activitiesOnly, defaultWorkflow, runOutputs, type RunOutputs } from "../../../bridge/course-workflow";
import { selectedTopics } from "@/lib/source-plan";
import { SourceInspection, type SourceReview } from "./SourceInspection";
import { RefreshPreview } from "./RefreshPreview";
import { ProcessingPresets } from "./ProcessingPresets";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useStoredState } from "@/lib/hooks";
import {
  approveConcepts,
  approveLink,
  conceptDepth,
  dismissLink,
  suggestedLinks,
  type PipelineResult,
  type PipelineStep,
} from "@/lib/pipeline";
import { useReviewQueue, cancelCourseJob, courseKeys, etaMs, startPipeline, useCourseJobs, useCourseValue, type RunFraction, type RunRecord } from "@/lib/course-jobs";
import { countsInWords } from "@/lib/pipeline-progress";
import { ProgressBar, timeLeft } from "../ProgressBar";
import { PipelineRun } from "./PipelineRun";
import { courseStruggles, exportSignal, struggleLine, type Struggle } from "@/lib/struggle";
import { improveTopic, undoImprove } from "@/lib/lesson-changes";
import { topicWeeks } from "@/lib/week-topics";
import { processButtonLabel } from "./layout";
import { useLiveQuery } from "dexie-react-hooks";
import { cardStates, liveCards } from "@/lib/cards";
import { priorities, type ConceptPriority } from "@/lib/priority";
import { courseNotebooks } from "@/lib/sources";
import { courseStudy, officeHours } from "@/lib/study";
import { downloadFile } from "@/lib/download";
import type { CourseConcept, CourseData, FolderEntity, SourceEntity } from "@/lib/types";
import { Icon } from "../Icons";

// The pipeline on the Sources page (docs/developer/10-courses-and-pipeline.md): the course's concept tree (proposed by the
// Mac from the syllabus, approved here) and Process, which turns new and changed files into the
// weekly Overview and Lesson pages. The jobs themselves are course jobs (src/lib/course-jobs.ts):
// they go on, and their results are applied, wherever you go meanwhile. One at a time per course.

export { processButtonLabel };

export function PipelinePanel({ course, sources, onError, review, outputs, change, pick, onPicked }: {
  course: FolderEntity;
  sources: SourceEntity[];
  onError(e: string): void;
  review: SourceReview;
  outputs: RunOutputs;
  change(value: RunOutputs): void;
  pick(ids: Set<string> | undefined): void;
  onPicked(): void;
}) {
  const [submitting, setSubmitting] = useState(false);
  const keys = courseKeys(course.id);
  const job = useCourseJobs(course.id).find((j) => j.kind !== "scan");
  const [proposal, setProposal] = useCourseValue<{ jobId: string; result: PipelineResult } | null>(keys.proposal, null);
  const [last] = useCourseValue<string | null>(keys.pipelineLast, null);
  const {first:refresh,count,remove} = useReviewQueue(course.id);
  const [previewing, setPreviewing] = useState(false);
  const [deferredWeeks] = useCourseValue<number[]>(keys.deferred, []);
  const concepts = useMemo(() => course.data.course?.concepts ?? [], [course]);

  const start = async (step: PipelineStep, extra: Parameters<typeof startPipeline>[2] = {}) => {
    onError("");
    try {
      await startPipeline(course, step, extra, { addWeekTopics: step === "process" });
      return true;
    } catch (e) {
      onError((e as Error).message);
      return false;
    }
  };

  const [workflow] = useCourseValue(keys.workflow, defaultWorkflow);
  const [pendingPlan] = useCourseValue(keys.readingPlan, null);
  const picked = review.ids ?? [];
  const todo = review.files;
  const deferred = deferredWeeks.filter(n=>!review.scope || review.scope.includes(n));
  const videos = todo.filter((s) => s.data.class === "video").length;
  const weeks = [...new Set(concepts.map((c) => c.week).filter((w): w is number => w !== undefined))].sort((a, b) => a - b);
  const render = weeks.filter(n=>!review.scope || review.scope.includes(n));
  const standalone = activitiesOnly(outputs);
  const [chosenWeek, chooseWeek] = useState<number>();
  const published = useLiveQuery(async () => (await courseNotebooks(course.id)).flatMap(n => {
    const page = weeklyPage(n.data.doc);
    return page?.kind === "reference" ? [page.week] : [];
  }), [course.id]);
  const lessonWeeks = [...new Set(published)].filter(n => !review.scope || review.scope.includes(n)).sort((a, b) => a - b);
  const week = lessonWeeks.length === 1 ? lessonWeeks[0] : lessonWeeks.find(n => n === chosenWeek);
  const savedLesson = !lessonWeeks.length ? <p className="text-xs text-slate-600">Select Notebooks to publish a Lesson first.</p>
    : lessonWeeks.length === 1 ? <p className="font-medium">Week {week} Lesson</p>
    : <select className="input w-full" aria-label="Saved Lesson" value={week ?? ""} onChange={e => chooseWeek(e.target.value === "" ? undefined : Number(e.target.value))}>
        <option value="">Choose a saved Lesson</option>
        {lessonWeeks.map(n => <option key={n} value={n}>Week {n} Lesson</option>)}
      </select>;
  const busy = !!job || submitting;
  const label = workflow.mode === "assisted" ? "Plan update" : review.reprocessing && !job ? `Reprocess ${todo.length} ticked` : processButtonLabel({ todoCount: todo.length, pickedCount: picked.length ? todo.length : 0, job });

  return (
    <section className="mb-6 rounded-2xl border border-slate-200 bg-white" aria-label="Study pages">
      {!job && !!concepts.length && !pendingPlan && !proposal && !refresh && (
        <RunChecklist savedLesson={savedLesson} sources={sources} review={review} outputs={outputs} change={change} pick={pick}>
          {!standalone && workflow.mode !== "assisted" && review.topicWeeksNeeded.length > 0 && (
            <p className="text-xs text-slate-600">This run will also create topics for {review.topicWeeksNeeded.length === 1 ? "Week" : "Weeks"} {review.topicWeeksNeeded.join(", ")}.</p>
          )}
          <button className="btn btn-primary w-full justify-between" disabled={busy || (standalone ? week == null : !todo.length || (!outputs.lesson && !outputs.overview))}
            onClick={async () => {
              setSubmitting(true);
              try {
                const choices = runOutputs(outputs);
                const ok = standalone && week != null
                  ? await start("pages", { outputs: choices, weeksToRender: [week] })
                  : await start("process", { outputs: choices, ...(picked.length ? { only: picked, reusePending: true } : {}) });
                if (ok) onPicked();
              } finally { setSubmitting(false); }
            }}>
            {submitting ? "Starting…" : standalone ? "Update Activities" : !todo.length ? "Select files to start" : label}
            <Icon name="chevronRight" />
          </button>
          <p className="text-xs text-slate-500">
            {standalone ? "Notebook text and annotations stay in place." : workflow.mode === "assisted" ? "Review the source plan before processing." : "These choices apply to this run only."}
          </p>
        </RunChecklist>
      )}
      <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 p-3">
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start("concepts")}>
          {concepts.length ? "Look for new concepts" : "Propose concepts from the syllabus"}
        </button>
        <CourseModelPicker panel running={busy} key={course.id} courseId={course.id} code={course.data.course?.code} />
      </div>
      {!busy && <CourseWorkflow course={course} onError={onError}/>}
      {!busy && <SourceInspection review={review}/>}
      {job && (
        <div className="border-b border-slate-100 p-3 text-sm" role="status">
          <div className="flex items-center gap-2">
            <span className="text-slate-700">
              {job.status === "away"
                ? "Waiting for your Mac. Check that it's awake and has the latest padSync."
                : job.activity?.blocked
                  ? job.activity.status
                : job.status === "waiting"
                  ? "Waiting its turn on the Mac (it runs one job per course, and a few courses at once)…"
                  : job.status === "running"
                    ? (job.kind === "concepts"
                      ? "The Mac is working out the topics…"
                      : job.kind === "plan" ? "Planning the source selection…"
                      : job.kind === "assign"
                        ? "Matching source samples to syllabus weeks…"
                      : job.chain
                        ? `The Mac is writing what the last run left (follow-up ${job.chain})…`
                        : job.kind === "process" && job.count !== undefined
                        ? `The Mac is processing ${job.count} source${job.count === 1 ? "" : "s"}…`
                        : "The Mac is working…")
                    : "Asking the Mac…"}
            </span>
            <button className="btn btn-ghost btn-sm ml-auto" onClick={() => void cancelCourseJob(job.id)}>
              Cancel
            </button>
          </div>
          {job.routing && <p className="mt-2 font-medium text-brand-700">{job.routing}</p>}
          {job.status === "running" && !job.activity?.blocked && job.fraction && (
            <div className="mt-2">
              <RunProgress f={job.fraction} chain={job.chain} />
            </div>
          )}
          <p className="mt-1 text-xs text-slate-500">You can leave this page or start another course&apos;s job: padSync applies the result when it&apos;s ready.</p>
          {job.status === "running" && (
            <div className="mt-3">
              <PipelineRun jobId={job.id} live />
            </div>
          )}
          {job.status === "running" && job.output && (
            <details className="mt-2">
              <summary className="cursor-pointer text-xs text-slate-500">The Mac&apos;s progress lines</summary>
              <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-slate-50 p-2 text-xs text-slate-600" data-testid="pipeline-progress">{countsInWords(job.output)}</pre>
            </details>
          )}
        </div>
      )}
      <RecentRuns courseId={course.id} running={job?.id} />
      <PagesToImprove course={course} busy={busy} onError={onError} />

      {refresh && (
        <div role="status" className="flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 p-2.5 text-sm text-amber-900" data-refresh-pending>
          <span className="min-w-0 flex-1">{count} {count===1?"revision":"revisions"} waiting for review · {refresh.result.pages[0]?.title ?? "Course material"}</span>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setPreviewing(true)}>Preview changes</button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => void remove().catch(e=>onError(e.message))} title="Don't apply these changes">Dismiss</button>
        </div>
      )}
      {refresh && previewing && <RefreshPreview courseId={course.id} pending={refresh} onClose={() => setPreviewing(false)} onApplied={() => { setPreviewing(false); void remove().catch(e=>onError(e.message)); }} />}
      {proposal?.result.proposal?.reorganised && <WeekProposal key={proposal.jobId} course={course} saved={proposal} busy={busy} onDone={() => setProposal(null)} onError={onError} />}
      {proposal && !proposal.result.proposal?.reorganised && <Proposal course={course} proposal={proposal.result} onDone={() => setProposal(null)} onAgain={(note) => void start("concepts", { note, previous: proposal.result.proposal?.concepts })} busy={busy} />}

      {busy && <p className="px-3 pt-3 text-sm font-medium">Settings for future runs</p>}
      <ProcessingPresets faithful={review.plan.teaching==="faithful"} courseId={course.id} sources={review.estimates} concepts={selectedTopics(concepts,review.scope)} />

      <div className="p-3 text-sm text-slate-600">
        {!concepts.length && !proposal ? (
          <p>
            Everything is filed under the course&apos;s concepts. Put the syllabus (and the schedule, if it&apos;s separate) in the course folder, Scan folder, then <strong>Propose concepts</strong>.
          </p>
        ) : (
          <ConceptTree concepts={concepts} course={course}>
            <TopicsAgain course={course} weeks={topicWeeks(course, sources)} disabled={busy || !!proposal || !!refresh || !!pendingPlan} onError={onError} />
          </ConceptTree>
        )}
        {!!weeks.length && <Assessment key={course.data.course?.assessment ?? ""} course={course} />}
        {last && <p className="mt-2 whitespace-pre-line text-slate-700" data-testid="pipeline-last">{last}</p>}
        {!!videos && <p className="mt-1 text-xs text-slate-500">{videos} of them {videos === 1 ? "is a recording" : "are recordings"}: the Mac transcribes {videos === 1 ? "it" : "them"} first (a few minutes each), then files what the lecturer says under the concepts.</p>}
        {!!concepts.length && (
          <div className="mt-2 flex flex-wrap gap-2">
            {!!deferred.length && (
              <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void start("pages", { weeksToRender: deferred, weekScope:review.scope })}>
                Render weeks {deferred.join(", ")}
              </button>
            )}
            {!!render.length && (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void start("pages", { weeksToRender: render, weekScope:review.scope })} title="Render selected weeks again from checked passages">
                {review.scope ? "Render again · " + review.label : "Render all pages again"}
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

/**
 * The concepts whose sections aren't working (course generation plan 4.1): what students' dialogues and
 * cards say after reading them. Revise changes the section for what was hard; Undo takes it
 * back. Export gives an evaluation the same numbers, concept ids and scores only (4.2).
 */
function PagesToImprove({ course, busy, onError }: { course: FolderEntity; busy: boolean; onError(e: string): void }) {
  const list = useLiveQuery(async () => {
    const nbs = new Set((await courseNotebooks(course.id)).map((n) => n.id));
    const cards = (await liveCards()).filter((c) => nbs.has(c.notebookId));
    return courseStruggles(course, await courseStudy(course.id), cards, await cardStates());
  }, [course]);
  if (!list?.length) return null;
  const run = async (change: typeof improveTopic | typeof undoImprove, s: Struggle) => {
    onError("");
    try {
      await change(course, s);
    } catch (e) {
      onError((e as Error).message);
    }
  };
  return (
    <details className="border-b border-slate-100 p-3" data-pages-to-improve>
      <summary className="cursor-pointer text-xs font-medium text-slate-600">Pages to improve ({list.length}): what students still found hard after reading</summary>
      <ul className="mt-2 space-y-1.5">
        {list.map((s) => (
          <li key={s.concept} className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 px-3 py-2 text-sm" data-struggle={s.concept}>
            <span className="min-w-0 flex-1">
              <span className="block text-slate-800"><span className="font-mono text-xs text-slate-500">{s.concept}</span> {s.label}{s.week !== undefined ? <span className="text-xs text-slate-500"> · week {s.week}</span> : null}</span>
              <span className="block text-xs text-slate-500">{struggleLine(s)}{s.rewritten ? ` · revised ${new Date(s.rewritten).toLocaleDateString()}` : ""}</span>
            </span>
            {s.rewritten ? (
              <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(undoImprove, s)} title="Go back to the section as it was before">Undo revision</button>
            ) : (
              <button className="btn btn-secondary btn-sm" disabled={busy || s.week === undefined || !s.hard.length} onClick={() => void run(improveTopic, s)} title={s.hard.length ? `Revise it from the sources, for: ${s.hard.join("; ")}` : "Nothing recorded to write it for"}>Revise</button>
            )}
          </li>
        ))}
      </ul>
      <button className="btn btn-ghost btn-sm mt-2" onClick={() => downloadFile(`${course.data.course?.code ?? "course"} struggle signal.json`, JSON.stringify(exportSignal(course.data.course?.code ?? "", list), null, 1), "application/json")} title="Concept ids and scores only, for scripts/pipeline-eval.ts compare --weights">
        Export for evaluation
      </button>
    </details>
  );
}

const RUN_KINDS: Record<PipelineStep, string> = { concepts: "Concept tree", assign: "Week assignments", plan: "Source plan", process: "Processing", pages: "Rendering pages" };

/** The course's last few runs: each opens to every AI step it took (src/lib/run-steps.ts). */
function RecentRuns({ courseId, running }: { courseId: string; running?: string }) {
  const [runs] = useCourseValue<RunRecord[]>(courseKeys(courseId).runs, []);
  const [open, setOpen] = useState<string | null>(null);
  const past = runs.filter((r) => r.jobId !== running);
  if (!past.length) return null;
  return (
    <details className="border-b border-slate-100 p-3" data-recent-runs>
      <summary className="cursor-pointer text-xs font-medium text-slate-600">Recent runs and token usage ({past.length})</summary>
      <p className="mt-1 text-xs text-slate-500">Reported tokens per job for the main model. Output may include thinking.</p>
      <ul className="mt-2 space-y-1.5">
        {past.map((r) => (
          <li key={r.jobId} className="rounded-xl border border-slate-200">
            <button className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm" aria-expanded={open === r.jobId} onClick={() => setOpen(open === r.jobId ? null : r.jobId)}>
              <span className="font-medium text-slate-800">{RUN_KINDS[r.kind]}</span>
              <span className="text-xs text-slate-500">{new Date(r.at).toLocaleString()}</span>
              <span className="min-w-0 flex-1 truncate text-right text-xs text-slate-500">{r.summary ?? ""}</span>
            </button>
            {r.tokenUsage && <div className="px-3 pb-2 text-xs tabular-nums text-slate-600">
              <p>{[r.model?.options.model, r.model?.options.effort, ...(r.tokenUsage.fallbackModels ?? [])].filter(Boolean).join(" · ")}</p>
              {r.tokenUsage.reported ? <>
                {r.tokenUsage.input.toLocaleString()} input{r.tokenUsage.cached !== undefined && ` (${r.tokenUsage.cached.toLocaleString()} cached)`} · {r.tokenUsage.output.toLocaleString()} output · {r.tokenUsage.reasoning === undefined ? "Thinking unreported" : `${r.tokenUsage.reasoning.toLocaleString()} thinking`}
                {r.tokenUsage.cacheAmbiguous && " · Provider cache counts inconsistent"}
                {r.tokenUsage.calls !== r.tokenUsage.reported && ` · Partial (${r.tokenUsage.reported} of ${r.tokenUsage.calls} calls)`}
              </> : r.tokenUsage.calls ? "Token usage unreported" : "No model calls"}
            </div>}
            {open === r.jobId && (
              <div className="border-t border-slate-100 p-3">
                <PipelineRun jobId={r.jobId} live={false} />
              </div>
            )}
          </li>
        ))}
      </ul>
    </details>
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

function ConceptTree({ concepts, course, children }: { concepts: CourseConcept[]; course: FolderEntity; children?: ReactNode }) {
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
                <span className={`w-16 shrink-0 rounded-full px-2 py-0.5 text-center text-xs font-medium ${LEVEL[p.level][1]}`}>{LEVEL[p.level][0]}</span>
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
      {open && view === "tree" && children}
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
            {added.has(c.id) && <span className="rounded-full bg-sky-100 px-1.5 text-xs text-sky-800">new</span>}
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

/** How far the run's current stage is, with the time left at its pace so far (performance plan 2.2). */
function RunProgress({ f, chain }: { f: RunFraction; chain?: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 5000);
    return () => clearInterval(t);
  }, []);
  const what = f.stage === "weeks" ? `Week ${Math.min(f.total, f.done + 1)} of ${f.total}` : `Source ${Math.min(f.total, f.done + 1)} of ${f.total}`;
  const left = timeLeft(etaMs(f, now));
  return <ProgressBar value={f.done / f.total} label="Course run progress" detail={[what, chain ? `follow-up ${chain}` : "", left].filter(Boolean).join(" · ")} />;
}
