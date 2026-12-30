// Execute only validated operations, in the desktop that will collect the job.
// Native and browser clients share the same persisted plans and review receipts.
import { parseCourseCall, type CourseCall } from "../../bridge/course-tools";
import { defaultWorkflow } from "../../bridge/course-workflow";
import { pageRanges } from "../../bridge/page-ranges";
import { db } from "./db";
import { listFolders, liveSections, newEntity, putEntities } from "./store";
import { courseNotebooks, courseSources, parseScanJob, pendingFiles, setFileUse, markProcessed, deleteWeeklyPage } from "./sources";
import { fileUse } from "./supplementary";
import { courseWeeks, defaultPlan, editPlan, estimateFiles, selectedTopics, sourceSelection } from "./source-plan";
import { activeCourseJobs, courseKeys, courseModels, courseProcessing, defaultPolicy, editCourseModels,
  pendingReviews, preserveCourseModels, processFilesNow, read, startPipeline, writeValue,
  type ReadingPlan, type ReadingReport, type RunRecord } from "./course-jobs";
import { DEFAULT_PROCESSING } from "./course-processing";
import { macMaterials } from "./mac-materials";
import { nativeSources } from "./mac-sources";
import { liveModels, processingCatalog, processingReview } from "./mac-processing";
import { proposalUsage, topicEstimate, topicInputs } from "./pipeline-estimate";
import { approveConcepts, getPipelineJob, parseResult, type PipelineJob, type PipelineResult } from "./pipeline";
import { changeControls, readWorkspace, workspaceURL, type Controls } from "./pipeline-workspace";
import { fetchRunSteps } from "./run-steps";
import { courseInk, waiting } from "./handwriting";
import { requireNewestBuild } from "./newer-build";
import { pendingPractice, pendingTools } from "./study-jobs";
import { rereadWeek, saveAssessment, topicWeeks } from "./week-topics";
import { weeklyPage } from "./weekly-pages";
import { sideText } from "./html-page";
import { withoutPictures } from "./run-pictures";
import type { FolderData, FolderEntity } from "./types";

type Args<N extends CourseCall["name"]> = Extract<CourseCall, { name: N }>["args"];
const active = (id: string) => activeCourseJobs(id).map(j => ({ jobId: j.id, parentJobId: j.parentJobId, kind: j.kind, started: j.at, weekScope: j.weekScope }));
const proposal = (id: string) => read<{ jobId: string; result: PipelineResult } | null>(courseKeys(id).proposal, null);
const reading = (id: string) => read<ReadingPlan | null>(courseKeys(id).readingPlan, null);

async function decisions(id: string) {
  return {
    topics: proposal(id)?.jobId, readingPlan: reading(id)?.jobId,
    updates: (await pendingReviews(id)).map(r => ({ jobId: r.jobId, pages: r.result.pages.map(p => p.doc) })),
  };
}
async function summary(folder: FolderEntity) {
  const id = folder.id, c = folder.data.course!;
  return { courseId: id, code: c.code, name: folder.data.name, topics: c.concepts?.length ?? 0, weeks: courseWeeks(c),
    active: active(id), reviews: await decisions(id), pending: pendingFiles(await courseSources(id)) };
}
async function create(a: Args<"create_course">) {
  const folders = await listFolders();
  if (folders.some(f => f.data.course?.code.toLowerCase() === a.code.toLowerCase())) throw new Error("This course code already exists. Use list_courses.");
  if (a.parent && !folders.some(f => f.id === a.parent)) throw new Error("Unknown parent folder.");
  const folder = newEntity<"folder", FolderData>("folder", "", "", { name: a.name ?? a.code, course: { code: a.code },
    createdAt: Date.now(), ...(a.parent ? { folderId: a.parent } : {}) });
  folder.notebookId = folder.id;
  await putEntities([folder]);
  return { courseId: folder.id, code: a.code, name: folder.data.name };
}

