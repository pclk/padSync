// Command adapter for SwiftUI. Jobs use the same keys as the browser so a pending
// exercise survives closing the window or switching shell modes.
import { addStudyJob, pendingPractice, pendingTools, pollStudyJob, removeStudyJob, type StudyJob as Job } from "./study-jobs";
import { inspectCourseReadiness } from "./course-offline";
import { completeDiagnostic, requestDiagnostic } from "./diagnostics";
import { requestExam } from "./exams";
import { dueFollowUps, materializeFollowUp } from "./follow-ups";
import { startPractice } from "./inferred-practice";
import { buildMistakeWorksheet, collectCourseMistakes } from "./review-worksheet";
import {
  addItem,
  computeAutoFit,
  exportReferenceSheetPdf,
  formulaError,
  layoutSheet,
  moveItem,
  newSheet,
  removeItem,
  saveSheet,
} from "./reference-sheet";
import { updateData } from "./store";
import { courseStudy } from "./study";
import { findPracticeProblem, requestTransferProblem } from "./transfer-practice";
import type { FolderEntity } from "./types";
import { exportWorkbook, type WorkbookOptions } from "./workbook-export";

interface ToolRequest {
  op: string;
  section?: string;
  note?: string;
  checkId?: string;
  mode?: Job["mode"];
  minutes?: number;
  count?: number;
  answers?: Record<string, string>;
  picked?: string[];
  workbook?: WorkbookOptions;
  pages?: number;
  paper?: "a4" | "letter";
  orientation?: "landscape" | "portrait";
  exam?: boolean;
}
const pdfData = async (blob: Blob) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.readAsDataURL(blob);
  });
const exportsInProgress = new Map<string, AbortController>();
export function stopCourseExport(id: string) {
  exportsInProgress.get(id)?.abort();
}

