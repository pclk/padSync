import { InvalidJobResult, readJob } from "./ask-job";
import { parseDiagnostic } from "./diagnostics";
import { createExamNotebook, parseExam } from "./exams";
import { saveFollowUpProblem } from "./follow-ups";
import { savePractice } from "./inferred-practice";
import { saveTransferProblem } from "./transfer-practice";
import type { FolderEntity } from "./types";

const files = {
  diagnostic: "diagnostic.json",
  transfer: "transfer.json",
  followup: "follow-up.json",
  exam: "exam.json",
  practice: "practice.json",
};

export type StudyJob = { jobId: string; kind: keyof typeof files; concept: string; checkId?: string; mode?: "practice" | "timed-mock" };
export type ToolJob = StudyJob & { kind: Exclude<StudyJob["kind"], "practice"> };
const key = (id: string) => "padsync.studytools." + id;
const practiceKey = (id: string) => "padsync.practice.job." + id;

export function pendingTools(id: string): ToolJob[] {
  try { return JSON.parse(localStorage.getItem(key(id)) ?? "[]"); } catch { return []; }
}

export function pendingPractice(id: string) {
  try { return localStorage.getItem(practiceKey(id)); } catch { return null; }
}

export function addStudyJob(id: string, job: StudyJob) {
  if (job.kind === "practice") localStorage.setItem(practiceKey(id), job.jobId);
  else localStorage.setItem(key(id), JSON.stringify([...pendingTools(id), job]));
}

export function removeStudyJob(id: string, job: StudyJob) {
  if (job.kind === "practice") {
    if (pendingPractice(id) === job.jobId) localStorage.removeItem(practiceKey(id));
  } else localStorage.setItem(key(id), JSON.stringify(pendingTools(id).filter(p => p.jobId !== job.jobId)));
}

// A diagnostic stays pending until its dialog closes. For generated notebooks,
// acknowledge only after saving succeeds, so a failed write can be retried.
async function finish(course: FolderEntity, job: StudyJob) {
  // A stale UI can still hold a job a previous poll already acknowledged.
  const pending = job.kind === "practice" ? pendingPractice(course.id) === job.jobId
    : pendingTools(course.id).some(p => p.jobId === job.jobId);
  if (!pending) return;
  const result = await readJob(job.jobId, files[job.kind]);
  if (result.status === "running") return;
  const clear = () => removeStudyJob(course.id, job);
  const failed = (error: string) => {
    clear();
    return { kind: "failed" as const, error };
  };
  if (result.status === "failed") return failed(result.error);
  const { text } = result;
  if (job.kind === "diagnostic") {
    const plan = parseDiagnostic(text);
    return plan ? { kind: "diagnostic" as const, plan } : failed("The diagnostic was incomplete.");
  }
  if (job.kind === "practice") {
    const saved = await savePractice(course, text);
    clear();
    return { kind: "practice" as const, ...saved };
  }
  let notebookId: string, label: string;
  if (job.kind === "exam") {
    const paper = parseExam(text);
    if (!paper) return failed("The Mac's exam was incomplete (each question needs a solution and a scheme adding up to its marks).");
    notebookId = await createExamNotebook(course, paper, job.mode ?? "practice");
    label = paper.title;
  } else if (job.kind === "transfer") {
    notebookId = await saveTransferProblem(course, job.concept, text);
    label = job.concept + " in a new setting";
  } else {
    notebookId = (await saveFollowUpProblem(course, job.concept, job.checkId!, text)).notebookId;
    label = "Follow-up check on " + job.concept;
  }
  clear();
  return { kind: "notebook" as const, notebookId, label };
}

// A second poll can arrive while the first is still creating a notebook.
const finishing = new Map<string, ReturnType<typeof finish>>();
export function pollStudyJob(course: FolderEntity, job: StudyJob) {
  const running = finishing.get(job.jobId);
  if (running) return running;
  const task = finish(course, job).catch(error => {
    if (!(error instanceof InvalidJobResult)) throw error;
    removeStudyJob(course.id, job);
    return { kind: "failed" as const, error: error.message };
  }).finally(() => finishing.delete(job.jobId));
  finishing.set(job.jobId, task);
  return task;
}