async function configure(a: Args<"configure_processing">) {
  const k = courseKeys(a.courseId);
  const prefs = read(k.processing, DEFAULT_PROCESSING);
  const selected = a.preset ?? prefs.selected;
  const plan = read(k.sourcePlan, defaultPlan);
  if (a.models) await editCourseModels(a.courseId, { selection: a.models }, liveModels(await processingCatalog(true)));
  if (a.assessment !== undefined) await saveAssessment(a.courseId, a.assessment.trim());
  if (a.preset || a.options || a.workflow) preserveCourseModels(a.courseId);
  if (a.preset || a.options) writeValue(k.processing, { selected, overrides: {
    ...prefs.overrides, [selected]: { ...prefs.overrides[selected], ...a.options },
  } });
  if (a.workflow) writeValue(k.workflow, { ...read(k.workflow, defaultWorkflow), ...a.workflow });
  if (a.scope) writeValue(k.sourcePlan, { ...plan, ...a.scope, quality: { ...plan.quality, ...a.scope.quality } });
  if (a.policy) writeValue(k.policy, { ...defaultPolicy, ...read(k.policy, defaultPolicy), ...a.policy });
  if (a.manual !== undefined) writeValue(k.manual, a.manual);
  if (a.time !== undefined) writeValue(k.schedule, a.time);
  return { saved: true };
}

type Job = PipelineJob & { kind: string; notebookId: string; control?: Controls };
async function courseJob(id: string, jobId: string) {
  const job = await getPipelineJob(jobId) as Job;
  if (job.notebookId !== id || !["sources","pipeline"].includes(job.kind))
    throw new Error("Select a scan or pipeline job from this course.");
  return job;
}
async function statusOf(a: Args<"get_job_status">) {
  const { courseId: id, jobId } = a;
  const deadline = Date.now() + (a.waitSeconds ?? 0) * 1000;
  const collecting = () => activeCourseJobs(id).some(j => j.id === jobId);
  while (collecting() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 350));
  const job = await courseJob(id, jobId);
  if (a.step) {
    const response = await fetch(workspaceURL(jobId) + "?key=" + encodeURIComponent("call/" + a.step));
    if (!response.ok) throw new Error("Could not inspect the step.");
    const { rows } = await response.json() as { rows: { data: string }[] };
    if (!rows.length) throw new Error("No saved inputs for this step.");
    return JSON.parse(rows[0].data);
  }
  if (a.view === "steps") return (await fetchRunSteps(jobId, 0)).steps.map(({ id, title, status, phase, model, source, outcome, inputs, output }) =>
    ({ id, title, status, phase, model, source, outcome, inputs, output }));
  if (a.view === "result") {
    if (job.kind === "sources") return parseScanJob(job);
    const r = parseResult(job);
    return r && { step: r.step, processed: r.processed, skipped: r.skipped, failed: r.failed, warnings: r.warnings,
      report: r.report, coverage: r.coverage, proposal: r.proposal, sourcePlan: r.sourcePlan, assignments: r.assignments,
      tokenUsage: r.tokenUsage, pages: r.pages.map(p => ({ doc: p.doc, week: p.week, title: p.title })) };
  }
  if (a.view === "workspace") {
    const { snapshots, ...state } = await readWorkspace(jobId);
    return { ...state, pages: snapshots.map(s => ({ doc: s.page.doc, title: s.page.title, state: s.state, warnings: s.warnings })) };
  }
  const response = await fetch(`/api/jobs/${encodeURIComponent(jobId)}/activity${a.view === "activity" ? "?files=1" : ""}`);
  if (a.view === "activity") {
    if (!response.ok) throw new Error("Could not load job activity.");
    return response.json();
  }
  return { jobId, status: job.status, kind: job.kind, error: job.error, output: job.output?.slice(-3000),
    activity: response.ok ? await response.json() : undefined, control: job.control, collecting: collecting(),
    active: active(id), reviews: await decisions(id), notes: read(courseKeys(id).notes, null) };
}

