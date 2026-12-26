import { z } from "zod";
import { askForJson, InvalidJobResult, type Submit } from "./ask-job";
import type { BundleFile } from "./context";
import { db } from "./db";
import { pageOf } from "./page-opening";
import { htmlText } from "./html-page";
import { courseNotebooks } from "./sources";
import { courseOf, courseStudy, getStudy, saveStudy } from "./study";
import { createNotebook, logEvent } from "./store";
import type { FolderEntity, SectionData, SectionEntity } from "./types";
import { SOLID, blendMastery, dialogueMastery, weekOf } from "./concept-context";
import { PRACTICE_TAG, aimedAtOpen, conceptOf, noteGap, open, practiceOver, practiceTarget } from "./study-file";

// Unfamiliar applications of familiar concepts (FT-026): after routine drills on a concept, a
// problem in a setting the student hasn't met that needs the same idea — eigenvalues after matrix
// drills, posed as a population's stability. The settings already practised and the course's own
// notation go to the Mac; the problem comes back with a hidden solution and the checkpoints that
// tell transferring the idea apart from doing the arithmetic. An attempt is assessed against them,
// and a failure to transfer is recorded on the concept's study record.

/** The settings the concept was already practised in: its pages' titles and first lines, and its study summary. */
export async function collectFamiliarContexts(courseId: string, concept: string): Promise<string[]> {
  const out = new Set<string>();
  for (const nb of await courseNotebooks(courseId)) {
    const sections = (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[];
    for (const s of sections) {
      if (s.deleted) continue;
      const about = s.data.html?.concept === concept || s.data.tags?.includes(concept) || (s.data.kind === "problem" && nb.data.title.includes(concept));
      if (!about) continue;
      const first = (s.data.html ? htmlText(s.data.html.body) : s.data.blocks.map((b) => ("text" in b ? b.text : "")).join(" ")).replace(/\s+/g, " ").trim().slice(0, 160);
      out.add(`${s.data.title ?? nb.data.title}${first ? `: ${first}` : ""}`);
    }
  }
  const study = (await courseStudy(courseId)).find((r) => r.data.concept === concept);
  if (study?.data.summary) out.add(`What the student understands: ${study.data.summary}`);
  return [...out].slice(0, 40);
}

export const TransferProblem = z.object({
  title: z.string().min(1).max(120),
  novelDomain: z.string().min(1).max(200),
  prompt: z.string().min(1).max(8000),
  solution: z.string().min(1).max(12000),
  transferCriteria: z.array(z.string().min(1).max(400)).min(2).max(6),
});
export type TransferProblem = z.infer<typeof TransferProblem>;

export const parseTransferProblem = (text: string): TransferProblem | null => {
  try { const r = TransferProblem.safeParse(JSON.parse(text)); return r.success ? r.data : null; } catch { return null; }
};

export const TRANSFER_QUESTION = (concept: string) => [
  `The student has practised concept ${concept} in the settings listed in \`familiar_contexts.json\`. \`reference.txt\` has the course's own definitions and notation.`,
  "Write ONE problem in a setting they haven't met that needs the same idea to solve (the surface changes; the reasoning doesn't). Use the course's notation; need nothing beyond the course's concepts up to this one and everyday knowledge. Give a full worked solution and 2–6 `transferCriteria`: checkpoints showing the idea was carried over (e.g. 'recognises stability depends on the dominant eigenvalue'), separate from arithmetic.",
  'Write `out/transfer.json`: { "title", "novelDomain", "prompt", "solution", "transferCriteria": [ … ] }. Maths in LaTeX inside \\( … \\).',
].join("\n");

// --- Cue broadening (docs/developer/11-studying.md, "Practice that widens") -----------------------
// What the problem writer is told besides the familiar settings: where the student stands and what
// their last attempts on this concept came to. The rules are plain instructions to the model (a
// thin harness): it decides how far to move the surface, no counters or ladders here.

export interface TransferAttempt { title: string; outcome: "full" | "partial" | "none" }

export interface TransferContext {
  concept: string;
  label?: string;
  /** Cards and dialogues blended (concept-context.ts), null when unknown. */
  mastery: number | null;
  /** The open gap this problem is for (study-file.ts practiceTarget). */
  target?: { text: string; misconception?: boolean };
  openGaps: string[];
  /** Delayed checks on corrected misconceptions (follow-ups.ts): what they test and where they stand. */
  followUps: { gap: string; status: string }[];
  /** CourseConcept.related, with labels. */
  related: { id: string; label: string }[];
  /** Its parent and the related concepts taught in earlier weeks. */
  prerequisites: { id: string; label: string }[];
  /** Earlier transfer problems on it, oldest first, with how each went. */
  attempts: TransferAttempt[];
  /** An exam is near: prefer the course's unlabeled, cross-concept past-paper style. */
  examMode?: boolean;
}

/** The writer's rules for this student now, from the context. */
export function transferRules(c: TransferContext): string[] {
  const rules: string[] = [];
  const name = c.label ? `"${c.concept}" or "${c.label}"` : `"${c.concept}"`;
  if (c.mastery !== null && c.mastery >= SOLID) {
    rules.push(`The student holds this concept (mastery ${Math.round(c.mastery * 100)}%): don't name it (${name}) or its key terms in the problem statement or title. The cue to use it must come from the situation itself.`);
  }
  if (c.target) {
    rules.push(c.target.misconception
      ? `They hold this misconception: "${c.target.text}". Write a problem on exactly that: whoever still believes it reaches a different, wrong answer, and one of the \`transferCriteria\` is the step where that shows. In the title and prompt, don't name or hint at it.`
      : `They couldn't explain this yet: "${c.target.text}". Write a problem that can't be solved without it, with one of the \`transferCriteria\` on that step.`);
  }
  const last = c.attempts[c.attempts.length - 1];
  const clean = c.attempts.length > 0 && c.attempts.slice(-2).every((a) => a.outcome === "full");
  if (last && last.outcome !== "full") {
    rules.push(`Their last transfer problem ("${last.title}") went ${last.outcome === "partial" ? "partly" : "badly"}: write an isomorphic variant on a fresh surface — the same structure and the same key warrant, a setting unlike any in familiar_contexts.json — aimed at the step they missed${c.openGaps.length ? ` (open gaps: ${c.openGaps.slice(0, 3).join("; ")})` : ""}. Don't make it harder; delayed re-checks are scheduled separately.`);
  } else if (clean && !c.target) {
    const links = [...c.related, ...c.prerequisites].filter((x, i, all) => all.findIndex((y) => y.id === x.id) === i).slice(0, 4);
    if (links.length) rules.push(`Their isolated attempts succeeded cleanly: weave in one or two of these related or earlier concepts so the problem needs them together: ${links.map((l) => `${l.id} ${l.label}`).join(", ")}.`);
  }
  if (c.examMode) rules.push("An exam is near: write it like an unlabeled past-paper question that needs several concepts, in the course's exam style and marks.");
  return rules;
}

/** TRANSFER_QUESTION with what the writer should know about the student (practice_context.json) and its rules. */
export function transferQuestion(c: TransferContext): string {
  const rules = transferRules(c);
  return [
    TRANSFER_QUESTION(c.concept),
    "`practice_context.json` says where the student stands on this concept: mastery, open gaps, follow-up checks, related and prerequisite concepts, and how their earlier transfer problems went.",
    ...(rules.length ? ["For this student now:", ...rules.map((r) => `- ${r}`)] : []),
  ].join("\n");
}

/** Where the student stands on the concept, from the records on this device. */
export async function transferContext(courseId: string, concept: string, o: { examMode?: boolean; now?: number; gapId?: string } = {}): Promise<TransferContext> {
  const course = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const concepts = course?.data.course?.concepts ?? [];
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const target = byId.get(concept);
  const rows = await courseStudy(courseId);
  const studies = new Map(rows.map((r) => [r.data.concept, r.data]));
  const me = studies.get(concept);
  const aim = practiceTarget(me, o.gapId);
  const week = weekOf(concept, byId);
  const related = (target?.related ?? []).filter((id) => byId.has(id) && id !== concept).map((id) => ({ id, label: byId.get(id)!.label }));
  const prerequisites = [
    ...(target?.parent && byId.has(target.parent) ? [target.parent] : []),
    ...(target?.related ?? []).filter((id) => { const w = weekOf(id, byId); return week !== undefined && w !== undefined && w < week; }),
  ].filter((id, i, all) => all.indexOf(id) === i && byId.has(id)).map((id) => ({ id, label: byId.get(id)!.label }));
  const attempts: (TransferAttempt & { at: number })[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    for (const sec of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) {
      if (sec.deleted || sec.data.transferMeta?.conceptId !== concept) continue;
      const ev = (await db.events.where("[sectionId+type]").equals([sec.id, "transfer_assessed"]).toArray()).sort((a, b) => a.t - b.t).pop();
      const outcome = ev?.data?.transferred;
      if (outcome === "full" || outcome === "partial" || outcome === "none") attempts.push({ title: sec.data.title ?? nb.data.title, outcome, at: ev!.t });
    }
  }
  attempts.sort((a, b) => a.at - b.at);
  return {
    concept, label: target?.label,
    mastery: blendMastery(null, dialogueMastery(me)),
    ...(aim ? { target: { text: aim.text, ...(aim.misconception ? { misconception: true } : {}) } } : {}),
    openGaps: (me?.gaps ?? []).filter((g) => !g.closedAt).map((g) => g.text),
    followUps: (me?.followUps ?? []).slice(-5).map((f) => ({ gap: f.gapText, status: f.status })),
    related, prerequisites,
    attempts: attempts.slice(-5).map(({ title, outcome }) => ({ title, outcome })),
    ...(o.examMode ? { examMode: true } : {}),
  };
}

export interface PracticePage { notebookId: string; sectionId: string; title: string }

/**
 * Corpus first (bridge/practice.ts's order, on this device): a problem page of the course about the
 * concept that hasn't been written on yet — one written for a gap that's still open first, then a
 * course tutorial or past-paper page before anything generated. With an exam near, a past-paper style
 * one (it carries marks) is preferred. A page whose gap is closed or whose delayed check is over
 * isn't offered. Null when there is none: then a problem is written for the student
 * (study-jobs.ts requestPractice). `gapId`: only a page written for that gap.
 */
export async function findPracticeProblem(courseId: string, concept: string, o: { examMode?: boolean; gapId?: string } = {}): Promise<PracticePage | null> {
  const found: (PracticePage & { marks: boolean; aimed: boolean; generated: boolean; order: number })[] = [];
  const record = (await getStudy(courseId, concept))?.data;
  for (const nb of await courseNotebooks(courseId)) {
    const sections = (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[];
    const live = sections.filter((s) => !s.deleted && s.data.kind === "problem" && conceptOf(s) === concept && !practiceOver(s.data, record) && (!o.gapId || s.data.targetGaps?.includes(o.gapId)));
    if (!live.length) continue;
    const inked = new Set(((await db.entities.where("[notebookId+kind]").equals([nb.id, "stroke"]).toArray()) as { parentId: string; deleted: number }[]).filter((x) => !x.deleted).map((x) => pageOf(x.parentId)));
    for (const s of live) {
      if (inked.has(s.id)) continue;
      found.push({ notebookId: nb.id, sectionId: s.id, title: s.data.title ?? nb.data.title, marks: typeof s.data.marks === "number", aimed: aimedAtOpen(s.data, record), generated: !!(s.data.transferMeta || s.data.followUp || s.data.tags?.includes(PRACTICE_TAG)), order: s.data.order });
    }
  }
  found.sort((a, b) => Number(b.aimed) - Number(a.aimed) || Number(a.generated) - Number(b.generated) || (o.examMode ? Number(b.marks) - Number(a.marks) : 0) || a.order - b.order || (a.sectionId < b.sectionId ? -1 : 1));
  const top = found[0];
  return top ? { notebookId: top.notebookId, sectionId: top.sectionId, title: top.title } : null;
}

export async function requestTransferProblem(courseId: string, concept: string, submit?: Submit, o: { examMode?: boolean; recall?: number | null; gapId?: string } = {}): Promise<string> {
  const familiar = await collectFamiliarContexts(courseId, concept);
  const reference = (await courseNotebooks(courseId)).length ? await referenceFor(courseId, concept) : "";
  const ctx = await transferContext(courseId, concept, o);
  // Card recall, when the caller has it, blended as everywhere else.
  if (o.recall !== undefined && o.recall !== null) ctx.mastery = blendMastery(o.recall, ctx.mastery);
  const files: BundleFile[] = [
    { path: "familiar_contexts.json", mime: "application/json", text: JSON.stringify(familiar) },
    { path: "reference.txt", mime: "text/plain", text: reference },
    { path: "practice_context.json", mime: "application/json", text: JSON.stringify(ctx, null, 1) },
  ];
  return askForJson(courseId, transferQuestion(ctx), files, submit);
}

async function referenceFor(courseId: string, concept: string) {
  const parts: string[] = [];
  for (const nb of await courseNotebooks(courseId)) {
    for (const s of (await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]) {
      if (!s.deleted && s.data.html?.concept === concept) parts.push(htmlText(s.data.html.body));
    }
  }
  return parts.join("\n\n").slice(0, 60_000);
}

/** The problem as a page: room to work, the solution and the checkpoints hidden. */
export function transferSection(concept: string, p: TransferProblem, familiar: string[]): Omit<SectionData, "order" | "createdAt"> {
  return {
    kind: "problem", title: p.title, template: "dots", minHeight: 1032,
    blocks: [{ type: "markdown", text: p.prompt }, { type: "space", size: "xl" }],
    solution: p.solution, revealAfterAttempt: true, tags: ["transfer", concept],
    transferMeta: { conceptId: concept, familiarContexts: familiar, novelDomain: p.novelDomain, transferCriteria: p.transferCriteria },
  };
}

/** `gapId`: the gap it was asked for (requestPractice), kept on the page. */
export async function saveTransferProblem(course: FolderEntity, concept: string, json: string, gapId?: string) {
  const p = parseTransferProblem(json);
  if (!p) throw new InvalidJobResult("The Mac's problem was incomplete (it needs a solution and at least two checkpoints).");
  const familiar = await collectFamiliarContexts(course.id, concept);
  return createNotebook(`${course.data.name} · ${concept} in a new setting: ${p.novelDomain}`, [{ ...transferSection(concept, p, familiar), ...(gapId ? { targetGaps: [gapId] } : {}) }], undefined, undefined, undefined, course.id);
}

// --- Assessing an attempt --------------------------------------------------------------------------

export const TransferAssessment = z.object({
  transferred: z.enum(["full", "partial", "none"]),
  criteriaResults: z.array(z.object({ criterion: z.string(), met: z.boolean(), note: z.string().default("") })).default([]),
  feedback: z.string().default(""),
  newGaps: z.array(z.string().min(1).max(300)).max(4).default([]),
  /** Ids from known_gaps.json the attempt showed again. */
  recurred: z.array(z.string()).default([]),
});
export type TransferAssessment = z.infer<typeof TransferAssessment>;

export const parseAssessment = (text: string): TransferAssessment | null => {
  try { const r = TransferAssessment.safeParse(JSON.parse(text)); return r.success ? r.data : null; } catch { return null; }
};

export const ASSESS_QUESTION = [
  "`attempt.png` is the student's handwritten attempt at the problem in `problem.md`; `solution.md` is the reference solution and `criteria.json` the checkpoints of carrying the concept over.",
  "Return exactly one result per checkpoint. Copy its text verbatim from `criteria.json` into `criterion`.",
  "Judge each checkpoint met or not. `transferred`: \"full\" if the concept was carried over (an arithmetic slip doesn't change that), \"partial\" if mapped but not followed through, \"none\" if the student never brought the concept to bear. Say which in `feedback`, separating a failure to map the setting to the concept from a calculation slip. `newGaps`: what the student showed they don't yet see (empty if none).",
  'Write `out/assessment.json`: { "transferred", "criteriaResults": [{ "criterion", "met", "note" }], "feedback", "newGaps": [] }.',
].join("\n");

/** Added when the record has open gaps: without them a known mistake comes back reworded, as a new one. */
export const KNOWN_GAPS_RULE = "`known_gaps.json` lists what the student is already known to get wrong or not see. Judge the checkpoints from the attempt alone, before you read it. A mistake that is one of these, or the reason behind one, isn't new, however you'd word it: put that gap's id in a `recurred` array in `out/assessment.json` and leave it out of `newGaps`. `newGaps` is only for a different mistake, one that would remain if these were corrected.";

/** Sends the attempt (a render of the page) with the hidden solution and checkpoints, and the concept's open gaps. */
export async function assessTransferAttempt(section: SectionEntity, attemptPngBase64: string, submit?: Submit): Promise<string> {
  const m = section.data.transferMeta;
  if (!m) throw new Error("This page isn't a transfer problem.");
  const prompt = section.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n");
  const course = await courseOf(section.notebookId);
  const known = course ? open((await getStudy(course.id, m.conceptId))?.data.gaps ?? []).map(({ id, text }) => ({ id, text })) : [];
  return askForJson(section.notebookId, known.length ? `${ASSESS_QUESTION}\n${KNOWN_GAPS_RULE}` : ASSESS_QUESTION, [
    { path: "problem.md", mime: "text/markdown", text: prompt },
    { path: "solution.md", mime: "text/markdown", text: section.data.solution ?? "" },
    { path: "criteria.json", mime: "application/json", text: JSON.stringify(m.transferCriteria) },
    { path: "attempt.png", mime: "image/png", base64: attemptPngBase64 },
    ...(known.length ? [{ path: "known_gaps.json", mime: "application/json", text: JSON.stringify(known) }] : []),
  ], submit);
}

/** A missing checkpoint cannot count as a pass, even if the overall verdict is full.
 * Match by text so a reordered list is fine, but repeating one result cannot cover another. */
export function isIncompletePass(section: SectionEntity, a: TransferAssessment): boolean {
  if (a.transferred !== "full") return false;
  const expected = section.data.transferMeta?.transferCriteria ?? [];
  if (!expected.length || a.criteriaResults.length !== expected.length) return true;
  const key = (text: string) => text.trim().replace(/\s+/g, " ");
  const remaining = new Set(expected.map(key));
  if (remaining.has("")) return true;
  for (const result of a.criteriaResults) if (!remaining.delete(key(result.criterion))) return true;
  return remaining.size > 0;
}

/**
 * Records the verdict. Carried over with every checkpoint met closes the gaps the problem was written
 * for (a misconception gets its delayed check, and Reopen in the Study tab undoes it); otherwise what
 * wasn't carried over becomes gaps on the concept (not repeated). Returns what it closed.
 */
export async function applyTransferAssessment(courseId: string, section: SectionEntity, a: TransferAssessment, now = Date.now()): Promise<string[]> {
  if (isIncompletePass(section, a)) return [];
  const concept = section.data.transferMeta!.conceptId;
  const passed = a.transferred === "full" && a.criteriaResults.every((c) => c.met);
  // An attempt closes them once: checked again after one opened again, it shows nothing new.
  const before = passed && (await db.events.where("[sectionId+type]").equals([section.id, "transfer_assessed"]).toArray()).some((e) => (e.data.resolved as unknown[] | undefined)?.length);
  let closed: string[] = [];
  await saveStudy(courseId, concept, (d) => {
    const aimed = d.gaps.filter((g) => !g.closedAt && section.data.targetGaps?.includes(g.id));
    closed = [];
    if (passed && !before) for (const g of aimed) {
      g.closedAt = now;
      closed.push(g.text);
    }
    // Missed, on a problem written for a gap that's still open or by showing one again: that gap says it already.
    const said = aimed.length > 0 || open(d.gaps).some((g) => a.recurred.includes(g.id));
    const missed = a.transferred === "full" ? [] : a.newGaps.length ? a.newGaps : said ? [] : [`Didn't carry ${concept} over to ${section.data.transferMeta!.novelDomain}`];
    for (const [i, text] of missed.entries()) noteGap(d.gaps, { text }, () => `g-tr-${now}-${i}`, now);
    return d;
  });
  await logEvent(section.notebookId, section.id, "transfer_assessed", { concept, transferred: a.transferred, met: a.criteriaResults.filter((c) => c.met).length, ...(closed.length ? { resolved: section.data.targetGaps } : {}) });
  return closed;
}
