import { defaultWorkflow, type Workflow, type Use, type SourceProposal, type Coverage } from "../../bridge/course-workflow";
import { nanoid } from "nanoid";
import { useLiveQuery } from "dexie-react-hooks";
import { courseWarnings } from "./course-warnings";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { assignmentAdmin, defaultPlan, handwritingSettings, isTextbook, learningSettings, inLectureGroup, selectedTopics, skippedBooks, sourceSelection, syllabusKey } from "./source-plan";
import { activitiesOnly, runOutputs, type RunOutputs } from "../../bridge/course-workflow";
import { DEFAULT_PROCESSING, processingFor, type Processing } from "./course-processing";
import { describeEstimate, estimateRun, lessonUsage, topicInputs, type LessonUsage } from "./pipeline-estimate";
import { effectiveModels, modelChoiceFor, refreshPipelineModels, savePipelineModels, singleModel, taskSettings, validateModels,
  type CourseModelOption, type CourseSelection, type ModelEdit } from "./course-models";
import { sourceStatus } from "./supplementary";
import { taskModel } from "./task-models";
import { db, deviceKind, getMeta } from "./db";
import { progressLines, runFraction, type PipelineProgress } from "./pipeline-progress";
export { runFraction } from "./pipeline-progress";
import { readWorkspace, type Controls } from "./pipeline-workspace";
import { CONCEPT_ID_RE, sortConcepts, activityLessons, planPage, writePagePlan, applyResult, applySummary, parseResult, patchCourse, pipelineJobBody, requestPipeline, weeksWithInk, type ApplySummary, type ReadingReceipt, type PipelineResult, type PipelineStep } from "./pipeline";
import { courseNotebooks, courseSources, downloadSummary, parseScanJob, requestScan, scanJobBody, saveScan, summary } from "./sources";
import { cardStates, liveCards } from "./cards";
import { courseStudy } from "./study";
import { priorities } from "./priority";
import { studyOpen } from "./for-you";
import { weekUrgency } from "./urgency";
import type { FolderEntity } from "./types";
import { planCourseRefresh } from "./course-refresh";
import { PictureTransferError } from "./run-pictures";
import { putEntities } from "./store";
import { saveCourseWake, canUseMacNative } from "./mac-native";
import { inMacApp, keepAwake } from "./mac-app";
import { requireNewestBuild } from "./newer-build";
import { onRoomFrame, roomSocketOpen } from "./sync-socket";
import { clearNotices, currentNotices, dismissNotice, showNotice, useCourseNotices, type CourseNotice, type NoticeLink } from "./course-notices";
export { clearNotices, currentNotices, dismissNotice, showNotice, useCourseNotices, type CourseNotice, type NoticeLink };

// Course jobs (docs/developer/10-courses-and-pipeline.md): Update sources and the pipeline's steps (proposing a course's
// concepts, processing its sources, rendering its pages) run on the Mac for minutes to an hour.
// They're tracked here, for the whole app, not by the panel that started them: start one, go and
// do something else, start another course's, and each result is applied when it comes in,
// wherever you are, with a notice to say so. The Mac runs different courses' jobs side by side
// and one course's in turn (bridge/padsync-bridge.ts).
//
// The list of jobs and each course's results (a proposal to review, the last run's summary, its
// problems) are kept in localStorage, so a reload, another tab or the next visit picks them up.
// A result is applied once: under a Web Lock, by whichever tab gets there first.

export type CourseJobKind = "scan" | PipelineStep;

export interface ReadingPlan {
  outputs?: RunOutputs;
  jobId: string;
  proposal: SourceProposal;
  context: string;
  estimate?: string;
  settings: string;
  picked?: string[];
  reusePending?: boolean;
  direct?: Record<string,string>;
  /** Only this week, whatever the file list's own week setting says. */
  week?: number;
  scope: string;
}
export interface ReadingReport { proposal: SourceProposal; coverage?: Coverage; scope: string; deferredContext?: string }

export interface CourseJob {
  outputs?: RunOutputs;
  id: string;
  courseId: string;
  /** The course's code, for notices. */
  code: string;
  kind: CourseJobKind;
  at: number;
  /** Number of sources queued when kind === "process", so the UI shows what was actually queued. */
  count?: number;
  /** A job queued by the one before it for what that one left (plan 3.1): how many links so far. */
  chain?: number;
  scheduled?: boolean;
  /** Keep collecting a phone request if the Mac app quits before it finishes. */
  fromPhone?: boolean;
  automated?: boolean;
  parentJobId?: string;
  syllabus?: string;
  /** A name, move or timetable change can invalidate a match even with identical file contents. */
  assignment?: { paths: Record<string, string>; admin: string };
  newTopicWeeks?: number[];
  workflow?: Workflow;
  review?: Omit<ReadingPlan, "jobId" | "proposal">;
  /** Freeze the resolved model and reading choices across reloads and follow-up jobs. */
  weekScope?: number[];
  receipts?: ReadingReceipt[];
  processing?: Processing;
  /** Revising a week's lesson, or writing it again from nothing (src/lib/lesson-changes.ts). */
  change?: PipelineResult["change"];
}

/** At most this many jobs follow each other on their own before waiting for you. */
export const MAX_CHAIN = 20;

/** What a finished run left for the next job: weeks to write after plain pages, deferred, or stale. */
export function chainedWeeks(r: Pick<PipelineResult, "deferredWeeks" | "staleWeeks" | "writeNext">): number[] {
  return [...new Set([...(r.writeNext ?? []), ...r.deferredWeeks, ...(r.staleWeeks ?? [])])];
}

/** Where a job is, as last polled (not kept). `waiting`: queued behind this course's other job, or the Mac's other courses. */
export interface CourseJobProgress {
  status: "queued" | "running" | "waiting" | "away";
  /** The Mac's latest progress lines. */
  output?: string;
  routing?: string;
  activity?: PipelineProgress;
  error?: string;
  /** How far the current stage is (sources read, weeks written), from the Mac's "(i/n)" lines. */
  fraction?: RunFraction;
}

/** A stage's progress: `done` of `total` finished, the stage's name, and when this device saw it start. */
export interface RunFraction {
  done: number;
  total: number;
  stage: "sources" | "weeks";
  since: number;
}

/** Time left in the stage, from its pace so far; null until one item is done. */
export function etaMs(f: RunFraction, now = Date.now()): number | null {
  if (f.done < 1 || f.done >= f.total) return null;
  return ((now - f.since) / f.done) * (f.total - f.done);
}

const JOBS_KEY = "padsync.courseJobs";
/** A queued job nobody has taken after this long, with nothing else running: the Mac is asleep, or its bridge is too old. */
const AWAY_MS = 15_000;
const POLL_MS = 2_000;
/** With the sync socket open the room says when a job changes ({t: "job"}), so polling is only a backstop. */
const HINTED_POLL_MS = 10_000;
/** Hints that arrive together (a run streaming its output) make one look. */
const HINT_MS = 150;
/** A job is forgotten after this long without an answer (the server's own records end sooner). */
const GIVE_UP_MS = 24 * 3_600_000;

export const LABELS: Record<CourseJobKind, { running: string; done: string; failed: string }> = {
  // Plain names (P-06, L-376, L-397); a failure names the action (L-039).
  scan: { running: "Scanning folder", done: "Folder scanned", failed: "Could not scan the folder" },
  plan: { running: "Planning source reading", done: "Source plan ready", failed: "Could not plan source reading" },
  assign: { running: "Assigning source weeks", done: "Source weeks assigned", failed: "Could not assign source weeks" },
  concepts: { running: "Proposing concepts", done: "Concepts proposed", failed: "Could not propose concepts" },
  process: { running: "Processing files", done: "Files processed", failed: "Could not process the files" },
  pages: { running: "Updating page layout", done: "Page layout updated", failed: "Could not update the page layout" },
};

const CHANGES: Record<NonNullable<CourseJob["change"]>, (typeof LABELS)[CourseJobKind]> = {
  revise: { running: "Revising the lesson", done: "Lesson revised", failed: "Could not revise the lesson" },
  rewrite: { running: "Rewriting the lesson", done: "Lesson rewritten", failed: "Could not rewrite the lesson" },
};
export const jobLabels = (job: Pick<CourseJob, "kind" | "change" | "outputs">) => activitiesOnly(job.outputs)
  ? { running: "Updating Activities", done: "Activities updated", failed: "Could not update Activities" }
  : (job.change ? CHANGES[job.change] : LABELS[job.kind]);

// ── Stored values: per-course results the panels show ────────────────────────────────────────

