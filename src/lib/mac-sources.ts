// Data and commands for the SwiftUI workspace. No routing or mounted React views.
// The job owner, browser and native client share one review and publication path.
import { db } from "./db";
import {
  activeCourseJobs,
  cancelCourseJob,
  courseKeys,
  defaultPolicy,
  pendingReviews,
  queueReview,
  read,
  recordApplied,
  startPipeline,
  writeValue,
  type PendingReview,
  type RunRecord,
} from "./course-jobs";
import { applyCourseRefresh, planCourseRefresh, planSignature } from "./course-refresh";
import { firstCitation, readingPreview } from "./pipeline-preview";
import { pipelineProgress, progressLines, type PipelineProgress } from "./pipeline-progress";
import { liveModels, processingCatalog } from "./mac-processing";
import { fetchRunSteps, mergeSteps, type RunStep } from "./run-steps";
import {
  changeControls,
  initialControls,
  pageRevision,
  readWorkspace,
  stageUsage,
  workspaceURL,
  type Controls,
  type Snapshot,
} from "./pipeline-workspace";
import { approveLink, dismissLink, getPipelineJob, parseResult, suggestedLinks, type PipelineJob } from "./pipeline";
import {
  courseNotebooks,
  courseSources,
  markProcessed,
  orphans,
  removeSource,
  restoreOrphan,
  sourceTrace,
  traceSummary,
} from "./sources";
import { liveSections } from "./store";
import { PAGE_WIDTH } from "./types";
import { htmlWidth, parseHtmlPage, renderHtmlBody, scopeCss, sideText } from "./html-page";
import { courseStudy, officeHours } from "./study";
import { priorities } from "./priority";
import { cardStates, liveCards } from "./cards";
import { courseStruggles, exportSignal, noteFor, setWritingNote, struggleLine } from "./struggle";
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
  control?: Partial<Controls>;
  policy?: typeof defaultPolicy;
  manual?: boolean;
  time?: string;
  week?: number;
  signature?: string;
  step?: string;
  fullSteps?: boolean;
  to?: string;
  from?: string;
}