export async function courseTools(folder: FolderEntity, r: ToolRequest) {
  const id = folder.id,
    c = folder.data.course!,
    op = r.op.slice(5),
    concept = r.section ?? "",
    note = r.note?.trim() ?? "";
  const sheet = c.referenceSheet ?? newSheet(id, c.code + " reference");
  const inspect = () => ({
    ...sheet,
    items: sheet.items.map((i) => ({ ...i, ...(i.kind === "figure" ? { src: undefined } : {}) })),
    overflow: layoutSheet(sheet).overflow.map((i) => i.id),
  });
  if (op === "load") {
    const offline = await inspectCourseReadiness(id, { pdfs: { has: async () => new Set(), fetch: async () => {} } });
    return {
      topics: c.concepts,
      format: c.examFormat,
      sheet: inspect(),
      pdfs: offline.missingPdfs,
      mistakes: (await collectCourseMistakes(id)).map(({ id, title, prompt }) => ({ id, title, prompt })),
      due: dueFollowUps(await courseStudy(id), Date.now())
        .filter((d) => !d.check.sectionId && !d.check.jobId)
        .map((d) => ({ id: d.check.id, concept: d.concept })),
    };
  }
  if (op === "format") {
    await updateData<FolderEntity["data"]>(id, (d) => ({
      ...d,
      course: {
        ...d.course!,
        examFormat: {
          durationMinutes: Math.max(5, r.minutes ?? 120),
          questionCount: Math.max(1, r.count ?? 6),
          permittedMaterials: note ? [{ label: "Formula sheet", kind: "formula-sheet", contentMd: note }] : [],
        },
      },
    }));
    return;
  }
  if (op === "worksheet") {
    const selected = (await collectCourseMistakes(id)).filter((m) => r.picked?.includes(m.id));
    if (!selected.length) throw new Error("Select at least one mistake.");
    return { notebookId: await buildMistakeWorksheet(folder, selected) };
  }
  if (op === "workbook" || op === "pdf") {
    const controller = new AbortController();
    exportsInProgress.set(id, controller);
    const control = { signal: controller.signal };
    try {
      const blob =
        op === "workbook"
          ? (await exportWorkbook(folder, r.workbook, undefined, control)).pdf
          : await exportReferenceSheetPdf(sheet, undefined, undefined, control);
      return { pdf: await pdfData(blob) };
    } finally {
      exportsInProgress.delete(id);
    }
  }
  if (op.startsWith("sheet")) {
    let next = sheet;
    if (op === "sheetFormat")
      next = {
        ...sheet,
        paper: r.paper ?? sheet.paper,
        orientation: r.orientation ?? sheet.orientation,
        maxPages: r.pages ?? sheet.maxPages,
      };
    if (op === "sheetFit") {
      const fit = computeAutoFit(sheet);
      if (!fit) throw new Error("Remove an item or allow more pages.");
      next = fit;
    }
    if (op === "sheetRemove") next = removeItem(sheet, concept);
    if (op === "sheetUp" || op === "sheetDown") next = moveItem(sheet, concept, op === "sheetUp" ? -1 : 1);
    if (op === "sheetText" && note) next = addItem(sheet, { kind: "text", markdown: note });
    if (op === "sheetFormula" && note) {
      const error = formulaError(note);
      if (error) throw new Error(error);
      next = addItem(sheet, { kind: "formula", latex: note });
    }
    if (op === "sheetFigure") {
      const { encodeImage } = await import("./page-images");
      const blob = await (await fetch("data:image/png;base64," + note)).blob();
      const img = await encodeImage(new File([blob], "figure.png", { type: "image/png" }));
      if (!img) throw new Error("Cannot read that image.");
      next = addItem(sheet, { kind: "figure", src: img.src, width: img.width, height: img.height, caption: concept });
    }
    await saveSheet(next);
    return;
  }
  if (op === "poll" || op === "answer" || op === "close") {
    const jobs: Job[] = pendingTools(id);
    const weak = pendingPractice(id);
    if (weak) jobs.push({ kind: "practice", jobId: weak, concept: "" });
    for (const j of jobs) {
      const clear = () => removeStudyJob(id, j);
      if (op !== "poll" && (j.kind !== "diagnostic" || j.jobId !== r.checkId)) continue;
      if (op === "close") {
        clear();
        return;
      }
      const result = await pollStudyJob(folder, j);
      if (!result) continue;
      if (result.kind === "failed") throw new Error(result.error);
      if (result.kind === "diagnostic") {
        const { plan } = result;
        if (op === "poll") return { diagnostic: plan, jobId: j.jobId, concept: j.concept };
        const completed = await completeDiagnostic(folder, j.concept, plan, r.answers ?? {}, { choose: r.section });
        if (completed.result.confidence !== "inconclusive" || r.section || completed.summary.nextExercise) clear();
        return { result: completed.result, notebookId: completed.summary.nextExercise?.notebookId };
      }
      const { notebookId } = result;
      return { notebookId, message: notebookId ? "Notebook created." : "No recurring difficulty found." };
    }
    return { pending: jobs.map((j) => j.kind + " " + j.concept) };
  }
  if (op === "practice") {
    if (!pendingPractice(id)) addStudyJob(id, { kind: "practice", jobId: await startPractice(id), concept: "" });
    return;
  }
  if (op === "own") {
    const own = await findPracticeProblem(id, concept, { examMode: r.exam });
    if (own) return own;
  }
  const kind = op === "own" ? "transfer" : op;
  let jobId: string;
  if (kind === "exam") jobId = await requestExam(id, r.mode ?? "practice");
  else if (kind === "diagnostic") jobId = await requestDiagnostic(id, concept);
  else if (kind === "transfer") jobId = await requestTransferProblem(id, concept, undefined, { examMode: r.exam });
  else if (kind === "followup" && r.checkId) jobId = await materializeFollowUp(id, concept, r.checkId);
  else throw new Error("Unknown study action.");
  addStudyJob(id, { jobId, kind, concept, mode: r.mode, checkId: r.checkId });
}