/** Keys a course's results live under; the same keys the panels used before this module. */
export const courseKeys = (courseId: string) => ({
  schedule: `padsync.pipeline.daily.${courseId}`,
  policy: `padsync.pipeline.policy.${courseId}`,
  manual: `padsync.pipeline.manual.${courseId}`,
  models: `padsync.pipeline.models.${courseId}`,
  workflow: `padsync.pipeline.workflow.${courseId}`,
  readingPlan: `padsync.pipeline.readingPlan.${courseId}`,
  readingReport: `padsync.pipeline.readingReport.${courseId}`,
  sourcePlan: `padsync.pipeline.sourcePlan.${courseId}`,
  processing: `padsync.pipeline.processing.${courseId}`,
  proposal: `padsync.pipeline.proposal.${courseId}`,
  /** A finished job that would change pages, ink or cards already there: applied once reviewed (FT-022). */
  refresh: `padsync.pipeline.refresh.${courseId}`,
  pipelineLast: `padsync.pipeline.last.${courseId}`,
  deferred: `padsync.pipeline.deferred.${courseId}`,
  scanLast: `padsync.sources.last.${courseId}`,
  /** Problems from the last finished job: shown on the Sources page until dismissed. */
  notes: `padsync.course.notes.${courseId}`,
  /** The course's latest pipeline runs, newest first, so their AI steps can be looked at again (src/lib/run-steps.ts). */
  runs: `padsync.pipeline.runs.${courseId}`,
  /** Tokens each week's lesson took to write (src/lib/pipeline-estimate.ts), for the cost of writing it again. */
  lessonUsage: `padsync.pipeline.lessonUsage.${courseId}`,
});

export type PendingReview = { jobId: string; result: PipelineResult };

async function reviewRows(key: string): Promise<PendingReview[]> {
  return ((await db.meta.get(key))?.value as PendingReview[] | undefined) ?? [];
}

// Import the former single review before exposing the queue. A crash between the
// two stores is safe because the retry deduplicates by job id.
async function migrateReview(courseId: string) {
  const key = courseKeys(courseId).refresh;
  const old = read<PendingReview | null>(key, null);
  if (!old?.jobId) return;
  await db.transaction("rw", db.meta, async () => {
    const rows = await reviewRows(key);
    // Another tab might have imported and removed it while we waited for the lock.
    if (!localStorage.getItem(key)) return;
    if (!rows.some(row => row.jobId === old.jobId)) await db.meta.put({ key, value: [old, ...rows] });
  });
  writeValue(key, null);
}

export async function pendingReviews(courseId: string) {
  await migrateReview(courseId);
  return reviewRows(courseKeys(courseId).refresh);
}

export async function queueReview(courseId: string, entry: PendingReview) {
  const key = courseKeys(courseId).refresh;
  await db.transaction("rw", db.meta, async () => {
    const rows = await reviewRows(key);
    if (!rows.some(row => row.jobId === entry.jobId)) await db.meta.put({ key, value: [...rows, entry] });
  });
}

export async function removeReview(courseId: string, jobId: string) {
  const key = courseKeys(courseId).refresh;
  await db.transaction("rw", db.meta, async () => {
    const rest = (await reviewRows(key)).filter(row => row.jobId !== jobId);
    if (rest.length) await db.meta.put({ key, value: rest });
    else await db.meta.delete(key);
  });
}

/** A revised or rewritten lesson you don't want. The Mac saved it before you saw it, so it is told to go on from the one before. */
export async function dropChange(courseId: string, jobId: string) {
  await patchCourse(courseId, (c) => ({
    ...c, discarded: [...(c.discarded ?? []).filter((id) => id !== jobId), jobId].slice(-30),
    // The topic it was for goes back on the list of pages to improve.
    ...(c.writingNotes ? { writingNotes: Object.fromEntries(Object.entries(c.writingNotes).filter(([, n]) => n.job !== jobId)) } : {}),
  }));
}

export function useReviewQueue(courseId: string) {
  // Dexie live queries are read-only, so run the one-time import outside them.
  useEffect(() => { void migrateReview(courseId); }, [courseId]);
  const queue = useLiveQuery(async () => ({ courseId, rows: await reviewRows(courseKeys(courseId).refresh) }), [courseId]);
  const rows = queue?.courseId === courseId ? queue.rows : [];
  const first = rows[0];
  return { first, count: rows.length, remove: async () => { if (first) await removeReview(courseId, first.jobId); } };
}

/** A pipeline run whose steps the Sources page can show again. */
export interface RunRecord {
  jobId: string;
  kind: PipelineStep;
  at: number;
  /** The run's one-line summary once it finished. */
  summary?: string;
  model?: Processing["model"];
  tokenUsage?: PipelineResult["tokenUsage"];
  change?: CourseJob["change"];
  revision?: { week: number; topic: string };
  /** Only first proposals. Asking again includes extra feedback and the previous proposal. */
  topicKey?: string;
}

export const MAX_RUNS = 6;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((fn) => fn());
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

