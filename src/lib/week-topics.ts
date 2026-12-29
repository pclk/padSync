import type { Reorganised } from "../../bridge/topics";
import { courseKeys, courseProcessing, processFilesNow, read, startPipeline, writeValue } from "./course-jobs";
import { db } from "./db";
import { CONCEPT_ID_RE, patchCourse, sortConcepts, type PipelineResult } from "./pipeline";
import { courseWeeks, defaultPlan, isTextbook, sourceSelection, syllabusKey } from "./source-plan";
import { fileUse } from "./supplementary";
import { courseNotebooks, courseSources } from "./sources";
import { newEntity, putEntities, logEvent } from "./store";
import { getStudy, studyId } from "./study";
import type { CardEntity, CourseConcept, CourseWeek, Entity, FolderEntity, SourceEntity, StudyData, StudyEntity } from "./types";

// One week's topics, worked out again from its files, and the week read and written again with them
// (docs/developer/10-courses-and-pipeline.md). The Mac proposes (bridge/topics.ts); nothing changes
// until you approve. Then the tree takes the new topics, and cards, dialogues and notes follow the
// old ones to the topics that took them over.

/** The files of a week, as the file list has them. A textbook isn't one: it joins every week it covers by itself. */
export async function weekFiles(folder: FolderEntity, week: number) {
  const course = folder.data.course!;
  const sources = await courseSources(folder.id);
  const plan = { ...read(courseKeys(folder.id).sourcePlan, defaultPlan), mode: "only" as const, week };
  const { fileWeeks } = sourceSelection(sources, plan, course);
  return weekTopicFiles(sources, fileWeeks, week, plan.teaching === "faithful");
}

export function weekTopicFiles(sources: SourceEntity[], fileWeeks: Record<string, number>, week: number, faithful: boolean) {
  return sources.filter((s) => s.data.state !== "deleted" && fileWeeks[s.id] === week && s.data.class !== "admin" && !s.data.supplementary && (faithful || !isTextbook(s.data)));
}

/** The weeks whose topics can be worked out: those with topics, and new ones that so far only have files. */
export function topicWeeks(folder: FolderEntity, sources: SourceEntity[]) {
  const course = folder.data.course!;
  const { fileWeeks } = sourceSelection(sources, read(courseKeys(folder.id).sourcePlan, defaultPlan), course);
  const files = sources.filter((s) => s.data.state !== "deleted" && s.data.class !== "admin" && fileUse(s.data) === "lessons").map((s) => fileWeeks[s.id]);
  return [...new Set([...courseWeeks(course), ...files.filter((n) => n > 0)])].sort((a, b) => a - b);
}

/** Asks the Mac to work out a week's topics again; `note` revises the proposal waiting for you. */
export async function startWeekTopics(folder: FolderEntity, week: number, revise: { note?: string; previous?: CourseConcept[] } = {}) {
  const own = await weekFiles(folder, week);
  if (!own.length) throw new Error(`No files are assigned to Week ${week} yet. Set a week for its slides first.`);
  return startPipeline(folder, "concepts", { reorganise: { week, sources: own.map((s) => s.id) }, ...revise });
}

/** Reads a week's files again and writes its pages again, with the topics just approved. */
export async function rereadWeek(folder: FolderEntity, week: number, outputs?: import("../../bridge/course-workflow").RunOutputs) {
  const own = await weekFiles(folder, week);
  if (!own.length) throw new Error(`No files are assigned to Week ${week} yet. Set a week for its slides first.`);
  // Files on hold, kept for reference or shut out by the preset stay out, as in any other run.
  const plan = { ...read(courseKeys(folder.id).sourcePlan, defaultPlan), mode: "only" as const, week };
  const { files, rows } = sourceSelection(await courseSources(folder.id), plan, folder.data.course!, own.map((s) => s.id),
    courseProcessing(folder.id).excludeBookPdfs, true);
  if (!files.length) throw new Error(rows.find((r) => r.reason)?.reason || `Week ${week} has no files to read.`);
  return processFilesNow(folder, Object.fromEntries(files.map((s) => [s.id, s.data.fingerprint])), week, outputs);
}

/** A proposal's topics as a tree, to send back when you ask for changes to it. */
export const proposedTopics = (r: Reorganised): CourseConcept[] => r.topics.map(({ id, label, parent }) => ({ id, label, ...(parent ? { parent } : {}), week: r.week }));

/** How you're assessed, in your words: with the course, so every device's runs know it. */
export const saveAssessment = (courseId: string, text: string) =>
  patchCourse(courseId, (c) => {
    const { assessment: _old, ...rest } = c;
    void _old;
    return text ? { ...rest, assessment: text } : rest;
  });

/** The record a topic takes over: its open questions, gaps and conversations join what is there. */
function joinStudy(to: StudyData, from: StudyData): StudyData {
  const newer = from.updatedAt > to.updatedAt;
  const add = <T extends { id: string; text: string }>(xs: T[], more: T[], letter: string) => {
    const out = [...xs];
    for (const m of more) if (!out.some((x) => x.text === m.text)) out.push({ ...m, id: out.some((x) => x.id === m.id) ? `${letter}${out.length + 1}-${m.id}` : m.id });
    return out;
  };
  return { ...from, ...to, ...(newer ? { summary: from.summary ?? to.summary, interpretation: from.interpretation ?? to.interpretation } : {}),
    questions: add(to.questions, from.questions, "q"), gaps: add(to.gaps, from.gaps, "g"),
    links: [...new Set([...(to.links ?? []), ...(from.links ?? [])])].slice(0, 20),
    conversations: [...to.conversations, ...from.conversations].slice(-30), recorded: [...new Set([...to.recorded, ...from.recorded])].slice(-300),
    // Whether you could explain it was said about a different topic.
    satisfied: undefined, updatedAt: Math.max(to.updatedAt, from.updatedAt) };
}

