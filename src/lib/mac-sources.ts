// Data and commands for the SwiftUI workspace. No routing or mounted React views.
// The job owner, browser and native client share one review and publication path.
import { fetchPipelineRuns, pipelineRuns } from "./pipeline-runs";
import { db } from "./db";
import {
  activeCourseJobs,
  cancelCourseJob,
  courseKeys,
  defaultPolicy,
  pendingReviews,
  processFilesNow,
  queueReview,
  read,
  recordApplied,
  startPipeline,
  writeValue,
  weekEstimateJob,
  removeReview,
  dropChange,
  type RunRecord,
} from "./course-jobs";
import { applyCourseRefresh, planCourseRefresh, planSignature } from "./course-refresh";
import { firstCitation, readingPreview } from "./pipeline-preview";
import { countsInWords, pipelineProgress, progressLines, type PipelineProgress } from "./pipeline-progress";
import { liveModels, processingCatalog, runModelName } from "./mac-processing";
import { fetchRunSteps, mergeSteps, stepParent, type RunStep } from "./run-steps";
import {
  changeControls,
  finishedPages,
  initialControls,
  pageRevision,
  readWorkspace,
  stageUsage,
  workspaceURL,
  type Controls,
  type Snapshot,
} from "./pipeline-workspace";
import { approveLink, dismissLink, suggestedLinks } from "./pipeline";
import {
  courseNotebooks,
  courseSources,
  markProcessed,
  setFileUse,
  orphans,
  removeSource,
  restoreOrphan,
  sourceTrace,
  traceSummary,
} from "./sources";
import { liveSections } from "./store";
import { PAGE_WIDTH } from "./types";
import { htmlWidth, MAX_COURSE_PAGE_CHARS, parseHtmlPage, renderHtmlBody, scopeCss, sideText } from "./html-page";
import { withoutPictures, withPictures } from "./run-pictures";
import { contentHash } from "./context";
import { courseStudy, officeHours } from "./study";
import { priorities } from "./priority";
import { cardStates, liveCards } from "./cards";
import { saveAssessment } from "./week-topics";
import { courseWarnings } from "./course-warnings";
import { studyTitle } from "./weekly-pages";
import { courseStruggles, exportSignal, struggleLine } from "./struggle";
import { improveTopic, lessonChoices, reviseLesson, rewriteLesson, undoImprove } from "./lesson-changes";
import type { FolderEntity, HtmlSide } from "./types";

interface NativeRequest {
  courseId: string;
  op: string;
  jobId?: string;
  doc?: string;
  book?: string;
  section?: string;
  note?: string;
  file?: string;
  /** use: how the course uses the file. */
  use?: import("./supplementary").FileUse;
  control?: Partial<Controls>;
  policy?: typeof defaultPolicy;
  /** settings: how you're assessed; absent from Mac apps before it. */
  assessment?: string;
  manual?: boolean;
  time?: string;
  week?: number;
  /** scratch: choose the textbook's parts again too. */
  textbook?: boolean;
  signature?: string;
  /** What the app has on screen (`selected.showing`), so an unchanged page isn't sent again. */
  showing?: string;
  step?: string;
  fullSteps?: boolean;
  /** The Mac can display the call log while the separate activityPreview request waits for pages. */
  activityFeed?: boolean;
  stepsVersion?: string;
  to?: string;
  from?: string;
}


function stateFor(id: string, courseId: string) {
  return {
    id,
    courseId,
    selected: undefined as ReturnType<typeof pipelineRuns>["selected"] | undefined,
    steps: [] as RunStep[],
    stepsVersion: "",
    stepsFinished: false,
    workspace: undefined as Promise<void> | undefined,
    workspaceWarning: "",
    models: [] as ReturnType<typeof liveModels>,
    at: 0,
    since: 0,
    pages: new Map<string, Snapshot>(),
    control: initialControls,
    activity: undefined as PipelineProgress | undefined,
    recovery: undefined as Awaited<ReturnType<typeof readWorkspace>>["recovery"],
    usage: undefined as RunRecord["tokenUsage"],
    finished: false,
  };
}
type RunState = ReturnType<typeof stateFor>;
let state = stateFor("", "");