const cache = new Map<string, unknown>();
export function read<T>(key: string, initial: T): T {
  if (cache.has(key)) return cache.get(key) as T;
  let v: T = initial;
  try {
    const raw = localStorage.getItem(key);
    if (raw !== null) v = JSON.parse(raw) as T;
  } catch {}
  cache.set(key, v);
  return v;
}
export function writeValue<T>(key: string, value: T) {
  cache.set(key, value);
  try {
    if (value === null || value === undefined) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {}
  if (key.startsWith("padsync.pipeline.daily.") || key === JOBS_KEY) void syncWake();
  notify();
}

/** A stored course value that updates wherever it's shown when a job (in any tab) writes it. */
export function useCourseValue<T>(key: string, initial: T): [T, (v: T) => void] {
  const value = useSyncExternalStore(subscribe, () => read(key, initial), () => initial);
  return [value, (v: T) => writeValue(key, v)];
}

// ── The jobs ─────────────────────────────────────────────────────────────────────────────────

const progress = new Map<string, CourseJobProgress>();
let jobsSnapshot: CourseJob[] | null = null;
const jobs = (): CourseJob[] => (jobsSnapshot ??= read<CourseJob[]>(JOBS_KEY, []));
/** A course's jobs in flight (queued or running), from this device. */
export const activeCourseJobs = (courseId: string) => jobs().filter((j) => j.courseId === courseId);
/** The list as stored now, which another tab may have changed since this one last read it. */
const freshJobs = () => {
  cache.delete(JOBS_KEY);
  jobsSnapshot = null;
  return jobs();
};
const setJobs = (list: CourseJob[]) => {
  jobsSnapshot = list;
  writeValue(JOBS_KEY, list);
};

/** The course jobs in flight (all, or one course's), with where each is. */
export function useCourseJobs(courseId?: string): (CourseJob & CourseJobProgress)[] {
  const all = useSyncExternalStore(subscribe, withProgress, () => NONE);
  return useMemo(() => (courseId ? all.filter((j) => j.courseId === courseId) : all), [all, courseId]);
}
const NONE: (CourseJob & CourseJobProgress)[] = [];
let shown: { list: CourseJob[]; version: number; out: (CourseJob & CourseJobProgress)[] } | null = null;
let version = 0;
/** The jobs with their progress: the same array until either changes, as useSyncExternalStore needs. */
const withProgress = () => {
  const list = jobs();
  if (shown?.list !== list || shown.version !== version) shown = { list, version, out: list.map((j) => ({ ...j, ...(progress.get(j.id) ?? { status: "queued" as const }) })) };
  return shown.out;
};
const setProgress = (id: string, p: CourseJobProgress) => {
  const was = progress.get(id);
  if (was && was.status === p.status && was.routing === p.routing && JSON.stringify(was.activity) === JSON.stringify(p.activity) && was.output === p.output && was.error === p.error && was.fraction?.done === p.fraction?.done) return;
  progress.set(id, p);
  version++;
  notify();
};

async function course(courseId: string) {
  return (await db.entities.get(courseId)) as FolderEntity | undefined;
}

/** Update sources for a course, on the Mac. */
export async function startScan(courseId: string, code: string, scheduled = false) {
  const id = await requestScan(courseId, code);
  add({ id, courseId, code, kind: "scan", at: Date.now(), scheduled });
  return id;
}

/** The course's concepts by priority (src/lib/priority.ts), highest first, for the Mac to order the Overview by. */
async function coursePriority(folder: FolderEntity) {
  if (!folder.data.course?.concepts?.length) return undefined;
  const nbs = new Set((await courseNotebooks(folder.id)).map((n) => n.id));
  const cards = (await liveCards()).filter((c) => nbs.has(c.notebookId));
  const list = await priorities(folder.data.course, cards, await cardStates(), Date.now(), await courseStudy(folder.id));
  return list.map((p) => ({ id: p.id, level: p.level }));
}

export function courseProcessing(courseId: string) {
  return processingFor(read(courseKeys(courseId).processing, DEFAULT_PROCESSING));
}

export function courseModels(courseId: string) {
  const keys = courseKeys(courseId);
  return effectiveModels(read<CourseSelection>(keys.models, null), read(keys.workflow, defaultWorkflow), courseProcessing(courseId));
}

// Keep the formerly active choices when changing an old course's preset or planning mode.
export function preserveCourseModels(courseId: string) {
  const key = courseKeys(courseId).models;
  if (read<CourseSelection>(key, null) !== null) return;
  const { config, inherited } = courseModels(courseId);
  writeValue(key, inherited ? "pipeline" : config);
}

export async function editCourseModels(courseId: string, edit: ModelEdit, models: CourseModelOption[]) {
  const { selection, saveDefault } = edit;
  if (selection !== "pipeline") {
    validateModels(selection, models);
    if (saveDefault) await savePipelineModels(selection);
  }
  writeValue(courseKeys(courseId).models, saveDefault ? "pipeline" : selection);
}

async function processingSnapshot(courseId: string): Promise<Processing> {
  if (courseModels(courseId).inherited) await refreshPipelineModels();
  const { config } = courseModels(courseId);
  return { ...courseProcessing(courseId), models: config, model: singleModel(config),
    fallbacks: config.fallbacks.flatMap(f => modelChoiceFor(f) ?? []) };
}

function roleOptions(workflow: Workflow, processing: Processing) {
  if (processing.models) return { roles: taskSettings(processing.models), escalate: processing.models.escalate };
  // A running job from before the course picker already has its own route.
  return workflow.useRoles || workflow.mode !== "manual" ? { roles: workflow.roles, escalate: workflow.escalate } : {};
}

export async function approveReadingPlan(folder: FolderEntity, jobId: string, changes: Record<string, Use>) {
  const key = courseKeys(folder.id).readingPlan;
  const pending = read<ReadingPlan | null>(key, null);
  if (!pending || pending.jobId !== jobId) throw new Error("The plan changed. Review it again.");
  const proposal = { ...pending.proposal, files: pending.proposal.files.map(d =>
    Object.hasOwn(changes, d.id) ? { ...d, use: changes[d.id], reason: "Your selection" } : d) };
  if (!proposal.files.some(d => d.use === "read")) throw new Error("Choose at least one primary file.");
  const id = await startPipeline(folder, "process", { only: pending.picked, reusePending: pending.reusePending },
    { approved: { ...pending, proposal }, direct: pending.direct, week: pending.week });
  writeValue(key, null);
  return id;
}

// Manual runs may retry an uncertain match. Automatic scans only pay for
// previously unseen files, changed content, new page ranges or a new syllabus.
async function queueAssignments(folder: FolderEntity, picked?: string[], afterScan?: CourseJob) {
  const course = folder.data.course!;
  const keys = courseKeys(folder.id);
  const sources = await courseSources(folder.id);
  const plan = read(keys.sourcePlan, defaultPlan);
  if (afterScan && !plan.autoAssign) return;
  const processing = await processingSnapshot(folder.id);
  const { candidates } = sourceSelection(sources, plan, course, picked, processing.excludeBookPdfs);
  const pending = candidates.filter(row => !afterScan || !row.attempted);
  if (!pending.length) return;
  const ids = new Set(pending.map(row => row.id));
  const admin = assignmentAdmin(sources, plan);
  const pageRanges = Object.fromEntries(pending.flatMap(row => row.pages ? [[row.id, row.pages]] : []));
  const { maxCalls, maxTokens, mechanicalModel } = read(keys.policy, defaultPolicy);
  const workflow = read(keys.workflow, defaultWorkflow);
  const id = await requestPipeline(folder, "assign", {
    ...learningSettings(plan), ...roleOptions(workflow, processing), segment: workflow.mode !== "manual" || undefined,
    only: [...ids], pageRanges, holdScans: processing.holdScans, fallbacks: processing.fallbacks,
    policy: { ...defaultPolicy, maxCalls, maxTokens, mechanicalModel },
  }, {}, processing.model, [...sources.filter(s => ids.has(s.id)), ...admin.files]);
  add({ id, courseId: folder.id, code: course.code, kind: "assign", at: Date.now(), count: pending.length,
    assignment: { paths: Object.fromEntries(pending.map(row => [row.id, row.path])), admin: admin.key },
    processing, syllabus: syllabusKey(course), scheduled: afterScan?.scheduled, automated: afterScan?.automated, parentJobId: afterScan?.id, fromPhone: afterScan?.fromPhone });
  return id;
}

function readingSettings(folder: FolderEntity, scope: number[] | undefined, processing: Processing) {
  const policy = { ...defaultPolicy, ...read(courseKeys(folder.id).policy, defaultPolicy) };
  const plan = read(courseKeys(folder.id).sourcePlan, defaultPlan);
  const { lectureGroup: group, quality, inkRetries, inkBudget } = plan;
  const { handwriting, inkDetail } = handwritingSettings(plan);
  return JSON.stringify([syllabusKey(folder.data.course!), scope, processing, policy, learningSettings(plan), !!plan.requireAll, ...(group ? [group] : []), ...(quality ? [quality] : []), handwriting, inkDetail, inkRetries, inkBudget]);
}

function readingContext(settings: string, workflow: Workflow, files: [string, string, number, string | undefined][]) {
  return JSON.stringify([settings, workflow, files.sort(([a],[b]) => a.localeCompare(b))]);
}

async function processScheduled(job: CourseJob, folder: FolderEntity) {
  const keys = courseKeys(job.courseId);
  if (!job.scheduled || read(keys.readingPlan, null) || !read(keys.schedule, "") || !folder.data.course?.concepts?.length) return;
  const selection = sourceSelection(await courseSources(job.courseId), read(keys.sourcePlan, defaultPlan),
    folder.data.course, undefined, courseProcessing(job.courseId).excludeBookPdfs);
  if (!selection.files.length || selection.allNeedTopics) return;
  const workflow = read(keys.workflow, defaultWorkflow);
  const report = read<ReadingReport | null>(keys.readingReport, null);
  if (workflow.mode !== "manual" && report?.deferredContext) {
    const processing = await processingSnapshot(job.courseId);
    const settings = readingSettings(folder, selection.scope, processing);
    const context = readingContext(settings, workflow, selection.files.map(s =>
      [s.id, s.data.fingerprint, selection.sourceWeeks[s.id], selection.pageRanges[s.id]]));
    // A scan with only the same deferred files cannot improve this plan.
    if (context === report.deferredContext) return;
  }
  await startPipeline(folder, "process", { plainFirst: false }, { background: true });
}

// Both Sources UIs submit the exact files visible at click time. Keep
// required reviews, model preferences and scheduled settings intact.
export async function processFilesNow(folder: FolderEntity, files: Record<string,string>, week?: number, outputs?: RunOutputs, options: Pick<PipelineOptions, "addWeekTopics"> = {}) {
  const keys = courseKeys(folder.id);
  if (!folder.data.course?.concepts?.length) throw new Error("Approve the course topics first.");
  if (activeCourseJobs(folder.id).length) throw new Error("This course already has a job in progress.");
  if (read(keys.proposal,null) || read(keys.readingPlan,null) || (await pendingReviews(folder.id)).length)
    throw new Error("Review the pending course changes first.");
  return startPipeline(folder,"process",{only:Object.keys(files),reusePending:true,outputs},{direct:files, week, addWeekTopics: options.addWeekTopics});
}

type PipelineOptions = { addWeekTopics?: boolean; request?: CourseRequest; fromPhone?: boolean; automated?: boolean; parentJobId?: string; background?: boolean; chain?: number; processing?: Processing; workflow?: Workflow; approved?: ReadingPlan; direct?: Record<string,string>; week?: number };

/** Share the exact source filters, notes, study data and models with the Mac's read-only estimate. */
async function preparePipeline(folder: FolderEntity, step: PipelineStep, extra: NonNullable<Parameters<typeof requestPipeline>[2]>, opts: PipelineOptions) {
  const keys = courseKeys(folder.id);
  const workflow = opts.workflow ?? read(keys.workflow, defaultWorkflow);
  const adaptive = workflow.mode !== "manual" && step === "process";
  const planning = adaptive && workflow.mode === "assisted" && !opts.approved;
  if (step === "plan") throw new Error("Choose Assisted mode and start a page update.");
  if (opts.approved && (!adaptive || workflow.mode !== "assisted")) throw new Error("The reading mode changed. Plan again.");
  if (planning && read(keys.readingPlan, null)) throw new Error("Approve or dismiss the pending source plan first.");
  const outputs = opts.approved?.outputs ?? extra.outputs;
  if (outputs) extra = { ...extra, outputs: runOutputs(outputs) };
  const selected = opts.processing ?? await processingSnapshot(folder.id);
  extra = { ...extra, ...roleOptions(workflow, selected) };
  const processing = { ...selected, commentary: extra.commentary ?? selected.commentary,
    model: selected.models ? selected.model : selected.model ?? taskModel("pipeline") };
  if (step !== "concepts") {
    extra = { ...extra, commentary: processing.commentary, fallbacks: processing.fallbacks ?? [] };
    if (step === "process") {
      extra.smallParts = selected.smallParts;
      extra.fullBooks = selected.fullBooks;
      if (selected.holdScans) extra.holdScans = true;
    }
  }
  if (activitiesOnly(outputs)) {
    const weeks = extra.weeksToRender;
    if (step !== "pages" || weeks?.length !== 1) throw new Error("Choose a saved Lesson in Next run to update Activities.");
    const lessons = await activityLessons(folder.id, weeks);
    if (lessons.length !== 1) throw new Error("Publish a Lesson with Notebooks before updating Activities.");
    return { step, processing, workflow, sources: [], review: undefined, count: undefined,
      extra: { ...extra, weekScope: weeks, activityLessons: lessons, policy: read(keys.policy, defaultPolicy) } };
  }
  // The pages come out in priority order (the Overview reads most important first).
  if (step !== "concepts" && !extra.priority) extra = { ...extra, priority: await coursePriority(folder).catch(() => undefined) };
  // What each studied concept has open, for its For-you block (src/lib/for-you.ts).
  if (step !== "concepts" && processing.commentary && !extra.study) extra = { ...extra, study: studyOpen(await courseStudy(folder.id).catch(() => [])) };
  // The urgent weeks first (plan 3.1), and a Process run's new weeks as plain pages at once (3.2).
  if (step !== "concepts" && !extra.urgency) {
    const urgency = folder.data.course ? weekUrgency(folder.data.course) : undefined;
    if (urgency) extra = { ...extra, urgency };
  }
  if (step === "process" && processing.commentary && (extra.plainFirst ?? selected.plainFirst)) {
    extra = { ...extra, plainFirst: true, inkWeeks: extra.inkWeeks ?? await weeksWithInk(folder.id).catch(() => []) };
  }
  const policy = { ...defaultPolicy, ...read(courseKeys(folder.id).policy, defaultPolicy) };
  if (step !== "concepts") {
    // Even a source-only run pays for OCR and passage selection.
    extra = { ...extra, policy: processing.commentary ? policy : { ...policy, adaptive: false } };
    if (processing.commentary && policy.adaptive) extra.plainFirst = false;
  } else if (policy.maxCalls || policy.maxTokens) {
    extra = { ...extra, policy: { ...defaultPolicy, maxCalls: policy.maxCalls, maxTokens: policy.maxTokens } };
  }
  let count: number | undefined;
  let review: CourseJob["review"];
  // Freeze the fingerprints used for the review. A concurrent scan must never
  // transfer a chapter selection to a replacement that reuses the source ID.
  const stored = read(courseKeys(folder.id).sourcePlan, defaultPlan);
  const plan = opts.week ? { ...stored, mode: "only" as const, week: opts.week } : stored;
  if (step !== "concepts") Object.assign(extra, learningSettings(plan));
  // A previous group's cached units must not enter planning, writing or a page rebuild either.
  const sources = (await courseSources(folder.id)).filter(s => step === "concepts" || inLectureGroup(plan, s.data.path));
  if (step !== "concepts") {
    const skipBooks = skippedBooks(sources, plan, selected.excludeBookPdfs);
    if (skipBooks.length) extra.skipBooks = skipBooks;
  }
  if (step === "process") {
    const direct = opts.direct;
    const selection = sourceSelection(sources, plan, folder.data.course!, extra.only, selected.excludeBookPdfs, !!direct);
    if (direct) {
      const ids = Object.keys(direct);
      const rows = selection.rows.filter(r=>Object.hasOwn(direct,r.id));
      if (!ids.length || rows.length !== ids.length || rows.some(r=>!r.fingerprint || direct[r.id] !== r.fingerprint))
        throw new Error("A selected file changed or is no longer available. Check the file list and try again.");
      // A file can become a textbook or supplementary without a new fingerprint. Check the
      // phone's selection again here, leaving desktop-only chapter actions available in Sources.
      if (opts.request && sources.some(s => Object.hasOwn(direct, s.id) && sourceStatus(s.data) === "supplementary"))
        throw new Error("A selected file is now a textbook or supplementary. Sync and choose the files again.");
      const blocked = rows.find(r=>r.reason);
      if (blocked) throw new Error(blocked.name + " · " + blocked.reason);
    }
    // Only the user's Process action authorizes new topics. Scheduled scans,
    // delegated jobs and a separate request for a reading plan keep their scope.
    if (opts.addWeekTopics && !planning && selection.topicWeeksNeeded.length) {
      extra.newTopicWeeks = selection.topicWeeksNeeded;
    } else if (selection.allNeedTopics) {
      const weeks = selection.topicWeeksNeeded;
      const label = weeks.length === 1 ? `Week ${weeks[0]}` : `Weeks ${weeks.join(", ")}`;
      throw new Error(`Approve topics for ${label} before processing these files. Choose “Work out topics” in Sources.`);
    }
    count = selection.files.length;
    if (opts.request && !count) throw new Error("No pending files match the course settings. Scan the folder or check Sources.");
    extra.quality = {...plan.quality};
    if (plan.teaching==="faithful") extra.maxMathsPages = selected.maxMathsPages;
    else {
      delete extra.quality.wholeMathsPages;
      delete extra.quality.disablePageReuse;
    }
    if (Object.values(selection.sourceWeeks).some(Boolean)) extra.sourceWeeks = selection.sourceWeeks;
    if (adaptive) {
      const settings = readingSettings(folder, selection.scope, processing);
      const context = readingContext(settings, workflow, selection.files.map(s =>
        [s.id, s.data.fingerprint, selection.sourceWeeks[s.id], selection.pageRanges[s.id]]));
      review = {settings, context, outputs: extra.outputs, picked:extra.only, reusePending:extra.reusePending, direct, ...(opts.week ? { week: opts.week } : {}), scope:selection.label};
      if (opts.approved && context !== opts.approved.context) throw new Error("Files, weeks or settings changed. Dismiss this plan and plan again.");
      extra.planning = { requireAll: direct ? true : plan.requireAll, instructions:workflow.instructions, strategy:workflow.strategy,
        criteria:workflow.criteria, locked:workflow.locked, rounds:workflow.rounds, approved:opts.approved?.proposal };
      extra.sourceWeeks = selection.sourceWeeks;
    }
    if (opts.request || adaptive || plan.lectureGroup || selection.rows.some(r => r.reason.startsWith("Duplicate of ") || r.reason === "Check uncertain week match") || Object.keys(selection.pageRanges).length || selected.excludeBookPdfs || selection.scope || Object.keys(plan.files).length || sources.some(s=>s.data.processed?.parts?.length || sourceStatus(s.data) === "supplementary")) {
      if (!count) throw new Error("No files left to process. Check weeks, pages and held files in Inspect sources.");
      if (!extra.only) extra.reusePending = true;
      extra.only = selection.files.map(s => s.id);
      if (selection.scope) {
        extra.weekScope = selection.scope;
        extra.sourceWeeks = selection.sourceWeeks;
      }
      if (Object.keys(selection.pageRanges).length) extra.pageRanges = selection.pageRanges;
    }
  }
  if (planning) step = "plan";
  if (outputs?.practice && !outputs.lesson && (step === "pages" || step === "process")) {
    const selectedWeeks = Object.values(extra.sourceWeeks ?? {}).filter(Boolean);
    extra.activityLessons = await activityLessons(folder.id, extra.weeksToRender ?? (selectedWeeks.length ? selectedWeeks : extra.weekScope));
  }
  if((step==="process" || step==="pages") && (plan.teaching==="faithful" || extra.applyHandwriting)){
    Object.assign(extra, handwritingSettings(plan));
    extra.inkRetries=plan.inkRetries;
    extra.inkBudget=plan.inkBudget;
    const reviews=await (await import("./handwriting")).courseInk(folder.id,sources,step==="process");
    extra.inkDecisions=reviews.flatMap(({data:r})=>r.decision && (!extra.weekScope || extra.weekScope.includes(r.week)) &&
      (!extra.weeksToRender || extra.weeksToRender.includes(r.week)) ? [r.decision] : []);
  }
  return { step, extra, sources, processing, workflow, review, count };
}

export async function weekEstimateJob(folder: FolderEntity, week: number) {
  const { sources, extra, processing } = await preparePipeline(folder, "pages", { weeksToRender: [week], commentary: true }, {});
  return pipelineJobBody(folder, sources, "pages", extra, {}, processing.model);
}

/**
 * A pipeline step for a course, on the Mac. Proposing concepts clears the proposal waiting to be reviewed.
 * `background`: nobody pressed anything (a schedule, a refresh), so it doesn't wait for a reload.
 */
export async function startPipeline(folder: FolderEntity, step: PipelineStep, extra: Parameters<typeof requestPipeline>[2] = {}, opts: PipelineOptions = {}) {
  // The Mac app updates its hidden page itself before it asks (mac/PadSyncMac/Sources/MacMaterialsView.swift).
  if (!opts.background && !opts.chain && (!inMacApp() || opts.request)) await requireNewestBuild();
  if (step === "assign") {
    const id = await queueAssignments(folder, extra.only);
    if (!id) throw new Error("No unassigned files to match. Check the approved topics and file selection.");
    return id;
  }
  const prepared = await preparePipeline(folder, step, extra, opts);
  const { sources, processing, workflow, review, count } = prepared;
  step = prepared.step;
  extra = prepared.extra;
  const id = opts.request?.id ?? await requestPipeline(folder, step, extra, {}, processing.model, sources);
  if (step === "concepts") writeValue(courseKeys(folder.id).proposal, null);
  const job: CourseJob = { id, outputs: extra.outputs, courseId: folder.id, code: folder.data.course?.code ?? folder.data.name, kind: step, processing, workflow, review, weekScope:extra.weekScope, receipts:extra.receipts, at: Date.now(), ...(count !== undefined ? { count } : {}), ...(opts.chain ? { chain: opts.chain } : {}) };
  if (extra.newTopicWeeks?.length) {
    job.newTopicWeeks = extra.newTopicWeeks;
    job.syllabus = syllabusKey(folder.data.course!);
  }
  if (opts.fromPhone) job.fromPhone = true;
  if (opts.automated) job.automated = true;
  if (opts.parentJobId) job.parentJobId = opts.parentJobId;
  if (extra.revise || extra.rewrite) job.change = extra.revise ? "revise" : "rewrite";
  if (opts.request) {
    const body = pipelineJobBody(folder, sources, step, extra, {}, processing.model);
    if (opts.direct && step === "process") body.question = "Process selected files for " + job.code;
    return submitRequested(opts.request, job, body);
  }
  const week = extra.weeksToRender?.[0];
  add(job, {
    ...(extra.revise && week !== undefined ? { revision: { week, topic: extra.revise.concepts?.[0] ?? "" } } : {}),
    ...(step === "concepts" && !extra.note && !extra.previous ?
      { topicKey: topicInputs(folder.data.course!, sources, processing.models, extra.reorganise).key } : {}),
  });
  return id;
}

function add(job: CourseJob, scope: Pick<RunRecord, "revision" | "topicKey"> = {}) {
  writeValue(courseKeys(job.courseId).notes, null);
  if (job.kind !== "scan") {
    const key = courseKeys(job.courseId).runs;
    writeValue<RunRecord[]>(key, [{ jobId: job.id, kind: job.kind, at: job.at, model: job.processing?.model, ...(job.change ? { change: job.change } : {}), ...scope }, ...read<RunRecord[]>(key, []).filter((r) => r.jobId !== job.id)].slice(0, MAX_RUNS));
  }
  setJobs([...jobs().filter((j) => j.id !== job.id), job]);
  setProgress(job.id, { status: "queued" });
  wake();
}

export async function cancelCourseJob(id: string) {
  cursors.delete(id);
  const job = jobs().find((j) => j.id === id);
  if (job?.change) await dropChange(job.courseId, id);
  setJobs(jobs().filter((j) => j.id !== id));
  progress.delete(id);
  await fetch(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: "POST" }).catch(() => {});
}

