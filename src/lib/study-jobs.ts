import { InvalidJobResult, readJob, type Submit } from "./ask-job";
import { parseDiagnostic } from "./diagnostics";
import { createExamNotebook, parseExam } from "./exams";
import { saveFollowUpProblem } from "./follow-ups";
import { savePractice } from "./inferred-practice";
import { getStudy } from "./study";
import { practiceTarget } from "./study-file";
import { findPracticeProblem, requestTransferProblem, saveTransferProblem, type PracticePage } from "./transfer-practice";
import type { FolderEntity } from "./types";

const files = {
  diagnostic: "diagnostic.json",
  transfer: "transfer.json",
  followup: "follow-up.json",
  exam: "exam.json",
  practice: "practice.json",
};

export type StudyJob = { jobId: string; kind: keyof typeof files; concept: string; checkId?: string; /** The gap a transfer problem is written for. */ gapId?: string; mode?: "practice" | "timed-mock" };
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

/**
 * A problem on a concept, aimed at `gapId` or else the misconception noticed last. One already
 * written for that gap and not tried yet is returned to open; otherwise the Mac is asked, once while
 * it writes, and the job is kept here (null).
 */
export async function requestPractice(courseId: string, concept: string, o: { examMode?: boolean; gapId?: string; submit?: Submit } = {}): Promise<PracticePage | null> {
  const target = practiceTarget((await getStudy(courseId, concept))?.data, o.gapId);
  if (o.gapId && !target) throw new Error("That's resolved on your study record: there's nothing to practise.");
  const gapId = target?.id;
  if (gapId) {
    const page = await findPracticeProblem(courseId, concept, { gapId });
    if (page) return page;
    if (pendingTools(courseId).some((p) => p.kind === "transfer" && p.concept === concept && p.gapId === gapId)) return null;
  }
  const jobId = await requestTransferProblem(courseId, concept, o.submit, { examMode: o.examMode, gapId });
  addStudyJob(courseId, { kind: "transfer", jobId, concept, ...(gapId ? { gapId } : {}) });
  return null;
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
    notebookId = await saveTransferProblem(course, job.concept, text, job.gapId);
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
