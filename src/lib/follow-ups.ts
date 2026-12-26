import { askForJson, InvalidJobResult, type Submit } from "./ask-job";
import { CONFIRM_DAYS, DAY, FIRST_CHECK_DAYS, isActive } from "./follow-up-schedule";
import { db } from "./db";
import { courseStudy, saveStudy } from "./study";
import { createNotebook, logEvent, newEntity, putEntities } from "./store";
import type { FolderEntity, MisconceptionCheck, NotebookEntity, SectionData, StudyEntity } from "./types";

// Delayed checks on corrected misconceptions (FT-027): when one is due, a fresh problem on the same
// reasoning (never the same question again) is made a page to write on, linked to the gap. What you
// do with it is recorded: solved on your own (passed; one more check in two weeks), with a hint or
// a peek at the solution (assisted; another fresh problem in three days), or not (failed; the
// misconception is open again, and gets a new check once corrected).

export interface DueCheck { concept: string; check: MisconceptionCheck }

/** The checks due by `now`, oldest first. */
export function dueFollowUps(rows: Pick<StudyEntity, "data">[], now: number): DueCheck[] {
  return rows.flatMap((r) => (r.data.followUps ?? []).filter((c) => isActive(c) && c.dueAt <= now).map((check) => ({ concept: r.data.concept, check })))
    .sort((a, b) => a.check.dueAt - b.check.dueAt);
}

export const FOLLOW_UP_QUESTION = (gap: string, earlier: string[]) => [
  `A few days ago the student was corrected on this misconception: "${gap}".`,
  "Write ONE fresh problem that tests exactly that reasoning again, without saying what it tests: different numbers and a different surface from any earlier problem" + (earlier.length ? ` (earlier ones: ${earlier.map((e) => JSON.stringify(e.slice(0, 200))).join("; ")})` : "") + ". Give a full worked solution.",
  'Write `out/follow-up.json`: { "title", "prompt", "solution" }. Markdown, maths in LaTeX inside \\( … \\).',
].join("\n");

const OVER = "That check is over: it was recorded, or the misconception is open again.";

/** Asks the Mac for the fresh problem; the check remembers the job. */
export async function materializeFollowUp(courseId: string, concept: string, checkId: string, submit?: Submit): Promise<string> {
  const row = (await courseStudy(courseId)).find((r) => r.data.concept === concept);
  const check = row?.data.followUps?.find((c) => c.id === checkId);
  if (!check) throw new Error("That check isn't there any more.");
  if (!isActive(check)) throw new Error(OVER);
  const earlier = await Promise.all((row!.data.followUps ?? []).filter((c) => c.gapId === check.gapId && c.sectionId).map(async (c) => ((await db.entities.get(c.sectionId!))?.data as SectionData | undefined)?.blocks.map((b) => ("text" in b ? b.text : "")).join(" ") ?? ""));
  const jobId = await askForJson(courseId, FOLLOW_UP_QUESTION(check.gapText, earlier.filter(Boolean)), [], submit);
  await saveStudy(courseId, concept, (d) => {
    // The request can take long enough for a correction to be reopened on another device.
    const current = d.followUps?.find(c => c.id === checkId);
    if (!isActive(current)) throw new Error(OVER);
    current.status = "ready";
    current.jobId = jobId;
    return d;
  });
  return jobId;
}