// ── Polling and applying ─────────────────────────────────────────────────────────────────────

interface ServerJob {
  courseOwner?: string;
  control?: Controls;
  status: "uploading" | "queued" | "running" | "done" | "error" | "cancelled";
  output: string;
  error: string | null;
  createdAt: string;
  resultFiles?: { path: string; text?: string }[];
}

async function getJob(id: string): Promise<ServerJob | null> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { job: ServerJob }).job;
}

const finishing = new Set<string>();

/** Runs `fn` once for a job: in one tab (the others skip it and see the job gone from the list), and once in this one. */
async function once(id: string, fn: () => Promise<void>) {
  if (finishing.has(id)) return;
  finishing.add(id);
  try {
    const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
    if (!locks) return await fn();
    await locks.request(`padsync.course-job.${id}`, { ifAvailable: true }, async (lock) => {
      if (lock) await fn();
    });
  } finally {
    finishing.delete(id);
  }
}

const sourcesHref = (courseId: string, panel?: string) => `/sources?course=${encodeURIComponent(courseId)}${panel ? `&panel=${panel}` : ""}`;
const notebookHref = (notebookId: string) => `/notebook?id=${encodeURIComponent(notebookId)}`;
const shortPageTitle = (title: string) => title.replace(/^.*? · /, "").trim() || title;