// One workspace read per run at a time. A long page transfer must neither hold
// up the next call-log poll nor let an older snapshot replace a newer one.
async function updateWorkspace(run: RunState, done: boolean) {
  try {
    const delta = await readWorkspace(run.id, run.since);
    run.activity = delta.progress;
    if (delta.recovery) run.recovery = delta.recovery;
    if (delta.control) run.control = delta.control;
    if (delta.usage) run.usage = delta.usage;
    for (const s of delta.snapshots) {
      run.pages.delete(s.page.doc);
      run.pages.set(s.page.doc, s);
    }
    run.since = delta.since;
    if (done) {
      const result = await finishedPages(run.id, run.pages.values());
      if (result?.usage) run.usage = result.usage;
      for (const snapshot of result?.pages ?? []) run.pages.set(snapshot.page.doc, snapshot);
      run.finished = !!result;
    }
    run.workspaceWarning = "";
  } catch (e) {
    run.workspaceWarning = (e as Error).message;
  } finally {
    run.workspace = undefined;
  }
}

async function updateSteps(run: RunState, done: boolean) {
  try {
    const calls = await fetchRunSteps(run.id, run.at);
    if (calls.at >= run.at) {
      run.steps = mergeSteps(run.steps, calls.steps);
      run.at = calls.at;
      run.stepsVersion = run.id + "/" + run.at + "/" + run.steps.length;
      // The steps endpoint pages at 400. A final page can still be outstanding.
      if (done && calls.steps.length < 400) run.stepsFinished = true;
    }
    return "";
  } catch {
    return "Could not refresh the call log.";
  }
}

function stepRows(run: RunState, r: NativeRequest, previous?: RunStep[]) {
  // mergeSteps preserves unchanged objects. Refer to those by id in the new
  // order so searching old outputs doesn't mean sending them on every poll.
  if (previous === run.steps) return { stepsVersion: run.stepsVersion, sameSteps: true };
  const retained = previous && new Set(previous);
  return {
    stepsVersion: r.fullSteps ? run.stepsVersion : undefined,
    steps: run.steps.map(s => {
      if (retained?.has(s)) return s.id;
      if (r.fullSteps === false && s.status !== "running" && s.id !== r.step && s !== run.steps.at(-1))
        return { id: s.id, title: s.title, model: s.model, status: s.status };
      const parent = stepParent(s.id);
      return parent ? { ...s, consultedBy: parent } : s;
    }),
  };
}

const edits = new Set<string>();
function display(html: HtmlSide) {
  return {
    id: html.concept,
    text: sideText(html).slice(0, 30000),
    tool: html.tool,
    markup:
      '<div data-html-page class="html-page" style="width:' +
      Math.round(PAGE_WIDTH * htmlWidth(html)) +
      'px"><style>' +
      scopeCss(html.css) +
      "</style><div>" +
      renderHtmlBody(html.body) +
      "</div></div>",
  };
}