/** Makes the fresh problem a page (in the course's "Follow-up checks" notebook) from the job's answer. */
export async function saveFollowUpProblem(course: FolderEntity, concept: string, checkId: string, json: string, now = Date.now()) {
  let raw: { title?: unknown; prompt?: unknown; solution?: unknown };
  try { raw = JSON.parse(json); } catch { throw new InvalidJobResult("The Mac's problem couldn't be read."); }
  const prompt = typeof raw?.prompt === "string" ? raw.prompt.trim() : "", solution = typeof raw?.solution === "string" ? raw.solution.trim() : "";
  if (!prompt || !solution) throw new InvalidJobResult("The Mac's problem had no question or no solution.");
  // Opened again while the Mac wrote: a page for it would test something already known to be wrong.
  if (!isActive((await courseStudy(course.id)).find((r) => r.data.concept === concept)?.data.followUps?.find((c) => c.id === checkId))) throw new InvalidJobResult(OVER);
  const title = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim().slice(0, 120) : "Follow-up check";
  const data: Omit<SectionData, "order" | "createdAt"> = { kind: "problem", title, template: "dots", minHeight: 1032, blocks: [{ type: "markdown", text: prompt }, { type: "space", size: "xl" }], solution, revealAfterAttempt: true, followUp: { courseId: course.id, concept, checkId } };
  const existing = ((await db.entities.where("kind").equals("notebook").toArray()) as NotebookEntity[]).find((n) => !n.deleted && n.data.folderId === course.id && n.data.doc === "follow-ups");
  let notebookId = existing?.id, sectionId: string;
  if (!notebookId) {
    notebookId = await createNotebook(`${course.data.name} · Follow-up checks`, [data], "Fresh problems on what you were corrected on, a few days later.", undefined, undefined, course.id);
    const nb = (await db.entities.get(notebookId)) as NotebookEntity;
    await putEntities([{ ...nb, data: { ...nb.data, doc: "follow-ups" } }]);
    sectionId = (await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).first())!.id;
  } else {
    const count = await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).count();
    const s = newEntity("section", notebookId, "", { ...data, order: count + 1, createdAt: now } as SectionData);
    await putEntities([s]);
    sectionId = s.id;
  }
  await saveStudy(course.id, concept, (d) => ({ ...d, followUps: (d.followUps ?? []).map((c) => (c.id === checkId ? { ...c, notebookId: notebookId!, sectionId, jobId: undefined } : c)) }));
  return { notebookId, sectionId };
}

export type Attempt = MisconceptionCheck["attempts"][number];

/** The check after an attempt (pure): its status, its next check, and whether the gap opens again. */
export function applyAttempt(c: MisconceptionCheck, a: Omit<Attempt, "independent" | "outcome"> & { solved: boolean }): { check: MisconceptionCheck; next: MisconceptionCheck | null; reopen: boolean } {
  const independent = a.hintsUsed === 0 && !a.revealedBeforeSubmit;
  const outcome: Attempt["outcome"] = !a.solved ? "failed" : independent ? "passed" : "assisted";
  const check = { ...c, status: outcome, attempts: [...c.attempts, { at: a.at, independent, hintsUsed: a.hintsUsed, revealedBeforeSubmit: a.revealedBeforeSubmit, outcome, ...(a.note ? { note: a.note } : {}) }] } as MisconceptionCheck;
  const again = (days: number): MisconceptionCheck => ({ id: `${c.id}-${a.at}`, gapId: c.gapId, gapText: c.gapText, correctedAt: c.correctedAt, dueAt: a.at + days * DAY, intervalDays: days, status: "scheduled", attempts: [] });
  if (outcome === "passed") return { check, next: c.intervalDays < CONFIRM_DAYS ? again(CONFIRM_DAYS) : null, reopen: false };
  if (outcome === "assisted") return { check, next: again(FIRST_CHECK_DAYS), reopen: false };
  // Failed: the misconception is open again; correcting it again schedules a new check.
  return { check, next: null, reopen: true };
}

/** Records an attempt at a check's problem on the concept's study record, once: its page may be opened again. Null when it's over or gone. */
export async function recordFollowUpAttempt(courseId: string, concept: string, checkId: string, a: Omit<Attempt, "independent" | "outcome"> & { solved: boolean }) {
  let result: ReturnType<typeof applyAttempt> | null = null;
  await saveStudy(courseId, concept, (d) => {
    const c = d.followUps?.find((x) => x.id === checkId);
    if (!isActive(c)) return d;
    result = applyAttempt(c, a);
    const r = result;
    return {
      ...d,
      followUps: [...(d.followUps ?? []).map((x) => (x.id === checkId ? r.check : x)), ...(r.next ? [r.next] : [])],
      gaps: r.reopen ? d.gaps.map((g) => (g.id === c.gapId ? { ...g, closedAt: undefined } : g)) : d.gaps,
    };
  });
  const r = result as ReturnType<typeof applyAttempt> | null;
  if (r) await logEvent(courseId, null, "follow_up_attempt", { concept, check: checkId, outcome: r.check.status, independent: r.check.attempts.at(-1)?.independent ?? false });
  return r;
}