/**
 * Builds the completion notice for a finished process/pages job: links directly to the generated
 * week's notebook(s) when any were created or updated, falling back to Study pages otherwise.
 */
export function pipelineCompletionNotice(
  job: Pick<CourseJob, "courseId" | "code" | "kind">,
  applied: Pick<ApplySummary, "pages">,
  problems: readonly string[],
  skipped = 0,
): Omit<CourseNotice, "id"> {
  const label = LABELS[job.kind];
  const { issues, advice } = courseWarnings(problems);
  const message = `${job.code}: ${label.done.toLowerCase()}${skipped ? ` · ${skipped} skipped` : ""}${issues.length ? ` (${issues.length} problem${issues.length === 1 ? "" : "s"})` : ""}${advice.length ? " · Notes to review" : ""}`;
  const tone = issues.length ? "error" : "done";
  const seen = new Set<string>();
  const uniquePages = applied.pages.filter((p) => {
    if (seen.has(p.notebookId)) return false;
    seen.add(p.notebookId);
    return true;
  });
  if (!uniquePages.length) {
    return { tone, message, href: sourcesHref(job.courseId, "pages"), action: problems.length || skipped ? "See why" : "Open" };
  }
  const links: NoticeLink[] = uniquePages.slice(0, 3).map((p) => ({
    label: shortPageTitle(p.title),
    href: notebookHref(p.notebookId),
    notebookId: p.notebookId,
  }));
  if (problems.length || skipped) links.push({ label: "See why", href: sourcesHref(job.courseId, "pages") });
  else if (uniquePages.length > 3) links.push({ label: "Study pages", href: sourcesHref(job.courseId, "pages") });
  return {
    tone,
    message,
    href: links[0].href,
    action: links[0].label,
    links,
  };
}