// Full signatures can contain thousands of characters. Recompute the exact
// native signature at apply time, then let the normal stale-plan check run too.
async function signature(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
}
function pageText(html: string) {
  return withoutPictures(html).replace(/data:image\/[\w+.-]+;base64,[\w+/=]+/gi, "");
}
async function verify(folder: FolderEntity, week?: number) {
  const id = folder.id, k = courseKeys(id), c = folder.data.course!;
  const books = (await courseNotebooks(id)).filter(b => weeklyPage(b.data.doc));
  const weeks = await Promise.all(topicWeeks(folder, await courseSources(id)).filter(w => !week || w === week).map(async w => {
    const own = books.filter(b => weeklyPage(b.data.doc)?.week === w);
    const lesson = own.find(b => weeklyPage(b.data.doc)?.kind === "reference");
    const sections = lesson ? (await liveSections(lesson.id)).filter(s => !s.data.orphaned) : [];
    const covered = new Set(sections.map(s => s.data.html?.concept));
    const topics = selectedTopics(c.concepts ?? [], [w]);
    return { week: w, lesson: lesson?.id ?? null, overview: own.find(b => weeklyPage(b.data.doc)?.kind === "overview")?.id ?? null,
      topics: topics.length, missingLessonSections: topics.filter(t => !covered.has(t.id)).map(t => t.id) };
  }));
  const files = await courseSources(id);
  const ink = await courseInk(id, files);
  return { weeks, active: active(id), reviews: await decisions(id), pending: pendingFiles(files),
    failed: files.filter(f => f.data.state === "failed").map(f => ({ id: f.id, path: f.data.path, error: f.data.error })),
    handwriting: ink.filter(r => r.data.status === "pending" || waiting(r.data)).length,
    deferred: read(k.deferred, []), warnings: read(k.notes, null),
    lastCoverage: read<ReadingReport | null>(k.readingReport, null)?.coverage };
}