type Remote = PipelineJob & { kind: string; question: string };
function stateFor(id: string) {
  return {
    id,
    steps: [] as RunStep[],
    at: 0,
    since: 0,
    request: 0,
    applied: 0,
    pages: new Map<string, Snapshot>(),
    control: initialControls,
    activity: undefined as PipelineProgress | undefined,
    recovery: undefined as Awaited<ReturnType<typeof readWorkspace>>["recovery"],
    usage: undefined as RunRecord["tokenUsage"],
    finished: false,
  };
}
let state = stateFor("");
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
  const edit = !["status", "reviewPlan", "insights", "trace", "inspect"].includes(r.op);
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
      return;
    }
    if (["trace", "remove", "mark", "processFile"].includes(r.op)) {
      const file = (await courseSources(id)).find((s) => s.id === r.file);
      if (!file) throw new Error("This file is no longer available.");
      if (r.op === "mark") return await markProcessed([file], file.data.state !== "processed");
      if (r.op === "processFile") return await startPipeline(folder, "process", { only: [file.id] });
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
        await setWritingNote(id, s.concept, r.note === "undo" ? null : noteFor(s));
        return await startPipeline((await db.entities.get(id)) as FolderEntity, "pages", {
          weeksToRender: [s.week],
          commentary: true,
        });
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
    const legacy = read<PendingReview | null>(k.refresh, null);
    const queue = [...(legacy ? [legacy] : []), ...(await pendingReviews(id))];
    if (["reviewPlan", "apply", "discard"].includes(r.op)) {
      const entry = queue.find((a) => a.jobId === r.jobId);
      if (!entry) throw new Error("This review is no longer pending.");
      if (r.op !== "discard") {
        const plan = await planCourseRefresh(id, entry.jobId, entry.result);
        const signature = planSignature(plan);
        if (r.op === "reviewPlan")
          return {
            ...plan,
            warnings: entry.result.warnings,
            signature,
            pages: plan.pages.map((p) => ({ title: p.title, sections: p.sections, change: p.change })),
            preview: entry.result.pages.map((p) => ({
              title: p.title,
              markup: parseHtmlPage(p.html)
                .sections.map((s) => (s.html ? display(s.html).markup : ""))
                .join(""),
            })),
          };
        if (signature !== r.signature) throw new Error("The notebook changed. Preview the impact again.");
        await recordApplied(id, await applyCourseRefresh(plan, entry.result), entry.result);
      }
      if (legacy?.jobId === entry.jobId) writeValue(k.refresh, null);
      else
        await db.transaction("rw", db.meta, async () => {
          const rows = (await pendingReviews(id)).filter((a) => a.jobId !== entry.jobId);
          await db.meta.put({ key: k.refresh, value: rows });
        });
      return;
    }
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
    const local = activeCourseJobs(id).filter((j) => j.kind !== "scan");
    const history = read<RunRecord[]>(k.runs, []);
    const books = (await courseNotebooks(id)).filter((b) => b.data.doc);
    const response = await fetch("/api/jobs?notebookId=" + encodeURIComponent(id), { cache: "no-store" }).catch(() => null);
    const remote: Remote[] = response?.ok ? (await response.json()).jobs.filter((j: Remote) => j.kind === "pipeline") : [];
    const jobs = remote.map((j) => ({ id: j.id, status: j.status, title: j.question, time: j.createdAt }));
    for (const j of history)
      if (!jobs.some((a) => a.id === j.jobId))
        jobs.push({
          id: j.jobId,
          status: local.some((a) => a.id === j.jobId) ? "running" : "done",
          title: j.kind,
          time: new Date(j.at).toISOString(),
        });
    for (const j of local) {
      if (!jobs.some((a) => a.id === j.id))
        jobs.unshift({ id: j.id, status: "running", title: j.kind, time: new Date(j.at).toISOString() });
    }
    const jobId =
      r.jobId || local.at(-1)?.id || jobs.find((j) => ["running", "queued"].includes(j.status))?.id || jobs[0]?.id || "";
    if (jobId && !jobs.some((j) => j.id === jobId) && !local.some((j) => j.id === jobId))
      throw new Error("Select a run from this course.");
    const job = remote.find((j) => j.id === jobId);
    if (r.op === "control" && jobId && r.control) return await changeControls(jobId, r.control);
    if (r.op === "cancel" && jobId) return await cancelCourseJob(jobId);
    if (r.op === "inspect" && jobId && r.step) {
      const res = await fetch(workspaceURL(jobId) + "?key=" + encodeURIComponent("call/" + r.step));
      const row = (await res.json()).rows?.[0];
      return { text: row ? JSON.stringify(JSON.parse(row.data), null, 2) : "No saved inputs for this call." };
    }
    if (state.id !== jobId) state = stateFor(jobId);
    const run = state;
    let warning = "";
    if (jobId && !run.finished) {
      try {
        // A slow response to a previous selection must not rewind the live page.
        // A failed call-log fetch must not freeze page snapshots (or vice versa).
        const request = ++run.request;
        const [workspace, calls] = await Promise.allSettled([readWorkspace(jobId, run.since), fetchRunSteps(jobId, run.at)]);
        if (calls.status === "fulfilled" && calls.value.at >= run.at) {
          run.steps = mergeSteps(run.steps, calls.value.steps);
          run.at = calls.value.at;
        } else if (calls.status === "rejected") {
          warning = "Could not refresh the call log.";
        }
        if (workspace.status === "rejected") throw workspace.reason;
        const delta = workspace.value;
        if (request > run.applied && delta.since >= run.since) {
          run.applied = request;
          run.activity = delta.progress;
          if (delta.recovery) run.recovery = delta.recovery;
          if (delta.control) run.control = delta.control;
          if (delta.usage) run.usage = delta.usage;
          for (const s of delta.snapshots) {
            run.pages.delete(s.page.doc);
            run.pages.set(s.page.doc, s);
          }
          run.since = delta.since;
        }
        if (job?.status === "done" || (!job && !local.some((j) => j.id === jobId))) {
          const result = parseResult(await getPipelineJob(jobId));
          if (result?.tokenUsage) run.usage = result.tokenUsage;
          for (const page of result?.pages ?? [])
            if (run.pages.get(page.doc)?.state !== "ready")
              run.pages.set(page.doc, { page, state: "ready", warnings: result?.warnings ?? [] });
          run.finished = !!result;
        }
      } catch (e) {
        warning = (e as Error).message;
      }
    }
    const snapshots = [...run.pages.values()];
    // Never serve the previous selection when a page disappears between a click and a refresh.
    const status = job?.status ?? jobs.find((j) => j.id === jobId)?.status;
    const output = job?.error || job?.output || history.find((h) => h.jobId === jobId)?.summary;
    const activity = status === "running" ? run.activity ?? pipelineProgress(output ?? "", run.control, run.recovery,
      run.steps.filter(s => s.status === "running" && !s.id.includes("t")).reverse()) : undefined;
    const latest = snapshots.at(-1);
    const early = !r.doc && !r.book && latest?.page.provisional && activity?.stage === "sources" ? latest.page : undefined;
    const s = r.doc ? run.pages.get(r.doc) : early ? undefined : latest;
    const book = books.find((b) => (r.book ? b.id === r.book : b.data.doc === s?.page.doc));
    if (r.book && !book) throw new Error("This notebook is no longer in the course.");
    const published = book
      ? (await liveSections(book.id))
          .filter((s) => s.data.html?.concept && !s.data.orphaned)
          .map((s) => display(s.data.html!))
      : [];
    const match = book?.data.doc?.match(/\/w(\d+)\/(reference|overview|custom-[a-z0-9-]+)$/);
    const draft = s?.page;
    const sections = r.book
      ? published
      : draft
        ? parseHtmlPage(draft.html, draft.title).sections.flatMap((x) =>
            x.html
              ? [display({ ...x.html, tool: s?.state === "ready" ? draft.tools?.[x.html.concept ?? ""] : undefined })]
              : [],
          )
        : [];
    if (r.op === "rewrite") {
      const part = sections.find((x) => x.id === r.section);
      if (!match || !book || !part?.id || (!r.book && s?.state !== "ready")) throw new Error("Select a published section.");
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
        result: pageRevision(c.code, s, r.section ? { concept: r.section, body: r.note ?? "" } : undefined),
      };
      await queueReview(id, entry);
      return entry.jobId;
    }
    if (r.op === "reloadModels") return liveModels(await processingCatalog(true));
    if (r.op !== "status") throw new Error("Unavailable course action.");
    const catalog = await processingCatalog().catch(() => null);
    const models = catalog ? liveModels(catalog) : [];
    return {
      jobId,
      jobs,
      warning,
      output: activity && output ? progressLines(output) : output,
      status,
      activity,
      early: early && { doc: early.doc, week: early.week },
      reading: !r.book && !r.doc && !draft ? readingPreview(activity, run.steps) : undefined,
      control: run.control,
      recovery: run.recovery,
      usage: run.usage ?? {},
      stageUsage: stageUsage(run.usage),
      // The picker needs titles. Keep large historical outputs in the cache
      // until a specific call or the full run log is opened.
      steps: r.fullSteps === false ? run.steps.map(s =>
        s.status === "running" || s.id === r.step || s === run.steps.at(-1) ? s :
          { id: s.id, title: s.title, model: s.model, status: s.status }) : run.steps,
      policy: { ...defaultPolicy, ...read(k.policy, defaultPolicy) },
      models,
      time: read(k.schedule, ""),
      manual: read(k.manual, false),
      queue: queue.map((q) => ({ id: q.jobId, title: q.result.pages[0]?.title ?? "Course material" })),
      books: books.map((b) => ({ id: b.id, title: b.data.title })),
      pages: snapshots.map((v) => ({
        id: v.page.doc,
        title: v.page.title,
        week: v.page.week,
        state: v.state,
        flagged: !!v.warnings.length,
        sources: [...new Set([...v.page.html.matchAll(/data-source="([^"]+)"/g)].map((m) => m[1]))],
        concepts: [...v.page.html.matchAll(/data-concept="([^"]+)"/g)].map((m) => m[1]),
      })),
      selected: {
        provisional: !r.book && draft?.provisional,
        citation: firstCitation(r.book ? sections.map(s => s.markup).join("") : draft?.html),
        doc: r.book ? book?.data.doc : draft?.doc,
        book: book?.id,
        title: r.book ? book?.data.title : draft?.title,
        week: r.book ? Number(match?.[1]) : draft?.week,
        state: r.book ? "published" : s?.state,
        warnings: r.book ? (run.pages.get(book?.data.doc ?? "")?.warnings ?? []) : s?.warnings,
        sections,
        comparison: r.book ? [] : published,
      },
    };
  } finally {
    if (edit) edits.delete(id);
  }
}