async function finish(job: CourseJob, done: ServerJob) {
  const keys = courseKeys(job.courseId);
  const label = jobLabels(job);
  const result = job.kind !== "scan" && done.status === "done" ? parseResult(done) : null;
  if (job.kind !== "scan") {
    const summary = done.status === "done" ? done.output.split("\n")[0] : done.status === "cancelled" ? "Cancelled" : `Failed: ${done.error ?? "the Mac couldn't finish it"}`;
    writeValue<RunRecord[]>(keys.runs, read<RunRecord[]>(keys.runs, []).map((r) => (r.jobId === job.id ? { ...r, summary: summary.slice(0, 300), tokenUsage: result?.tokenUsage } : r)));
  }
  if (done.status !== "done") {
    if (job.change) await dropChange(job.courseId, job.id);
    if (done.status === "cancelled") return;
    const error = done.error ?? "The Mac couldn't finish it.";
    writeValue(keys.notes, `${label.failed}: ${error}`);
    showNotice({ tone: "error", message: `${job.code}: ${label.failed.toLowerCase()}`, href: sourcesHref(job.courseId), action: "See why" });
    return;
  }
  if (job.kind === "scan") {
    const scan = parseScanJob(done);
    if (!scan) throw new Error("The Mac's scan couldn't be read.");
    if (!scan.found) {
      writeValue(keys.scanLast, `No folder at ${scan.folder} on the Mac yet. Make it and put the course's files in it.`);
      showNotice({ tone: "error", message: `${job.code}: no course folder on the Mac yet`, href: sourcesHref(job.courseId), action: "Open" });
      return;
    }
    const r = await saveScan(job.courseId, scan);
    const down = downloadSummary(scan);
    const line = summary(r);
    // A partial scan (a folder it couldn't read, or the file limit) only marks files gone where it looked.
    const partial = scan.complete === false ? " · partial scan: files it couldn't see weren't marked gone" : "";
    writeValue(keys.scanLast, `${down.line ? `${down.line} · ` : ""}${line}${partial}${scan.skipped.length ? ` · skipped ${scan.skipped.length}: ${scan.skipped.slice(0, 3).join("; ")}` : ""} · ${new Date(scan.scannedAt).toLocaleString()}`);
    if (down.errors.length) writeValue(keys.notes, down.errors.slice(0, 5).join("\n"));
    showNotice({ tone: "done", message: `${job.code}: ${line}`, href: sourcesHref(job.courseId), action: "Open" });
    if (scan.complete !== false && (job.scheduled || read(keys.sourcePlan, defaultPlan).autoAssign)) {
      const folder = await course(job.courseId);
      if (folder?.data.course?.concepts?.length && !folder.deleted) {
        if (read(keys.sourcePlan, defaultPlan).autoAssign && await queueAssignments(folder, undefined, job)) return;
        await processScheduled(job, folder);
      }
    }
    return;
  }
  if (!result) throw new Error("The Mac's result couldn't be read. Check that your Mac has the latest padSync.");
  // Publish new topic IDs before a plain-page follow-up snapshots the course.
  // On replay, accept an identical addition, never a different use of its ID.
  if (result.newTopics?.length) {
    const added = result.newTopics;
    if (job.kind !== "process" || result.step !== "process" || added.some(c =>
      !c.week || !job.newTopicWeeks?.includes(c.week) || !CONCEPT_ID_RE.test(c.id) || !c.label?.trim()))
      throw new Error("The Mac returned unexpected topics. Check the course before processing again.");
    await patchCourse(job.courseId, data => {
      const existing = new Map(data.concepts?.map(c => [c.id, c]));
      if (added.every(c => {
        const old = existing.get(c.id);
        return old?.week === c.week && old?.label === c.label && old?.parent === c.parent;
      })) return data;
      if (job.syllabus !== syllabusKey(data) || added.some(c => existing.has(c.id) || data.retired?.[c.id]))
        throw new Error("The course topics changed during processing. Check the new weeks and process again.");
      for (const c of added) existing.set(c.id, c);
      if (added.some(c => c.parent && !existing.has(c.parent))) throw new Error("A new topic is missing its parent.");
      return { ...data, concepts: sortConcepts([...existing.values()]) };
    });
  } else if (job.newTopicWeeks?.length && result.skipped.some(s => s.reason.includes("No approved topics"))) {
    throw new Error("Update the Mac bridge to create new week topics during processing, then try again.");
  }
  // A plan waiting for approval keeps the file list it was made for; the run after it says the same.
  // Source-faithful reads a book like any other file, so there it still has to be processed.
  if (job.kind !== "plan" && result.books?.length && read(keys.sourcePlan, defaultPlan).teaching !== "faithful") await markTextbooks(job.courseId, result.books);
  if (job.kind === "plan") {
    if (result.step !== "plan" || !result.sourcePlan || !job.review) throw new Error("Missing source plan. Update padSync on your Mac.");
    const folder = await course(job.courseId);
    if (!folder?.data.course || folder.deleted) return;
    const primary = new Map(result.sourcePlan.files.filter(f => f.use === "read").map(f => [f.id, f]));
    const files = (await courseSources(job.courseId)).flatMap(s => {
      const d = primary.get(s.id);
      return d && d.fingerprint === s.data.fingerprint ? [{...s, readingPages:d.pages}] : [];
    });
    const estimate = files.length === primary.size ? describeEstimate(estimateRun(files,
      selectedTopics(folder.data.course.concepts ?? [], job.weekScope), job.processing, [], read(keys.sourcePlan,defaultPlan).teaching!=="faithful")) : undefined;
    writeValue<ReadingPlan>(keys.readingPlan, {jobId:job.id, proposal:result.sourcePlan, ...job.review, estimate});
    showNotice({tone:"done",message:job.code + " · Source plan ready for review", href:sourcesHref(job.courseId, "pages"), action:"Review"});
    return;
  }
  if (job.kind === "process" && result.sourcePlan && job.review) {
    const proposal = result.sourcePlan;
    const current = read(keys.workflow, defaultWorkflow);
    const unchanged = JSON.stringify(current) === JSON.stringify(job.workflow);
    const next = current.locked ? current : {...current, strategy:proposal.strategy, criteria:proposal.criteria};
    if (unchanged && !current.locked) writeValue(keys.workflow, next);
    const deferred = proposal.files.filter(f => f.use !== "read" && !result.coverage?.added.includes(f.id));
    const deferredContext = unchanged && result.coverage && deferred.length && !job.review.picked ?
      readingContext(job.review.settings, next, deferred.map(f => [f.id, f.fingerprint, f.week, f.pages])) : undefined;
    writeValue<ReadingReport>(keys.readingReport, {proposal, coverage:result.coverage, scope:job.review.scope, deferredContext});
  }
  if (job.kind === "assign") {
    if (result.step !== "assign" || !Array.isArray(result.assignments)) throw new Error("Missing week assignments. Update padSync on your Mac.");
    const folder = await course(job.courseId);
    const data = folder?.data.course;
    if (!folder || !data || folder.deleted) return;
    if (!job.syllabus || job.syllabus !== syllabusKey(data)) throw new Error("The syllabus changed. Assign weeks again.");
    const sources = await courseSources(job.courseId);
    const plan = read(keys.sourcePlan, defaultPlan);
    const admin = assignmentAdmin(sources, plan).key;
    if (job.assignment && job.assignment.admin !== admin) throw new Error("The course instructions changed. Assign weeks again.");
    const picked = job.assignment && Object.keys(job.assignment.paths);
    const { candidates } = sourceSelection(sources, plan, data, picked, courseProcessing(job.courseId).excludeBookPdfs);
    const eligible = new Map(candidates.map(row => [row.id, row]));
    const files = plan.matches?.syllabus === job.syllabus && (plan.matches.admin === undefined || plan.matches.admin === admin)
      ? { ...plan.matches.files } : {};
    let assigned = 0, uncertain = 0;
    for (const match of result.assignments) {
      const row = eligible.get(match.id);
      if (!row || row.fingerprint !== match.fingerprint || row.pages !== match.pages) continue;
      if (job.assignment && job.assignment.paths[row.id] !== row.path) continue;
      files[row.id] = { ...match, path: row.path };
      if (match.week) assigned++;
      else uncertain++;
    }
    writeValue(keys.sourcePlan, { ...plan, matches: { syllabus: job.syllabus, admin, files } });
    const line = `Assigned weeks to ${assigned} files · ${uncertain} need review`;
    writeValue(keys.pipelineLast, line);
    showNotice({ tone: "done", message: `${job.code}: ${line}`, href: sourcesHref(job.courseId, "pages"), action: "Open" });
    await processScheduled(job, folder);
    return;
  }
  if (activitiesOnly(job.outputs) && !result.pages.length) {
    // A deliberate empty recommendation has nothing to apply or review. Leave any
    // deferred notebook work and the course's previous activities in place.
    const note = result.warnings[0] ?? "No new activities recommended.";
    writeValue(keys.pipelineLast, note);
    showNotice({ tone: "done", message: job.code + " · " + note, href: sourcesHref(job.courseId, "pages"), action: "Open" });
    return;
  }
  // What the run left (weeks past its time budget, plain pages to write, stale writing) goes to the
  // next job at once, whatever happens to this result (plan 3.1, 3.2, 3.4).
  const next = job.kind === "concepts" ? [] : chainedWeeks(result).filter(n=>!job.weekScope || job.weekScope.includes(n));
  if (next.length && (job.chain ?? 0) < MAX_CHAIN) {
    const folder = await course(job.courseId);
    const receipts = job.receipts ?? result.processed.map(({id,fingerprint,parts})=>({id,fingerprint,parts}));
    if (folder) await startPipeline(folder, "pages", { weeksToRender: next, weekScope:job.weekScope, outputs:job.outputs, receipts, routing: result.routing }, { chain: (job.chain ?? 0) + 1, automated: job.automated, parentJobId: job.id, fromPhone: job.fromPhone, processing: job.processing, workflow: job.workflow }).catch((e: Error) => writeValue(keys.notes, `Couldn't queue weeks ${next.join(", ")}: ${e.message}`));
  }
  if (job.kind === "concepts") {
    writeValue<{ jobId: string; result: PipelineResult }>(keys.proposal, { jobId: job.id, result });
    const n = result.proposal?.added.length ?? 0;
    const again = result.proposal?.reorganised;
    showNotice({ tone: "done", message: again ? `${job.code}: ${again.topics.length} topics proposed for Week ${again.week}`
      : `${job.code}: ${n ? `${n} new concept${n === 1 ? "" : "s"} proposed` : "no new concepts"}`, href: sourcesHref(job.courseId, "pages"), action: "Review" });
    return;
  }
  const reviews = done.control?.reviews ?? {};
  const written = activitiesOnly(job.outputs) || result.change === "revise" ? undefined : lessonUsage(result.tokenUsage, new Set(result.pages.map((p) => p.week)).size);
  if (written) {
    const known = read<Record<number, LessonUsage>>(keys.lessonUsage, {});
    // A run that found part of a week already written says less than what the whole of it takes.
    const most = (week: number): LessonUsage => result.change || !known[week] ? { ...written, textbook: written.textbook || (known[week]?.textbook ?? 0) }
      : { lesson: Math.max(written.lesson, known[week].lesson), textbook: Math.max(written.textbook, known[week].textbook) };
    writeValue(keys.lessonUsage, { ...known, ...Object.fromEntries(result.pages.map((p) => [p.week, most(p.week)])) });
  }
  if (result.change && result.pages.some((p) => reviews[p.doc] === "reject")) return await dropChange(job.courseId, job.id);
  result.pages = result.pages.filter(page => reviews[page.doc] !== "reject");
  const manual = read(keys.manual, false);
  const waiting = result.pages.some(p => reviews[p.doc] === "hold" || ((manual || !!result.change) && reviews[p.doc] !== "approve"));
  // A result changing what's already there (pages with ink, pages leaving, cards resting on them)
  // waits for the preview; one only adding things applies at once.
  try {
    const plan = await planCourseRefresh(job.courseId, job.id, result);
    if ((plan.touchesExisting || waiting) && !plan.alreadyApplied) {
      await queueReview(job.courseId, { jobId: job.id, result });
      showNotice({ tone: "done", message: `${job.code}: changes to review before they're applied`, href: sourcesHref(job.courseId), action: "Review" });
      return;
    }
    const applied = await applyResult(job.courseId, job.id, result);
    showNotice(pipelineCompletionNotice(job, applied, await recordApplied(job.courseId, applied, result), result.skipped.length));
  } catch (e) {
    if (!(e instanceof PictureTransferError)) throw e;
    // The Worker already finished. Keep the filtered result for review,
    // without repeating any follow-up jobs queued above.
    await queueReview(job.courseId, { jobId: job.id, result });
    const message = "Pictures couldn't download. Open Review when you're back online to apply the saved result.";
    writeValue(keys.notes, message);
    showNotice({ tone: "error", message: job.code + " · " + message, href: sourcesHref(job.courseId), action: "Review" });
  }
}

/** Which of the course's files the Mac found to be textbooks: they need no week from you. */
async function markTextbooks(courseId: string, books: { id: string; fingerprint: string }[]) {
  const found = new Map(books.map((b) => [b.id, b.fingerprint]));
  const rows = (await courseSources(courseId)).filter((s) => found.get(s.id) === s.data.fingerprint && !isTextbook(s.data));
  if (rows.length) await putEntities(rows.map((s) => ({ ...s, data: { ...s.data, textbook: s.data.fingerprint } })));
}