export async function nativeSources(r: NativeRequest) {
  const id = r.courseId;
  const folder = (await db.entities.get(id)) as FolderEntity | undefined;
  if (!folder?.data.course?.code || folder.deleted || folder.kind !== "folder")
    throw new Error("Waiting for this course to sync.");
  const c = folder.data.course,
    k = courseKeys(id);
  if (r.op === "tool:cancel") return (await import("./mac-course-tools")).stopCourseExport(id);
  const edit = !["status", "activityPreview", "weekEstimate", "reviewPlan", "insights", "trace", "inspect"].includes(r.op);
  if (edit && edits.has(id)) throw new Error("A course action is still being saved.");
  if (edit) edits.add(id);
  try {
    if (r.op.startsWith("tool:")) return await (await import("./mac-course-tools")).courseTools(folder, r);
    if (r.op === "settings") {
      if (!r.policy || (r.time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(r.time)))
        throw new Error("Use a 24-hour time, such as 08:30.");
      writeValue(k.policy, r.policy);
      writeValue(k.manual, !!r.manual);
      writeValue(k.schedule, r.time || "");
      const said = r.assessment?.trim().slice(0, 600);
      if (said !== undefined && said !== (c.assessment ?? "")) await saveAssessment(id, said);
      return;
    }
    if (["trace", "remove", "mark", "use", "processFile"].includes(r.op)) {
      const file = (await courseSources(id)).find((s) => s.id === r.file);
      if (!file) throw new Error("This file is no longer available.");
      if (r.op === "mark") return await markProcessed([file], file.data.state !== "processed");
      if (r.op === "use") {
        if (!r.use || !["lessons", "textbook", "supplementary"].includes(r.use)) throw new Error("Choose how to use this file.");
        return await setFileUse(file, r.use);
      }
      if (r.op === "processFile") return await processFilesNow(folder, { [file.id]: file.data.fingerprint }, undefined, undefined, { addWeekTopics: true });
      const trace = await sourceTrace(file);
      const signature = JSON.stringify([file.hlc, trace]);
      if (r.op === "trace") return { file: file.id, trace, signature, summary: traceSummary(trace), details: file.data };
      if (r.signature !== signature) throw new Error("This source changed. Review the impact again.");
      return await removeSource(file);
    }
    if (r.op === "restore") {
      const o = (await orphans(id)).find((o) => o.section.id === r.section);
      if (!o) throw new Error("This section is no longer in the orphan tray.");
      return await restoreOrphan(o.section);
    }
    if (r.op === "link" || r.op === "dismissLink") {
      if (!r.from || !r.to || ![r.from, r.to].every((x) => c.concepts?.some((v) => v.id === x)))
        throw new Error("Select two course topics.");
      return await (r.op === "link" ? approveLink : dismissLink)(id, r.from, r.to);
    }
    if (r.op === "insights" || r.op === "improve") {
      const nbs = new Set((await courseNotebooks(id)).map((b) => b.id));
      const study = await courseStudy(id),
        cards = (await liveCards()).filter((v) => nbs.has(v.notebookId)),
        states = await cardStates();
      const struggles = await courseStruggles(folder, study, cards, states);
      if (r.op === "improve") {
        const s = struggles.find((s) => s.concept === r.section);
        if (!s || s.week == null) throw new Error("This topic has changed.");
        return await (r.note === "undo" ? undoImprove : improveTopic)(folder, s);
      }
      return {
        topics: c.concepts,
        priorities: await priorities(c, cards, states, Date.now(), study),
        links: suggestedLinks(c, study),
        struggles: struggles.map((s) => ({ ...s, line: struggleLine(s) })),
        signal: JSON.stringify(exportSignal(c.code, struggles), null, 2),
        office: officeHours(study, folder),
        orphans: (await orphans(id)).map((o) => ({
          id: o.section.id,
          book: o.notebookTitle,
          title: o.section.data.title,
          ink: o.ink,
          source: o.section.data.orphaned?.sourceName,
        })),
      };
    }
    const preview = r.op === "activityPreview";
    const queue = preview ? [] : await pendingReviews(id);
    if (["reviewPlan", "apply", "discard"].includes(r.op)) {
      const entry = queue.find((a) => a.jobId === r.jobId);
      if (!entry) throw new Error("This review is no longer pending.");
      if (r.op !== "discard") {
        const plan = await planCourseRefresh(id, entry.jobId, entry.result);
        const signature = planSignature(plan);
        if (r.op === "reviewPlan")
          return {
            ...plan,
            warningSummary: courseWarnings(plan.scanWarnings),
            signature,
            pages: plan.pages.map((p) => ({ title: studyTitle(p), sections: p.sections, change: p.change })),
            preview: await Promise.all(plan.pages.map(async ({ doc }) => {
              // planPage skips empty pages. Keep the preview in the same order as the impact list.
              const p = entry.result.pages.find(page => page.doc === doc)!;
              return {
                title: studyTitle(p),
                markup: parseHtmlPage(await withPictures(entry.result.picturesFrom ?? entry.jobId, p.activityTarget?.preview ?? p.html), p.title, MAX_COURSE_PAGE_CHARS)
                  .sections.map((s) => (s.html ? display(s.html).markup : ""))
                  .join(""),
              };
            })),
          };
        if (signature !== r.signature) throw new Error("The notebook changed. Preview the impact again.");
        await recordApplied(id, await applyCourseRefresh(plan, entry.result), entry.result);
      }
      if (r.op === "discard" && entry.result.change) await dropChange(id, entry.jobId);
      await removeReview(id, entry.jobId);
      return;
    }
    if (r.op === "weekEstimate") {
      if (!Number.isSafeInteger(r.week)) throw new Error("Choose a week.");
      const [job, catalog] = await Promise.all([weekEstimateJob(folder, r.week!), processingCatalog()]);
      const runs = read<RunRecord[]>(k.runs, []);
      const history = read<Record<number, import("./pipeline-estimate").LessonUsage>>(k.lessonUsage, {})[r.week!];
      const steps = state.steps.map(({ title, status, phase }) => ({ title, status, phase }));
      return { job, accounts: catalog.accounts, disabled: catalog.disabled, fallback: catalog.fallback,
        history, runs, last: { jobId: state.id, steps } };
    }
    if (r.op === "revise") return await reviseLesson(folder, r.week!, r.note ?? "", r.section || undefined);
    if (r.op === "scratch") return await rewriteLesson(folder, r.week!, !!r.textbook);
    if (r.op === "render" || r.op === "create") {
      if (!Number.isInteger(r.week)) throw new Error("Choose a week.");
      return await startPipeline(folder, "pages", {
        weeksToRender: [r.week!],
        commentary: true,
        ...(r.op === "create"
          ? { studio: { kind: `custom-${crypto.randomUUID()}` as const, instruction: r.note ?? "" } }
          : {}),
      });
    }
    const books = (await courseNotebooks(id)).filter((b) => b.data.doc);
    // The follow-up is pinned to the exact run selected by status, even for “Latest run”.
    // Never make another history request or switch back to a run that has been left.
    if (preview && (state.courseId !== id || state.id !== r.jobId)) return null;
    const remote = preview ? [] : await fetchPipelineRuns(id).catch(() => []);
    const { runs, selected } = preview ? { runs: [], selected: state.selected }
      : pipelineRuns(read<RunRecord[]>(k.runs, []), activeCourseJobs(id), remote, r.jobId);
    if (r.jobId && selected?.jobId !== r.jobId) throw new Error("Select a run from this course.");
    const jobs = runs.map(run => ({
      id: run.jobId, status: run.status, title: run.title, time: new Date(run.at).toISOString(),
    }));
    const jobId = selected?.jobId ?? "";
    const status = selected?.status;
    const output = selected?.output || selected?.summary;
    if (r.op === "control" && jobId && r.control) return await changeControls(jobId, r.control);
    if (r.op === "cancel" && jobId) return await cancelCourseJob(jobId);
    if (r.op === "inspect" && jobId && r.step) {
      const res = await fetch(workspaceURL(jobId) + "?key=" + encodeURIComponent("call/" + r.step));
      const row = (await res.json()).rows?.[0];
      return { text: row ? JSON.stringify(JSON.parse(row.data), null, 2) : "No saved inputs for this call." };
    }
    if (state.id !== jobId || state.courseId !== id) state = stateFor(jobId, id);
    const run = state;
    run.selected = selected;
    const feed = r.op === "status" && r.activityFeed;
    const previous = r.fullSteps && r.stepsVersion && r.stepsVersion === run.stepsVersion ? run.steps : undefined;
    const catalog = r.op === "status" && processingCatalog().then(c => { run.models = liveModels(c); }).catch(() => {});
    let warning = "";
    if (jobId && !preview) {
      const done = status === "done";
      if (!run.finished && !run.workspace) {
        run.workspace = updateWorkspace(run, done);
      }
      if (!run.stepsFinished) warning = await updateSteps(run, done);
    }
    if (!feed) await run.workspace;
    if (!feed && run.workspaceWarning) warning = run.workspaceWarning;
    const snapshots = [...run.pages.values()];
    // Never serve the previous selection when a page disappears between a click and a refresh.
    const activity = status === "running" ? run.activity ?? pipelineProgress(output ?? "", run.control, run.recovery,
      run.steps.filter(s => s.status === "running" && !s.id.includes("t")).reverse()) : undefined;
    const statusData = () => ({
      jobId,
      jobs,
      warning,
      output: output && countsInWords(activity ? progressLines(output) : output),
      status,
      activity: activity && { ...activity, model: runModelName(run.models, activity.model) },
      control: run.control,
      recovery: run.recovery,
      usage: run.usage ?? {},
      stageUsage: stageUsage(run.usage),
      ...stepRows(run, r, previous),
      policy: { ...defaultPolicy, ...read(k.policy, defaultPolicy) },
      models: run.models,
      time: read(k.schedule, ""),
      manual: read(k.manual, false),
      assessment: c.assessment ?? "",
      queue: queue.map((q) => ({ id: q.jobId, weeks: [...new Set(q.result.pages.map(p => p.week))], title: q.result.pages[0] ? studyTitle(q.result.pages[0]) : "Course material" })),
      lessons: lessonChoices(folder, books.map((b) => b.data.doc)).map((l) => ({ id: String(l.week), ...l })),
      books: books.map((b) => ({ id: b.id, title: studyTitle(b.data) })),
    });
    if (feed) return { ...statusData(), previewPending: !!jobId };
    const latest = snapshots.at(-1);
    const early = !r.doc && !r.book && latest?.page.provisional && activity?.stage === "sources" ? latest.page : undefined;
    const s = r.doc ? run.pages.get(r.doc) : early ? undefined : latest;
    const book = books.find((b) => (r.book ? b.id === r.book : b.data.doc === s?.page.doc));
    if (r.book && !book) throw new Error("This notebook is no longer in the course.");
    const rows = book ? (await liveSections(book.id)).filter((s) => s.data.html?.concept && !s.data.orphaned) : [];
    // A week with its pictures is several megabytes: the page the Mac app already shows isn't sent again.
    const showing = contentHash(JSON.stringify([r.book, jobId, s?.page.doc, s?.state, r.book ? "" : s?.page.html, rows.map((x) => [x.id, x.hlc])]));
    const same = (r.op === "status" || preview) && !!r.showing && r.showing === showing;
    const published = same ? [] : rows.map((x) => display(x.data.html!));
    const match = book?.data.doc?.match(/\/w(\d+)\/(reference|overview|custom-[a-z0-9-]+)$/);
    const draft = s?.page;
    // Without its pictures a page is still worth reading while the run goes on.
    let whole = true;
    const draftHtml = draft && !r.book && !same ? await withPictures(jobId!, draft.html).catch((e: Error) => {
      whole = false;
      warning ||= e.message;
      return withoutPictures(draft.html);
    }) : "";
    const sections = r.book
      ? published
      : draft && !same
        ? parseHtmlPage(draftHtml, draft.title, MAX_COURSE_PAGE_CHARS).sections.flatMap((x) =>
            x.html
              ? [display({ ...x.html, tool: s?.state === "ready" ? draft.tools?.[x.html.concept ?? ""] : undefined })]
              : [],
          )
        : [];
    if (r.op === "rewrite") {
      const part = sections.find((x) => x.id === r.section);
      if (!match || !book || !part?.id || (!r.book && s?.state !== "ready")) throw new Error("Select a published section.");
      // A page you made yourself is written from its brief. A lesson has saved writing to revise.
      if (match[2] === "reference" || match[2] === "overview") {
        const asked = r.note?.trim() || "Check and improve this section.";
        return await reviseLesson(folder, Number(match[1]), match[2] === "overview" ? `On the Overview page: ${asked}` : asked,
          c.concepts?.some((x) => x.id === part.id) ? part.id : undefined);
      }
      return await startPipeline(folder, "pages", {
        weeksToRender: [Number(match[1])],
        commentary: true,
        studio: {
          kind: match[2] as "overview" | "reference" | `custom-${string}`,
          section: part.id,
          title: book.data.title,
          previous: [part.text, part.tool].join("\n"),
          instruction: r.note || "Check and improve this section.",
        },
      });
    }
    if (r.op === "revision") {
      if (!s || r.book) throw new Error("Choose a checked page from a run.");
      const entry = {
        jobId: "revision-" + crypto.randomUUID(),
        result: pageRevision(c.code, jobId!, s, r.section ? { concept: r.section, body: r.note ?? "" } : undefined),
      };
      await queueReview(id, entry);
      return entry.jobId;
    }
    if (r.op === "reloadModels") return liveModels(await processingCatalog(true));
    if (r.op !== "status" && !preview) throw new Error("Unavailable course action.");
    if (catalog) await catalog;
    const warnings = r.book ? (run.pages.get(book?.data.doc ?? "")?.warnings ?? []) : s?.warnings;
    const page = {
      jobId,
      early: early && { doc: early.doc, week: early.week },
      reading: !r.book && !r.doc && !draft ? readingPreview(activity, run.steps) : undefined,
      pages: snapshots.map((v) => ({
        id: v.page.doc,
        title: studyTitle(v.page),
        week: v.page.week,
        state: v.state,
        flagged: !!v.warnings.length,
        sources: [...new Set([...v.page.html.matchAll(/data-source="([^"]+)"/g)].map((m) => m[1]))],
        concepts: [...v.page.html.matchAll(/data-concept="([^"]+)"/g)].map((m) => m[1]),
      })),
      selected: {
        provisional: !r.book && draft?.provisional,
        citation: same ? undefined : firstCitation(r.book ? sections.map(s => s.markup).join("") : draft?.html),
        doc: r.book ? book?.data.doc : draft?.doc,
        book: book?.id,
        title: r.book && book ? studyTitle(book.data) : draft && studyTitle(draft),
        week: r.book ? Number(match?.[1]) : draft?.week,
        state: r.book ? "published" : s?.state,
        warnings,
        warningSummary: warnings?.length ? courseWarnings(warnings) : undefined,
        // Pictures that couldn't be fetched are asked for again next time.
        showing: whole ? showing : "",
        same,
        sections,
        comparison: r.book ? [] : published,
      },
    };
    return preview ? { ...page, warning } : { ...statusData(), ...page, warning };
  } finally {
    if (edit) edits.delete(id);
  }
}