async function execute(call: CourseCall): Promise<unknown> {
  const { name, args: a } = call;
  if (name === "list_courses") return Promise.all((await listFolders()).filter(f => f.data.course?.code).map(summary));
  if (name === "create_course") return create(a);
  const id = a.courseId, k = courseKeys(id);
  const folder = await db.entities.get(id) as FolderEntity | undefined;
  if (!folder || folder.kind !== "folder" || folder.deleted || !folder.data.course?.code) throw new Error("Course unavailable. Use list_courses.");
  const c = folder.data.course;
  const plan = read(k.sourcePlan, defaultPlan);
  const runs = read<RunRecord[]>(k.runs, []);
  if (name === "get_course") {
    switch (a.view) {
      case "configuration": return { assessment: c.assessment, time: read(k.schedule, ""), manual: read(k.manual, false),
        scope: plan, processing: read(k.processing, DEFAULT_PROCESSING), models: courseModels(id),
        workflow: read(k.workflow, defaultWorkflow), policy: read(k.policy, defaultPolicy) };
      case "models": return liveModels(await processingCatalog(true));
      case "topics": return { concepts: c.concepts, weeks: c.weeks, retired: c.retired };
      case "insights": return nativeSources({ courseId: id, op: "insights" });
      case "proposals": {
        const p = proposal(id), r = reading(id);
        return { topics: p && { jobId: p.jobId, ...p.result.proposal, usage: proposalUsage(p.result.tokenUsage), warnings: p.result.warnings },
          plan: r && { jobId: r.jobId, ...r.proposal, scope: r.scope, estimate: r.estimate }, reviews: await decisions(id), report: read(k.readingReport, null) };
      }
      case "history": {
        const res = await fetch("/api/jobs?notebookId=" + encodeURIComponent(id));
        if (!res.ok) throw new Error("Could not load course history.");
        const history: Job[] = (await res.json()).jobs;
        return { runs: history.filter(j => j.kind === "sources" || j.kind === "pipeline").map(j =>
          ({ jobId: j.id, kind: j.kind, status: j.status, error: j.error, createdAt: j.createdAt, summary: runs.find(r => r.jobId === j.id)?.summary })) };
      }
      default: return { ...await summary(folder), lastScan: read(k.scanLast, null), lastUpdate: read(k.pipelineLast, null), notes: read(k.notes, null),
        books: (await courseNotebooks(id)).filter(b => b.data.doc).map(b => ({ book: b.id, doc: b.data.doc, title: b.data.title })) };
    }
  }
  const studyJobs = () => ({ exercises: pendingTools(id), practice: pendingPractice(id) });
  if (name === "get_course_study") {
    const { courseTools } = await import("./mac-course-tools");
    return { ...studyJobs(), study: await courseTools(folder, { op: "tool:load" }) };
  }
  if (name === "verify_results") return verify(folder, a.week);
  if (name === "get_job_status") return statusOf(a);
  if (name === "read_course_page") {
    if (a.book) {
      const book = (await courseNotebooks(id)).find(b => b.id === a.book && b.data.doc);
      if (!book) throw new Error("Choose a published course page.");
      return { title: book.data.title, stamp: book.hlc, doc: book.data.doc, sections: (await liveSections(book.id)).flatMap(s =>
        s.data.html && !s.data.orphaned ? [{ id: s.id, concept: s.data.html.concept, text: sideText(s.data.html), tool: s.data.html.tool }] : []) };
    }
    if (!a.jobId || !a.doc) throw new Error("Choose a book or provide jobId and doc.");
    const job = await courseJob(id, a.jobId);
    const page = parseResult(job)?.pages.find(p => p.doc === a.doc);
    const snapshot = !page && (await readWorkspace(a.jobId)).snapshots.find(s => s.page.doc === a.doc);
    const p = page || (snapshot && snapshot.page);
    if (!p) throw new Error("No such page in this run.");
    return { doc: p.doc, state: snapshot ? snapshot.state : "ready", html: pageText(p.activityTarget?.preview ?? p.html) };
  }
  if (name === "cancel_job" || name === "control_job" || name === "review_live_page") {
    const job = await courseJob(id, a.jobId);
    if (name === "cancel_job") {
      const res = await fetch(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: "POST" });
      if (!res.ok) throw new Error("The run cannot be cancelled. Check its status.");
      return { jobId: job.id, status: "cancelled" };
    }
    if (name === "review_live_page") {
      const page = (await readWorkspace(job.id)).snapshots.find(s => s.page.doc === a.doc);
      if (page?.state !== "ready") throw new Error("Wait for a checked page.");
      await changeControls(job.id, { reviews: { [a.doc]: a.decision } });
    } else await changeControls(job.id, { ...a.control, ...(a.retry ? { retryToken: crypto.randomUUID() } : {}) });
    return { jobId: job.id, requested: true };
  }
  if (name === "list_sources" || name === "estimate_cost") {
    const all = await courseSources(id);
    const processing = courseProcessing(id);
    if (name === "list_sources") {
      const pending = sourceSelection(all, plan, c, undefined, processing.excludeBookPdfs);
      const selection = sourceSelection(all, plan, c, all.map(s => s.id), processing.excludeBookPdfs);
      const rows = new Map([...selection.rows, ...pending.rows].map(r => [r.id,r]));
      return all.map(s => ({ id: s.id, path: s.data.path, fingerprint: s.data.fingerprint, class: s.data.class, state: s.data.state,
        use: fileUse(s.data), week: rows.get(s.id)?.week, pages: rows.get(s.id)?.pages, choice: rows.get(s.id)?.choice,
        excluded: rows.get(s.id)?.reason || undefined, warnings: rows.get(s.id)?.warnings, assignment: rows.get(s.id)?.assignment }));
    }
    const selected = a.week ? { ...plan, mode: "only" as const, week: a.week } : plan;
    const selection = sourceSelection(all, selected, c, a.files?.map(f => f.id), processing.excludeBookPdfs, !!a.files && !a.week);
    if (a.files?.some(f => !selection.files.some(s => s.id === f.id && s.data.fingerprint === f.fingerprint)))
      throw new Error("The selection changed or is blocked. Inspect list_sources.");
    const route = courseModels(id).config;
    const result = processingReview(await processingCatalog(), read(k.processing, DEFAULT_PROCESSING), estimateFiles(selection),
      selectedTopics(c.concepts ?? [], selection.scope), runs, plan.teaching === "faithful", route);
    return { files: selection.files.map(s => s.id), selected: result.selected, presets: result.presets,
      proposal: topicEstimate(topicInputs(c, all, route), runs) };
  }
  if (name === "preview_changes" || name === "apply_changes") {
    const plan = await nativeSources({ courseId: id, op: "reviewPlan", jobId: a.jobId }) as { signature: string; preview: { title: string; markup: string }[] };
    const token = await signature(plan.signature);
    if (name === "preview_changes") return { ...plan, signature: token, preview: plan.preview.map(p => ({ title: p.title, html: pageText(p.markup) })) };
    if (a.signature !== token) throw new Error("The proposal changed. Preview again.");
    await nativeSources({ courseId: id, op: a.decision, jobId: a.jobId, signature: plan.signature });
    return { decision: a.decision, jobId: a.jobId };
  }
  if (name === "list_handwriting") {
    const rows = await courseInk(id);
    if (!a.id) return rows.map(({ data, hlc }) => ({ id: data.id, stamp: hlc, file: data.file, page: data.page, week: data.week, status: data.status, reason: data.reason, decision: data.decision }));
    const row = rows.find(r => r.data.id === a.id);
    if (!row) throw new Error("Unknown handwriting check.");
    return { ...row.data, stamp: row.hlc };
  }
  if (name === "inspect_source" || name === "configure_source" || name === "remove_source" || name === "mark_source") {
    const all = await courseSources(id);
    const file = all.find(s => s.id === a.file && s.data.fingerprint === a.fingerprint);
    if (!file) throw new Error("The source changed. Check list_sources again.");
    if (name === "mark_source") {
      if (active(id).length || file.data.state === "deleted") throw new Error("Wait for a current file and an idle course.");
      if (!a.processed && file.data.state === "failed") {
        // A failed retry can still have completed page ranges. Keep the receipt.
        await putEntities([{ ...file, data: { ...file.data, state: file.data.processed ? "changed" : "new", error: undefined } }]);
      } else if ((file.data.state === "processed") !== a.processed) await markProcessed([file], a.processed);
      return { processed: a.processed };
    }
    if (name === "configure_source") {
      if (active(id).length) throw new Error("Wait for the current job.");
      if (!a.choice && !a.use) throw new Error("Supply choice or use.");
      if (a.choice?.pages && a.choice.pages !== "all") a.choice.pages = pageRanges(a.choice.pages);
      if (a.use) await setFileUse(file, a.use);
      if (a.choice) writeValue(k.sourcePlan, editPlan(plan, { id: file.id, fingerprint: a.fingerprint, choice: a.choice }, all));
      return { saved: true };
    }
    if (name === "inspect_source" && a.view === "quality") return macMaterials({ courseId: id, action: "inspect", file: a.file, fingerprint: a.fingerprint });
    if (name === "inspect_source" && (a.view === "text" || a.view === "image")) {
      if (file.data.state === "deleted") throw new Error("This original is gone.");
      return { code: c.code, path: file.data.path, fingerprint: file.data.fingerprint, kind: file.data.class };
    }
    const trace = await nativeSources({ courseId: id, op: "trace", file: a.file }) as { signature: string };
    const token = await signature(trace.signature);
    if (name === "inspect_source") return { ...trace, signature: token };
    if (active(id).length || a.signature !== token) throw new Error("Wait for the current job and inspect the trace again.");
    await nativeSources({ courseId: id, op: "remove", file: a.file, signature: trace.signature });
    return { removed: a.file };
  }
  if (name === "import_course_file") return { code: c.code };
  if (name === "restore_orphan") return nativeSources({ courseId: id, op: "restore", section: a.section });
  if (name === "restore_revision") {
    await courseJob(id, a.jobId);
    if (!!a.section !== !!a.text) throw new Error("Specify section and text together.");
    return { reviewId: await nativeSources({ courseId: id, op: "revision", jobId: a.jobId, doc: a.doc, section: a.section, note: a.text }) };
  }
  if (active(id).length) throw new Error("A course job is already in progress. Check get_course.");
  if (name === "configure_processing") return configure(a);
  if (name === "review_handwriting") {
    const { id: key, stamp, action, target, text, rect } = a;
    await macMaterials({ courseId: id, action: "decideInk", stamp, decision: { id: key, action, target, text, rect: rect as [number,number,number,number] | undefined, nonce: "" } });
    return { saved: true };
  }
  if (name === "review_topic_link") {
    if (a.from === a.to) throw new Error("Choose two different topics.");
    return nativeSources({ courseId: id, op: a.decision === "approve" ? "link" : "dismissLink", from: a.from, to: a.to });
  }
  if (name === "improve_topic") return nativeSources({ courseId: id, op: "improve", section: a.concept, note: a.undo ? "undo" : "" });
  if (name === "remove_course_page") {
    const book = (await courseNotebooks(id)).find(b => b.id === a.book && b.hlc === a.stamp);
    if (!book) throw new Error("Read this notebook again before removing it.");
    await deleteWeeklyPage(id, book);
    return { removed: a.book };
  }
  if (name === "add_topics") {
    if (proposal(id) || reading(id) || (await pendingReviews(id)).length) throw new Error("Review pending changes first.");
    const ids = new Set(c.concepts?.map(t => t.id));
    for (const t of a.concepts) {
      if (ids.has(t.id) || (t.parent && !ids.has(t.parent))) throw new Error("Use unique new topic IDs and existing parents.");
      ids.add(t.id);
    }
    await approveConcepts(id, { concepts: a.concepts, weeks: a.weeks ?? [] });
    return { added: a.concepts.map(t => t.id) };
  }
  if (name === "edit_course_study" || name === "course_practice") {
    const { courseTools } = await import("./mac-course-tools");
    const op = "tool:" + a.action;
    if (name === "edit_course_study") {
      if (["sheetText","sheetFormula"].includes(a.action) && !a.note) throw new Error("Supply note.");
      if (["sheetUp","sheetDown","sheetRemove"].includes(a.action) && !a.section) throw new Error("Supply an item ID.");
      return courseTools(folder, { ...a, op });
    }
    if (["diagnostic","own","transfer","followup"].includes(a.action) && !c.concepts?.some(t => t.id === a.concept))
      throw new Error("Select an approved topic.");
    if (["answer","close","followup"].includes(a.action) && !a.checkId) throw new Error("Supply checkId.");
    const result = await courseTools(folder, { ...a, op, section: a.concept });
    return { ...studyJobs(), result };
  }
  if (name !== "scan_sources") await requireNewestBuild();
  switch (name) {
    case "scan_sources": return macMaterials({ courseId: id, action: "scan" });
    case "assign_weeks": return macMaterials({ courseId: id, action: "assign", picked: a.picked });
    case "propose_topics":
      if (!!a.feedback !== !!a.jobId) throw new Error("Include jobId and feedback together.");
      return macMaterials({ courseId: id, action: a.week && !a.feedback ? "weekTopics" : "concepts", week: a.week, jobId: a.jobId, note: a.feedback });
    case "approve_topics": {
      const p = proposal(id)?.result.proposal;
      if (!p || a.keep?.some(i => !p.concepts.some(t => t.id === i))) throw new Error("Check the latest topic proposal.");
      if (p.reorganised && a.keep) throw new Error("Week proposals are approved as a whole.");
      return macMaterials({ courseId: id, action: a.decision, keep: a.keep ?? p.concepts.map(t => t.id), jobId: a.jobId, rewrite: a.rewrite });
    }
    case "review_reading_plan":
      if (Object.keys(a.changes ?? {}).some(i => !reading(id)?.proposal.files.some(f => f.id === i))) throw new Error("Check the latest reading plan.");
      return macMaterials({ courseId: id, action: a.decision === "approve" ? "approveReading" : "dismissReading", jobId: a.jobId, changes: a.changes });
    case "apply_handwriting": return macMaterials({ courseId: id, action: "renderInk" });
    case "rewrite_course_section":
      if (proposal(id) || reading(id) || (await pendingReviews(id)).length) throw new Error("Review outstanding course changes first.");
      return nativeSources({ courseId: id, op: "rewrite", book: a.book, section: a.concept, note: a.instructions });
    case "process_files":
    case "reprocess_week":
    case "write_course_page": {
      if (!c.concepts?.length || (a.week && !courseWeeks(c).includes(a.week))) throw new Error("Approve topics in scope first.");
      if (proposal(id) || reading(id) || (await pendingReviews(id)).length) throw new Error("Review outstanding course changes first.");
      if (name === "reprocess_week") return rereadWeek(folder, a.week, a.outputs);
      if (name === "write_course_page") {
        if ((a.action === "revise" || a.action === "create") && !a.instructions) throw new Error("Provide instructions.");
        if (a.concept && !selectedTopics(c.concepts, [a.week]).some(t => t.id === a.concept)) throw new Error("Choose a topic in the requested week.");
        if (a.action === "activities") return macMaterials({ courseId: id, action: "activities", week: a.week });
        return nativeSources({ courseId: id, op: a.action, week: a.week, note: a.instructions, section: a.concept, textbook: a.textbook });
      }
      if (a.files) {
        const picks = Object.fromEntries(a.files.map(f => [f.id, f.fingerprint]));
        if (Object.keys(picks).length !== a.files.length) throw new Error("Duplicate selection.");
        if (a.week) {
          const scoped = sourceSelection(await courseSources(id), { ...plan, mode: "only", week: a.week }, c, Object.keys(picks), courseProcessing(id).excludeBookPdfs);
          if (scoped.files.length !== a.files.length) throw new Error("Some selected files are outside this week or blocked.");
        }
        return processFilesNow(folder, picks, a.week, a.outputs);
      }
      const scope = a.week ? { ...plan, mode: "only" as const, week: a.week } : plan;
      if (!sourceSelection(await courseSources(id), scope, c, undefined, courseProcessing(id).excludeBookPdfs).files.length)
        throw new Error("No eligible pending files. Check list_sources.");
      return startPipeline(folder, "process", { reusePending: true, outputs: a.outputs }, { week: a.week });
    }
  }
}

// Keep large results readable in a model context, including long source lists.
// The caller can walk the complete JSON using the returned continuation offset.
export async function executeCourseTool(name: string, args: unknown) {
  const call = parseCourseCall(name, args, "full");
  const result = await execute(call);
  if (typeof result === "string") return { jobId: result };
  if (result == null) return { completed: true };
  if ((call.name === "list_handwriting" && call.args.id) || (call.name === "inspect_source" && call.args.view === "quality")) return result;
  const json = JSON.stringify(result);
  const offset = "offset" in call.args ? call.args.offset ?? 0 : 0;
  if (json.length <= 32000 && !offset) return result;
  return { offset, fragment: json.slice(offset, offset + 32000), nextOffset: offset + 32000 < json.length ? offset + 32000 : null };
}