/** After a result is applied (at once, or once its preview is accepted): what the panels show. Returns the problems. */
export async function recordApplied(courseId: string, applied: ApplySummary, result: PipelineResult): Promise<string[]> {
  const keys = courseKeys(courseId);
  if (!result.pages.some(p => p.activityTarget) || result.pages.some(p => !p.activityTarget)) writeValue(keys.deferred, result.deferredWeeks);
  const names = new Map((await courseSources(courseId)).map((s) => [s.id, s.data.name]));
  const summary = [`${applySummary(applied, result)} · ${new Date().toLocaleString()}`];
  for (const s of result.skipped.slice(0, 6)) summary.push(`${names.get(s.id) ?? s.id} · ${s.reason}`);
  if (result.skipped.length > 6) summary.push(`${result.skipped.length - 6} more skipped. See the run log for details.`);
  writeValue(keys.pipelineLast, summary.join("\n"));
  const problems = [...result.failed.map((f) => `${names.get(f.id) ?? f.id}: ${f.error}`), ...result.warnings];
  if (problems.length) {
    // File failures come first, even if the writer produced many notes.
    const { issues } = courseWarnings(problems);
    const lines = [...new Set([...issues, ...problems])];
    writeValue(keys.notes, lines.slice(0, 40).join("\n") + (lines.length > 40 ? "\nMore notes in Activity." : ""));
  }
  return problems;
}

// Only the client that queued the run publishes. Existing notebooks always go through
// the final refresh plan, including pages annotated while later weeks are still writing.
const cursors = new Map<string, number>();
async function publishNew(job: CourseJob, since: number, delta: Awaited<ReturnType<typeof readWorkspace>>, requested?: Controls) {
  const manual = read(courseKeys(job.courseId).manual, false);
  const control = delta.control ?? requested;
  const snapshots = since && delta.control?.reviews ? (await readWorkspace(job.id)).snapshots : delta.snapshots;
  for (const s of snapshots) {
    const choice = control?.reviews?.[s.page.doc];
    if (choice === "reject" || choice === "hold" || ((manual || job.change) && choice !== "approve")) continue;
    if (s.page.onlySection || s.state !== "ready" || !freshJobs().some(j => j.id === job.id)) continue;
    const plan = await planPage(job.courseId, s.page, undefined, job.id);
    if (!plan?.create) continue;
    const change = await writePagePlan(job.courseId, plan);
    if (s.warnings.length) {
      const failed = courseWarnings(s.warnings).issues.length > 0;
      showNotice({ tone: failed ? "error" : "done", message: change.title + (failed ? " is available with warnings" : " has notes to review"), href: sourcesHref(job.courseId, "pages"), action: "Review" });
    }
  }
  cursors.set(job.id, delta.since);
}

/** One look at every job in flight, applying those that finished. Exported for tests; the loop calls it. */
export async function pollCourseJobs() {
  const list = jobs();
  const now = Date.now();
  const states = await Promise.all(list.map(async (j) => [j, await getJob(j.id).catch((e: Error) => e)] as const));
  const running = new Set(states.filter(([, s]) => s && !(s instanceof Error) && s.status === "running").map(([j]) => j.courseId));
  for (const [job, s] of states) {
    if (s instanceof Error) {
      setProgress(job.id, { ...(progress.get(job.id) ?? { status: "queued" }), error: s.message });
      continue;
    }
    if (!s || ["done", "error", "cancelled"].includes(s.status)) {
      await once(job.id, async () => {
        // Another tab may have applied it while this one waited: its list is the one in storage.
        if (!freshJobs().some((j) => j.id === job.id)) return;
        try {
          if (s) await finish(job, s);
        } catch (e) {
          writeValue(courseKeys(job.courseId).notes, (e as Error).message);
          showNotice({ tone: "error", message: `${job.code}: ${jobLabels(job).failed.toLowerCase()}`, href: sourcesHref(job.courseId), action: "See why" });
        }
        setJobs(freshJobs().filter((j) => j.id !== job.id));
        cursors.delete(job.id);
        progress.delete(job.id);
      });
      continue;
    }
    if (s.status !== "running" && now - job.at > GIVE_UP_MS) {
      setJobs(jobs().filter((j) => j.id !== job.id));
      continue;
    }
    let activity: PipelineProgress | undefined;
    if (s.status === "running" && job.kind !== "scan") {
      // Every tab can observe the run, even when another tab has the publication lock.
      const since = cursors.get(job.id) ?? 0;
      const delta = await readWorkspace(job.id, since).catch(() => undefined);
      activity = delta ? delta.progress : progress.get(job.id)?.activity;
      if (delta && (job.kind === "process" || job.kind === "pages"))
        await once(job.id, () => publishNew(job, since, delta, s.control)).catch(() => {});
    }
    const lines = s.status === "running" ? s.output.split("\n").filter(Boolean) : [];
    // Queued behind this course's other job, or while the Mac runs other courses': waiting, not away.
    const behind = list.some((o) => o.id !== job.id && o.courseId === job.courseId && o.at < job.at) || running.size > 0;
    const status = s.status === "running" ? "running" : behind ? "waiting" : now - Date.parse(s.createdAt) > AWAY_MS ? "away" : "queued";
    const f = activity?.total && activity.stage && activity.done !== undefined
      ? { stage: activity.stage, total: activity.total, done: activity.done } : runFraction(lines.join("\n"));
    const was = progress.get(job.id)?.fraction;
    // The pace is timed from when this device first saw the stage, so a stage keeps its start.
    const fraction = f ? { ...f, since: was && was.stage === f.stage && was.total === f.total ? was.since : now } : undefined;
    const routing = activity ? activity.message || activity.model : lines.findLast(line => /^Usage (paused|resumed|limit) · /.test(line));
    const output = activity ? progressLines(s.output).split("\n") : lines;
    setProgress(job.id, { status, routing, activity, output: output.slice(-8).join("\n") || undefined, ...(fraction ? { fraction } : {}) });
  }
}

// ── The loop: one per tab, started once by the app (ClientOnly) ──────────────────────────────

let started = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let polling = false;
let hinted = false;
let timerDue = 0;

function wake(delay = 0) {
  if (!started) return;
  // A look already due sooner stands.
  if (timer && timerDue <= Date.now() + delay) return;
  if (timer) clearTimeout(timer);
  timerDue = Date.now() + delay;
  timer = setTimeout(tick, delay);
}

/** The room said one of this tab's jobs changed (performance plan 2.2): look now, not at the next poll. */
function hint(jobId: unknown) {
  if (!jobs().some((j) => j.id === jobId)) return;
  if (polling) hinted = true;
  else wake(HINT_MS);
}

async function tick() {
  timer = null;
  if (polling) return;
  polling = true;
  try {
    if (jobs().length) await pollCourseJobs();
  } finally {
    polling = false;
    // Only while there's something to wait for; a new job, or another tab's, wakes it.
    const every = roomSocketOpen() ? HINTED_POLL_MS : POLL_MS;
    const delay = hinted ? HINT_MS : document.visibilityState === "hidden" && !keepAwake() ? every * 5 : every;
    hinted = false;
    if (jobs().length) {
      timerDue = Date.now() + delay;
      timer = setTimeout(tick, delay);
    }
  }
}

export const defaultPolicy: {
  adaptive: boolean;
  instructions: string;
  writers: number;
  separateReview?: boolean;
  maxCalls?: number;
  maxTokens?: number;
  mechanicalModel?: string;
} = { adaptive: false, instructions: "", writers: 0, separateReview: false, maxCalls: 0, maxTokens: 0, mechanicalModel: "auto" };

export function scheduledDay(time: string, now: Date) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) return;
  const [hour, minute] = time.split(":").map(Number);
  if (now.getHours() * 60 + now.getMinutes() < hour * 60 + minute) return;
  return [now.getFullYear(),now.getMonth()+1,now.getDate()].join("-");
}

let wakeState = "";
async function syncWake() {
  if (!canUseMacNative()) return;
  const days = Object.keys(localStorage).filter(k => k.startsWith("padsync.pipeline.daily.") && !k.endsWith(".last"))
    .map(k => ({ time: read(k, ""), last: localStorage.getItem(k + ".last") ?? "" })).filter(d => !!d.time);
  const pending = jobs().some(j => days.length > 0 || j.fromPhone || j.automated) || Object.keys(localStorage).some(k => k.startsWith(STAGED));
  const state = JSON.stringify([days,pending]);
  if (wakeState === state) return;
  wakeState = state;
  if (!await saveCourseWake(days,pending)) {
    wakeState = "";
    if (days.length) showNotice({tone:"error",message:"Could not save the background schedule. Keep padSync open and update the Mac app."});
  }
}

