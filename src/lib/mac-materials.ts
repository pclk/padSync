import { automaticModels, modelSetting, modelSummary, pipelineModels, refreshPipelineModels, taskLabels, type ModelEdit } from "./course-models";
import { defaultWorkflow, roleDefaults, roles, type Workflow, type Use } from "../../bridge/course-workflow";
import { classify, MAX_FILES, sourceName, type ScannedFile } from "../../bridge/source-files";
import { checkCourseRequests, courseModels, editCourseModels, preserveCourseModels, approveReadingPlan, pendingReviews, activeCourseJobs, cancelCourseJob, courseKeys, processFilesNow, read, startPipeline, startScan, type ReadingReport, type RunRecord, writeValue } from "./course-jobs";
import { changeControls, pipelineCommand, readWorkspace } from "./pipeline-workspace";
import { reviseLesson } from "./lesson-changes";
import { needsProcessing } from "./supplementary";
import { checklistFiles, handwritingSettings, learningSettings, inLectureGroup, qualityControls, courseWeeks, defaultPlan, editPlan, estimateFiles, pickerWeeks, refusedFiles, scopeWeeks, selectedTopics, sourceSelection, type PlanEdit } from "./source-plan";
import { DEFAULT_PROCESSING, processingFor, PRESETS, type Preset } from "./course-processing";
import { db } from "./db";
import { approveConcepts, type PipelineResult } from "./pipeline";
import { liveModels, configureProcessing, processingCatalog, processingReview, type ProcessingChange } from "./mac-processing";
import { courseSources, saveScan } from "./sources";
import { courseWarnings } from "./course-warnings";
import { approveWaitingWeek, proposedTopics, startWeekTopics, weekTopicFiles, topicWeeks } from "./week-topics";
import { proposalUsage, topicEstimate, topicInputs } from "./pipeline-estimate";
import type { FolderEntity } from "./types";

type Request = ({ action: "courseRequests" } | {
  action: "importSources";
  courseId: string;
  code: string;
  imports: readonly Omit<ScannedFile, "class">[];
} | {
  courseId: string;
  action: "weekTopics" | "nativeTool" | "renderInk" | "ink" | "decideInk" | "models" | "workflow" | "approveReading" | "dismissReading" | "assign" | "sourcePlan" | "inspect" | "workspace" | "command" | "configure" | "review" | "scan" | "concepts" | "approve" | "dismiss" | "activities" | "processFiles" | "process" | "cancel" | "pages";
}) & {
  workflow?: Workflow;
  outputs?: import("../../bridge/course-workflow").RunOutputs;
  modelEdit?: ModelEdit;
  changes?: Record<string,Use>;
  edit?: PlanEdit;
  file?:string;
  fingerprint?:string;
  decision?: import("../../bridge/handwriting").InkDecision;
  stamp?:string;
  week?: number;
  /** approve: read the week again straight away, once its topics are in. */
  rewrite?: boolean;
  op?: string;
  jobId?: string;
  keep?: string[];
  note?: string;
  preset?: Preset;
  pending?: string[];
  picked?: string[];
  reprocess?: Record<string, string>;
  /** A manual run can have a narrower week or explicit picks outside the saved scope. */
  draft?: { week?: number; explicit: Record<string, string> };
  files?: Record<string, string>;
  change?: ProcessingChange;
  refreshCatalog?: boolean;
}