/** Puts a week's proposed topics in the tree, moves what rested on the old ones, and marks the week's files to be read again. */
export async function approveWeekTopics(courseId: string, proposal: { concepts: CourseConcept[]; weeks: CourseWeek[]; reorganised: Reorganised }) {
  const folder = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const course = folder?.data.course;
  if (!folder || !course) throw new Error("The course isn't here any more.");
  const { week, topics, replaced } = proposal.reorganised;
  const tree = new Map((course.concepts ?? []).map((c) => [c.id, c]));
  const next = proposal.concepts.filter((c) => CONCEPT_ID_RE.test(c.id));
  const known = new Set(next.map((c) => c.id));
  // Topics approved, or links added, while this proposal waited are not its to drop.
  if ([...tree.keys()].some((id) => !known.has(id) && !replaced[id]))
    throw new Error("The course's topics changed since this was proposed. Dismiss it and ask again.");
  const own = await weekFiles(folder, week);

  await patchCourse(courseId, (c) => {
    const heir = (id: string) => replaced[id]?.[0] ?? id;
    const notes: NonNullable<typeof c.writingNotes> = {};
    for (const [id, note] of Object.entries(c.writingNotes ?? {})) {
      const to = heir(id), had = notes[to];
      notes[to] = had ? { note: `${had.note}\n${note.note}`.slice(0, 1200), at: Math.max(had.at, note.at) } : note;
    }
    // Each old id points straight at topics that exist, through earlier reorganisations too.
    const retired = Object.fromEntries(Object.entries({ ...c.retired, ...replaced })
      .map(([id, to]) => [id, [...new Set(to.flatMap((t) => replaced[t] ?? [t]))]]));
    return { ...c, concepts: sortConcepts(next), retired, ...(c.writingNotes ? { writingNotes: notes } : {}) };
  });

  const writes: Entity[] = [];
  const nbs = new Set([courseId, ...(await courseNotebooks(courseId)).map((n) => n.id)]);
  for (const card of (await db.entities.where("kind").equals("card").toArray()) as CardEntity[]) {
    const to = !card.deleted && nbs.has(card.notebookId) && card.data.concept ? replaced[card.data.concept]?.[0] : undefined;
    if (to) writes.push({ ...card, data: { ...card.data, concept: to } });
  }
  const studies = new Map<string, StudyEntity>();
  for (const [from, [to]] of Object.entries(replaced)) {
    const old = to ? await getStudy(courseId, from) : null;
    if (!old) continue;
    const row = studies.get(to) ?? (await getStudy(courseId, to));
    studies.set(to, row ? { ...row, data: joinStudy(row.data, { ...old.data, concept: to }) }
      : newEntity<"study", StudyData>("study", courseId, "", { ...old.data, concept: to }, studyId(courseId, to)));
    writes.push({ ...old, deleted: 1 });
  }
  writes.push(...studies.values());
  for (const s of own) if (s.data.processed)
    writes.push({ ...s, data: { ...s.data, state: "changed", processed: { ...s.data.processed, stale: true } } } satisfies SourceEntity);
  await putEntities(writes);

  // Weeks the AI gave to files are kept by syllabus: the same files, the new topics.
  const key = courseKeys(courseId).sourcePlan;
  const plan = read(key, defaultPlan);
  if (plan.matches) {
    const now = (await db.entities.get(courseId)) as FolderEntity;
    if (plan.matches.syllabus === syllabusKey(course)) {
      const to = (id: string | undefined) => (id && replaced[id]?.[0]) || id;
      const files = Object.fromEntries(Object.entries(plan.matches.files).map(([id, m]) => [id, { ...m, ...(m.topic ? { topic: to(m.topic) } : {}),
        ...(m.segments ? { segments: m.segments.map((p) => ({ ...p, topic: to(p.topic)! })) } : {}) }]));
      writeValue(key, { ...plan, matches: { ...plan.matches, syllabus: syllabusKey(now.data.course!), files } });
    }
  }
  await logEvent(courseId, null, "concepts_reorganise", { week, topics: topics.length, replaced: Object.keys(replaced).length });
}

/** Approves the week's topics waiting for you; `rewrite` also reads its files again now. */
export async function approveWaitingWeek(folder: FolderEntity, saved: { result: PipelineResult }, rewrite: boolean) {
  const p = saved.result.proposal;
  if (!p?.reorganised) throw new Error("There are no week topics waiting.");
  const { week, topics } = p.reorganised;
  const keys = courseKeys(folder.id);
  await approveWeekTopics(folder.id, { ...p, reorganised: p.reorganised });
  writeValue(keys.proposal, null);
  writeValue(keys.pipelineLast, `Week ${week} has ${topics.length} topics. ${rewrite ? "Reading its files again to write its pages." : "Process its files to write its pages with them."}`);
  if (!rewrite) return;
  return rereadWeek((await db.entities.get(folder.id)) as FolderEntity, week);
}