// Schedules belong to the initiating Mac/browser profile. A missed daily check runs
// on wake, and a Web Lock keeps the same schedule from firing in multiple tabs.
export async function scheduledScans(now = new Date()) {
  const prefix = "padsync.pipeline.daily.";
  void syncWake();
  for (const key of Object.keys(localStorage).filter(k => k.startsWith(prefix) && !k.endsWith(".last"))) {
    const id = key.slice(prefix.length);
    await once("daily-" + id, async () => {
      const day = scheduledDay(read(key, ""), now);
      if (!day || localStorage.getItem(key + ".last") === day || freshJobs().some(j => j.courseId === id)) return;
      const folder = await course(id);
      if (!folder?.data.course?.code || folder.deleted) return;
      await startScan(id, folder.data.course.code, true);
      localStorage.setItem(key + ".last", day);
      void syncWake();
    }).catch((e: Error) => writeValue(courseKeys(id).notes, e.message));
  }
}

// The phone never fabricates a pipeline.json or publishes the result. The
// selected desktop prepares the same job as Sources, including review gates.
// Record its collector metadata *before* sending. If the reply gets lost,
// only the desktop whose submission won can collect the result after reload.
interface CourseRequest {
  id: string; courseId: string; kind: "sources" | "pipeline"; target: "mac" | "browser";
  files?: { id: string; fingerprint: string }[];
}
const STAGED = "padsync.courseRequest.";

async function supply(request: CourseRequest, owner: string, data: { job: unknown } | { error: string }) {
  const res = await fetch(`/api/jobs/${request.id}/prepare`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner, target: request.target, ...data }),
  });
  if (res.status === 409) return false;
  if (res.status === 400 && "job" in data) throw new Error("Check the size of the course files and the model settings in Sources.");
  if (!res.ok) throw new Error(`Could not send course inputs (HTTP ${res.status}).`);
  return (await res.json()).queued as boolean;
}

async function submitRequested(request: CourseRequest, job: CourseJob, body: unknown) {
  job.fromPhone = true;
  const owner = nanoid();
  const key = STAGED + request.id;
  localStorage.setItem(key, JSON.stringify({ job, owner }));
  void syncWake();
  if (await supply(request, owner, { job: body })) {
    freshJobs();
    add(job);
  }
  localStorage.removeItem(key);
  void syncWake();
  return request.id;
}

async function recoverSubmission(id: string) {
  const key = STAGED + id;
  const raw = localStorage.getItem(key);
  if (!raw) return;
  const { job, owner } = JSON.parse(raw) as { job: CourseJob; owner: string };
  const remote = await getJob(id);
  if (remote?.courseOwner === owner && !freshJobs().some(j => j.id === id)) add(job);
  localStorage.removeItem(key);
  void syncWake();
}

async function prepareRequested(request: CourseRequest) {
  const { courseId, id } = request;
  const folder = await course(courseId);
  const code = folder?.data.course?.code;
  if (!folder || folder.deleted || !code) throw new Error("Sync the course on the desktop and try again.");
  if (freshJobs().some(j => j.courseId === courseId)) throw new Error("Wait for the last course update to finish.");
  if (request.kind === "sources") {
    return submitRequested(request, { id, courseId, code, kind: "scan", at: Date.now() }, scanJobBody(courseId, code));
  }
  const keys = courseKeys(courseId);
  if (!folder.data.course?.concepts?.length) throw new Error("Approve the course topics in Sources first.");
  if (read(keys.proposal, null) || read(keys.readingPlan, null) || (await pendingReviews(courseId)).length)
    throw new Error("Review the pending course changes in Sources first.");
  const direct = request.files && Object.fromEntries(request.files.map(f => [f.id, f.fingerprint]));
  return startPipeline(folder, "process", { reusePending: true, only: direct && Object.keys(direct) }, { request, direct });
}

// A native Mac hint may arrive before the page's idle callback or its socket.
let checkRequests: (() => Promise<void>) | undefined;
export function checkCourseRequests() {
  startCourseJobs();
  return checkRequests?.();
}

// Only one signed-in desktop may claim a tool call. A lost reply must never
// resubmit a job. Keep waiting and status reads independent of other actions.
async function answerTool(id: string, target: string) {
  const send = (op: string, body: unknown) => fetch(`/api/course-tools/${encodeURIComponent(id)}/${op}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const response = await send("claim", { target });
  if (!response.ok) return;
  const { call, claim } = await response.json() as { call: { name: string; args: unknown }; claim: string };
  let answer: { result?: unknown; error?: string };
  try {
    const { executeCourseTool } = await import("./course-automation");
    const execute = async () => {
      freshJobs();
      const result = await executeCourseTool(call.name, call.args);
      if (call.name !== "get_job_status" && result && typeof result === "object" && "jobId" in result) {
        const list = freshJobs();
        if (list.some(j => j.id === result.jobId && !j.automated))
          setJobs(list.map(j => j.id === result.jobId ? { ...j, automated: true } : j));
      }
      return result;
    };
    const result = navigator.locks && call.name !== "get_job_status"
      ? await navigator.locks.request("padsync.course-tools", { signal: AbortSignal.timeout(10000) }, execute) : await execute();
    answer = { result };
    if (JSON.stringify(answer).length > 1_400_000) answer = { error: "Course result too large. Select a smaller item." };
  } catch (e) { answer = { error: String((e as Error).message ?? e).slice(0, 2000) }; }
  await send("reply", { claim, ...answer });
}

function listenForCourseRequests() {
  const target = inMacApp() ? "mac" : "browser";
  if (target === "browser" && deviceKind() !== "desktop") return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let busy = false, again = false;
  let afterSync: (() => void) | undefined;
  const schedule = (ms = 0) => {
    clearTimeout(timer);
    timer = setTimeout(check, ms);
  };
  async function check() {
    if (busy) { again = true; return; }
    busy = true;
    try {
      for (const key of Object.keys(localStorage).filter(k => k.startsWith(STAGED))) {
        const id = key.slice(STAGED.length);
        await once(id, () => recoverSubmission(id));
      }
      const response = await fetch("/api/jobs/course-requests?selection=1&target=" + target, { cache: "no-store" });
      if (!response.ok) {
        if (response.status >= 500) schedule(10000);
        return;
      }
      const { requests, tools = [], head } = await response.json() as { requests: CourseRequest[]; tools?: string[]; head: number };
      afterSync?.();
      afterSync = undefined;
      if (!requests.length && !tools.length) return;
      // A newly opened collector may still be downloading its first snapshot.
      if ((await getMeta<number>("cursor") ?? 0) < head || await getMeta("snapshot")) {
        const sync = await import("./sync");
        afterSync = sync.subscribeSync(() => {
          if (sync.getSyncState().status === "synced") void check();
        });
        sync.requestSync(0, "course request");
        schedule(3000);
        return;
      }
      for (const id of tools) void once(id, () => answerTool(id, target)).catch(() => schedule(3000));
      for (const request of requests) await once(request.id, async () => {
        try { await prepareRequested(request); }
        catch (e) {
          // A dropped response may mean this desktop already owns the job.
          // The room accepts an error only while still awaiting inputs.
          await supply(request, nanoid(), { error: (e as Error).message.slice(0, 1000) || "Could not start the course job." });
          await recoverSubmission(request.id);
        }
      });
    } catch {
      schedule(10000);
    } finally {
      busy = false;
      if (again) { again = false; schedule(); }
    }
  }
  checkRequests = check;
  onRoomFrame(f => { if (f.t === "job" && f.courseRequest === target) schedule(); });
  window.addEventListener("online", () => schedule());
  window.setInterval(() => { if (!roomSocketOpen()) schedule(); }, 60000);
  schedule();
}

/** Starts this tab's loop (idempotent). Course jobs started in other tabs show up here too. */
export function startCourseJobs() {
  if (started || typeof window === "undefined") return;
  started = true;
  migrate();
  listenForCourseRequests();
  void scheduledScans();
  window.setInterval(() => void scheduledScans(), 60_000);
  window.addEventListener("storage", (e) => {
    if (!e.key) return;
    cache.delete(e.key);
    if (e.key === JOBS_KEY) {
      jobsSnapshot = null;
      wake();
    }
    notify();
  });
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && wake());
  onRoomFrame((f) => f.t === "job" && hint(f.jobId));
  wake();
}

/** Jobs the panels kept before this module, one per course, become ordinary course jobs. */
function migrate() {
  try {
    const found: CourseJob[] = [];
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      const m = key?.match(/^padsync\.(pipeline|sources)\.job\.(.+)$/);
      if (!key || !m) continue;
      const v = JSON.parse(localStorage.getItem(key) ?? "null") as { id: string; step: PipelineStep } | string | null;
      localStorage.removeItem(key);
      if (!v) continue;
      const id = typeof v === "string" ? v : v.id;
      found.push({ id, courseId: m[2], code: "Course", kind: typeof v === "string" ? "scan" : v.step, at: Date.now() });
    }
    if (found.length) {
      setJobs([...jobs(), ...found.filter((f) => !jobs().some((j) => j.id === f.id))]);
      // Their codes, for the notices.
      void Promise.all(found.map(async (f) => ({ id: f.id, code: (await course(f.courseId))?.data.course?.code }))).then((codes) =>
        setJobs(jobs().map((j) => ({ ...j, code: codes.find((c) => c.id === j.id)?.code ?? j.code }))),
      );
    }
  } catch {}
}