// Keep one job owner, including persisted proposals, follow-ups and the ink review gate.
// SwiftUI can call this without mounting a route or moving the shared web view.
const submitting = new Set<string>();
export async function macMaterials(request: Request) {
  if (request.action === "courseRequests") return checkCourseRequests();
  const { courseId, action, jobId, preset } = request;
  // The running pipeline owns its inputs and the bridge's folder job. Only add
  // new paths here, without starting a download, week assignment or processing.
  if (request.action === "importSources") {
    return db.transaction("rw", db.entities, db.events, async () => {
      const folder = await db.entities.get(courseId) as FolderEntity | undefined;
      if (!folder || folder.deleted || folder.kind !== "folder" || !request.code || folder.data.course?.code !== request.code)
        throw new Error("The course folder changed. Check the folder name and scan again.");
      const known = new Set((await courseSources(courseId)).filter(s => s.data.state !== "deleted").map(s => s.data.path));
      const files: ScannedFile[] = [];
      for (const file of request.imports) {
        const { path, sha256, size, mtime } = file;
        if (known.has(path) || !path.split("/").every(sourceName)) continue;
        if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(mtime))
          throw new Error("Invalid file details. Scan the folder again.");
        if (known.size >= MAX_FILES) throw new Error(`A course can have up to ${MAX_FILES} files. Check the folder and scan again.`);
        files.push({ path, sha256, size, mtime, class: classify(path) });
        known.add(path);
      }
      if (!files.length) return 0;
      // No coverage of other paths. Even identical content is a copy, never a move.
      const result = await saveScan(courseId, { version: 1, course: request.code, folder: request.code, found: true,
        files, complete: false, unreadableDirs: [""], skipped: [], scannedAt: Date.now() });
      return result.added.length;
    });
  }
  if (action === "nativeTool") return (await import("./mac-tools")).runTool(courseId, request.op, request.note);
  if (action === "workspace") return (await import("./mac-sources")).nativeSources({ ...request, op: request.op ?? "" });
  const edit = action !== "ink" && action !== "review" && action !== "inspect";
  if (edit && submitting.has(courseId)) throw new Error("A course action is already in progress.");
  if (edit) submitting.add(courseId);
  try {
    const keys = courseKeys(courseId);
    const job = activeCourseJobs(courseId)[0];
    if (action === "cancel") {
      if (job && job.id === jobId) await cancelCourseJob(job.id);
      return;
    }
    if (edit && job && action !== "command" && action !== "configure" && action !== "models") throw new Error("This course already has a job in progress.");
    // On first launch the native store can be ahead of the background job store.
    const lookup = async () => await db.entities.get(courseId) as FolderEntity | undefined;
    let folder = await lookup();
    if (!edit && !folder?.data.course) {
      // Trigger an immediate sync pull instead of passively waiting on the periodic timer.
      await (await import("./sync")).syncOnce().catch(() => {});
      folder = await lookup();
    }
    for (let attempt = 0; !edit && !folder?.data.course && attempt < 40; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 100));
      folder = await lookup();
    }
    const course = folder?.data.course;
    if (!folder || folder.deleted || folder.kind !== "folder" || !course?.code)
      throw new Error("This course hasn’t synced yet. Check your sign-in and retry.");
    if(action==="ink"){
      const rows=await (await import("./handwriting")).courseInk(courseId);
      const selected=read(keys.sourcePlan,defaultPlan);
      const weeks=scopeWeeks(selected,courseWeeks(course));
      return rows.filter(({data:r})=>inLectureGroup(selected,r.path??r.file) && (!weeks || weeks.includes(r.week)))
        .map(e=>({...e.data,stamp:e.hlc}));
    }
    if(action==="decideInk" && request.decision && request.stamp){
      await (await import("./handwriting")).decideInk(courseId,request.stamp,request.decision);
      return;
    }
    if (action === "command") {
      const message = request.note ?? "";
      const current = job && message.toLowerCase().startsWith("/skip") ? await readWorkspace(job.id) : null;
      const handled = await pipelineCommand(message, {
        weeks: course.concepts?.flatMap(c => c.week == null ? [] : [c.week]) ?? [],
        skip: current?.control?.skip ?? [],
        update: async patch => {
          if (!job || job.kind === "scan") throw new Error("No active pipeline for this course.");
          await changeControls(job.id,patch);
        },
        create: (n,instruction) => startPipeline(folder,"pages",{weeksToRender:[n], commentary:true, studio:{kind:`custom-${crypto.randomUUID()}`,instruction}}),
        repair: week => startPipeline(folder,"pages",{weeksToRender:[week],commentary:true}),
        revise: (week, instruction) => reviseLesson(folder, week, instruction),
      });
      if (!handled) throw new Error("Unknown pipeline command.");
      return;
    }
    const saved = read<{ jobId: string; result: PipelineResult } | null>(keys.proposal, null);
    const proposal = saved?.result.proposal;
    if (action === "processFiles") return await processFilesNow(folder, request.files ?? {}, request.week, request.outputs, { addWeekTopics: true });
    if (action === "scan") return await startScan(courseId, course.code);
    if (action === "approve" || action === "dismiss" || (action === "concepts" && request.note)) {
      if (!proposal || !saved || saved.jobId !== jobId) throw new Error("The proposal changed. Reload to review it.");
      const again = proposal.reorganised;
      if (action === "concepts") return again ? await startWeekTopics(folder, again.week, { note: request.note, previous: proposedTopics(again) })
        : await startPipeline(folder, "concepts", { note: request.note, previous: proposal.concepts });
      if (action === "approve" && again) return await approveWaitingWeek(folder, saved, !!request.rewrite);
      if (action === "approve") await approveConcepts(courseId, proposal, new Set(request.keep));
      writeValue(keys.proposal, null);
      return;
    }
    if (action === "weekTopics") {
      if (!request.week) throw new Error("Choose a week.");
      if (proposal || (await pendingReviews(courseId)).length) throw new Error("Review the pending changes first.");
      return await startWeekTopics(folder, request.week);
    }
    if (action === "concepts") {
      if (proposal) throw new Error("Review the current proposal first.");
      return await startPipeline(folder, "concepts");
    }
    const concepts = course.concepts ?? [];
    const weeks = [...new Set(concepts.flatMap(c => c.week === undefined ? [] : [c.week]))].sort((a, b) => a - b);
    const available = courseWeeks(course);
    let plan = read(keys.sourcePlan,defaultPlan);
    const refresh = (await pendingReviews(courseId)).length > 0;
    if (action === "approveReading") {
      if (refresh || proposal) throw new Error("Review pending changes first.");
      return await approveReadingPlan(folder, request.jobId ?? "", request.changes ?? {});
    }
    if (action === "dismissReading") {
      if (read<{jobId:string}|null>(keys.readingPlan,null)?.jobId !== jobId) throw new Error("Reload the latest plan.");
      writeValue(keys.readingPlan,null);
      return;
    }
    if (action === "workflow") {
      const config = request.workflow;
      if (!config || !["manual","assisted","auto"].includes(config.mode) || ![0,1,2].includes(config.rounds))
        throw new Error("Choose a planning mode and up to two supplementary rounds.");
      preserveCourseModels(courseId);
      writeValue(keys.workflow, config);
    }
    if(action==="renderInk"){
      if(refresh || proposal)throw new Error("Review previous changes first.");
      const {courseInk,waiting}=await import("./handwriting");
      const scope=scopeWeeks(plan,available);
      const target=[...new Set((await courseInk(courseId)).filter(e=>waiting(e.data) && inLectureGroup(plan,e.data.path??e.data.file) && (!scope || scope.includes(e.data.week))).map(e=>e.data.week))];
      if(!target.length)throw new Error("No edits in the selected weeks. Check your week selection.");
      return await startPipeline(folder,"pages",{applyHandwriting:true,weeksToRender:target,weekScope:target});
    }
    if (action === "activities") {
      if (proposal || refresh || read(keys.readingPlan, null)) throw new Error("Review the pending course changes first.");
      if (request.week == null) throw new Error("Choose a saved Lesson.");
      return await startPipeline(folder, "pages", { weeksToRender: [request.week], outputs: { overview: false, lesson: false, practice: true } });
    }
    if (action === "pages") {
      if (!weeks.length || refresh || proposal) throw new Error("Reload to review changes before rendering.");
      const scope = scopeWeeks(plan,available);
      const render = weeks.filter(n=>!scope || scope.includes(n));
      if (!render.length) throw new Error("No approved topics in these weeks.");
      return await startPipeline(folder, "pages", { weeksToRender: render, weekScope:scope });
    }
    let all = await courseSources(courseId);
    const picked = request.picked && new Set(request.picked);
    const selectedFiles = () => picked && all.filter(s => s.data.state !== "deleted" && picked.has(s.id));
    let selected = selectedFiles();
    if (action === "review" && picked && selected?.length !== picked.size) {
      // A scan can reach the native file table before the job owner's IndexedDB.
      // Catch up once without dropping a pick or falling back to all pending files.
      await (await import("./sync")).syncOnce().catch(() => {});
      all = await courseSources(courseId);
      selected = selectedFiles();
    }
    if (picked && selected?.length !== picked.size)
      throw new Error("The file list changed. A selected file is missing or still syncing. Retry or clear the selection.");
    if (action === "sourcePlan" && request.edit) {
      plan = editPlan(plan,request.edit,all);
      writeValue(keys.sourcePlan,plan);
    }
    const pending = all.filter(s => needsProcessing(s.data));
    let prefs = read(keys.processing, DEFAULT_PROCESSING);
    const sources = selected ?? pending;
    if (action === "assign") return await startPipeline(folder, "assign", { only: request.picked });
    if (action === "process") {
      const ids = new Set(request.pending);
      const rereads = sources.filter(s => s.data.state === "processed");
      if (!concepts.length || !sources.length || ids.size !== pending.length || pending.some(s => !ids.has(s.id)) ||
          rereads.length !== Object.keys(request.reprocess ?? {}).length ||
          rereads.some(s => request.reprocess?.[s.id] !== s.data.fingerprint))
        throw new Error("Files or topics are still syncing. Reload to review the latest list.");
      if (refresh || proposal || !preset || !Object.hasOwn(PRESETS, preset)) throw new Error("Review the pending changes first.");
      preserveCourseModels(courseId);
      writeValue(keys.processing, { ...prefs, selected: preset });
      const useAll = !rereads.length && sources.length === pending.length && read(keys.workflow, defaultWorkflow).mode !== "manual";
      return await startPipeline(folder, "process", { only: useAll ? undefined : sources.map(s => s.id), reusePending: true, outputs: request.outputs }, { addWeekTopics: true });
    }
    if (action === "inspect") {
      const row = sourceSelection(all,plan,course,request.file ? [request.file] : undefined).rows.find(r=>r.id===request.file);
      if (!row?.pdf || row.fingerprint!==request.fingerprint) throw new Error("The PDF changed. Reload the list.");
      return (await import("./inspect-pdf")).checkPdf(course.code,row.path,row.fingerprint,row.choice.pages,row.admin);
    }
    const runs = read<RunRecord[]>(keys.runs, []);
    const [catalog] = await Promise.all([processingCatalog(request.refreshCatalog),
      request.refreshCatalog || action === "models" ? refreshPipelineModels() : undefined]);
    const models = liveModels(catalog);
    if (action === "models") {
      if (!request.modelEdit) throw new Error("Choose a course model.");
      await editCourseModels(courseId, request.modelEdit, models);
    }
    if (action === "configure") {
      if (!preset || !Object.hasOwn(PRESETS, preset)) throw new Error("Unknown processing preset.");
      const change = request.change ?? {};
      if (prefs.selected !== preset || change.reset) preserveCourseModels(courseId);
      prefs = configureProcessing(prefs, preset, change, catalog);
      // Older installed Mac clients still submit a model change through the
      // preset editor. Translate it once into an independent course selection.
      if (change.pipeline) writeValue(keys.models, "pipeline");
      else if (change.account || change.effort !== undefined || change.fallback) {
        const legacy = processingFor(prefs);
        writeValue(keys.models, { ...automaticModels,
          base: legacy.model ? modelSetting(legacy.model) : {},
          fallbacks: (legacy.fallbacks ?? []).map(modelSetting) });
      }
      writeValue(keys.processing, prefs);
    }
    const {rows,files,label,candidates} = sourceSelection(all,plan,course,request.picked,processingFor(prefs).excludeBookPdfs);
    // Price the same batch as MacSourceSelection.batch and processFilesNow. Leave
    // the inspector and saved plan alone, including picks parked in other weeks.
    const draft = request.draft;
    const estimatePlan = draft?.week ? { ...plan, mode: "only" as const, week: draft.week } : plan;
    const ids = draft ? rows.filter(r => (!draft.week || r.week === draft.week) && r.reason !== "Not selected" &&
      (!r.reason || draft.explicit[r.id] === r.fingerprint)).map(r => r.id) : request.picked;
    const estimate = sourceSelection(all, estimatePlan, course, ids, false, !!draft);
    const report = read<ReadingReport|null>(keys.readingReport,null);
    const last = read<string|null>(keys.pipelineLast,null);
    const notes = read<string | null>(keys.notes, null);
    // Older bridges saved this incorrect instruction as plain text. Recover
    // only the matching, unchanged whole files from the actual reading plan.
    const legacy = " · Assign the file or its page ranges to a week. Uncertain pages:";
    const lines = last?.split("\n") ?? [];
    const retry = report?.proposal.files.filter(f=>f.use==="read" && !f.pages && all.some(s=>
      s.id===f.id && s.data.state!=="deleted" && s.data.path===f.path && s.data.fingerprint===f.fingerprint &&
      lines.some(line=>line.startsWith(s.data.name + legacy)))).map(f=>({id:f.id, fingerprint:f.fingerprint, path:f.path}));
    const route = courseModels(courseId);
    const pipeline = pipelineModels();
    const topicOptions = topicWeeks(folder, all);
    return {
      courseModels: { ...route, summary: modelSummary(route.config, models), pipelineSummary: modelSummary(pipeline, models) },
      estimateScope: draft && { label: estimate.label, ids: estimate.files.map(s => s.id) },
      ...processingReview(catalog, prefs, estimateFiles(estimate), selectedTopics(concepts,estimate.scope), runs, plan.teaching==="faithful", route.config),
      orchestration: {config:read(keys.workflow,defaultWorkflow), models,
        defaults:roles.map(id => ({id,...roleDefaults[id],label:taskLabels[id]})), pending:read(keys.readingPlan,null), report},
      inspection:{rows, runFiles: checklistFiles(all, plan, course, processingFor(prefs).excludeBookPdfs), refused:refusedFiles(all,plan,course,processingFor(prefs).excludeBookPdfs), label, ...learningSettings(plan), requireAll: !!plan.requireAll, ...handwritingSettings(plan), inkRetries:plan.inkRetries, inkBudget:plan.inkBudget, quality:qualityControls(plan), choices:plan.quality ?? {}, groups:estimate.groups, lectureGroup:plan.lectureGroup ?? 0, autoAssign:!!plan.autoAssign, candidates:candidates.length, ready:!!available.length, count:files.length, available:pickerWeeks(course,all,plan), mode:plan.mode, week:plan.week, lectures:plan.lectures},
      topics: concepts.length, weeks, topicWeeks: topicOptions, pending: pending.map(s => s.id),
      courseProposal: topicEstimate(topicInputs(course, all, route.config), runs),
      weekProposals: topicOptions.map(week => {
        const sources = weekTopicFiles(all, estimate.fileWeeks, week, plan.teaching === "faithful").map(s => s.id);
        return { week, ...topicEstimate(topicInputs(course, all, route.config, { week, sources }), runs) };
      }),
      proposal: proposal && { id: saved?.jobId, concepts: proposal.concepts, added: proposal.added, usage: proposalUsage(saved?.result.tokenUsage),
        ...(proposal.reorganised ? { week: proposal.reorganised.week, missing: proposal.reorganised.missing, weekTopics: proposal.reorganised.topics.map(t => ({ id: t.id, label: t.label, covers: t.covers,
          from: t.from.map(id => concepts.find(c => c.id === id)?.label ?? id) })) } : {}) },
      refresh, notes, warningSummary: notes ? courseWarnings(notes.split("\n")) : undefined,
      retry, last: lines.map(line=>line.includes(legacy) ? line.split(legacy)[0]+" · Some slides had no topic match." : line).join("\n") || null, scan: read(keys.scanLast, null),
    };
  } finally {
    if (edit) submitting.delete(courseId);
  }
}
