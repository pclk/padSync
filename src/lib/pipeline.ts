import type { SourceProposal, Planning, RoleSettings, Coverage } from "../../bridge/course-workflow";
import { activitiesOnly, activityExcerptLength } from "../../bridge/course-workflow";
import type { ActivityLesson, ActivityTarget } from "../../bridge/lesson-activities";
import { weeklyPage } from "./weekly-pages";
import { roleModel } from "./course-models";
import { db } from "./db";
import { isTextbook } from "./supplementary";
import { taskModel } from "./task-models";
import type { StudyOpen } from "./for-you";
import type { HtmlPageParse } from "./html-page";
import { courseNotebooks, courseSources, retainedSection } from "./sources";
import { createNotebook, liveSections, logEvent, newEntity, pageCount, putEntities } from "./store";
import type { CourseConcept, CourseData, CourseWeek, Entity, FolderEntity, NotebookEntity, SectionData, SectionEntity, SourceClass, SourceEntity } from "./types";

// The source pipeline, padSync's side (docs/developer/10-courses-and-pipeline.md, plan §4–§9). The Mac does the work
// (bridge/pipeline.ts): padSync sends what it knows as a `pipeline` job and applies what comes back.
//
//   Propose concepts  the syllabus → a concept tree, which you approve here (stored on the course folder)
//   Process sources   new and changed files → concept-keyed pieces → the weekly Overview and
//                     Lesson pages, which go into the course's notebooks; the files are marked
//                     processed (or failed, with why)
//   Render pages      the given weeks again, from what the Mac already has
//
// A page goes into the notebook whose `doc` matches its meta padsync-doc, section by section on
// `data-concept`: a concept's section keeps its id and ink when its page changes; a concept that
// leaves the page takes its section to the orphan tray if it has ink (deleted if it hasn't); your
// own sections stay where they were among the page's.

export const CONCEPT_ID_RE = /^C\d{1,3}(\.\d{1,3}){0,3}$/;

export type PipelineStep = "concepts" | "assign" | "plan" | "process" | "pages";

/** What the Mac returns (bridge/pipeline.ts PipelineResult). */
export interface PipelineResult {
  inkReviews?: import("../../bridge/handwriting").InkReview[];
  version: 1;
  step: PipelineStep;
  course: string;
  routing?: import("../../bridge/live-routing").RunRouting;
  tokenUsage?: import("../../bridge/pipeline-tokens").PipelineUsage;
  sourcePlan?: SourceProposal;
  coverage?: Coverage;
  assignments?: import("../../bridge/week-assignment").WeekAssignment[];
  /** A lesson you asked to change (bridge/revise.ts): always reviewed before it is applied. */
  change?: "revise" | "rewrite";
  newTopics?: CourseConcept[];
  proposal?: { concepts: CourseConcept[]; weeks: CourseWeek[]; added: string[]; reorganised?: import("../../bridge/topics").Reorganised };
  processed: { id: string; fingerprint: string; parts?: string[]; units: number; dropped: number; events: number }[];
  /** The course's textbooks among its files (bridge/week-book.ts). */
  books?: { id: string; fingerprint: string }[];
  /** The run that has this result's pictures, when it isn't the one it came from (a page's revision). */
  picturesFrom?: string;
  failed: { id: string; error: string }[];
  skipped: { id: string; reason: string }[];
  pages: { doc: string; provisional?: true; week: number; kind: "overview" | "reference" | `custom-${string}`; onlySection?:string; tools?:Record<string,string>; keepPractice?:true; activityTarget?: ActivityTarget; title: string; html: string; solutions: Record<string, string>; semantic?: Record<string, import("../../bridge/page-tree").PageSemantic> }[];
  deferredWeeks: number[];
  /** Weeks rendered from an older recipe's writing, and weeks the next job writes (bridge/pipeline.ts). */
  staleWeeks?: number[];
  writeNext?: number[];
  touched: string[];
  /** Passages of changed sources that say something different now (bridge/evidence.ts, FT-030). */
  changedPassages?: import("../../bridge/evidence").ChangedPassage[];
  calendar?: { created: number; updated: number; deleted: number } | { error: string } | { off: string };
  stats?: CourseData["stats"];
  assessments?: CourseData["assessments"];
  /** What the run made and took out, and why (bridge/report.ts): read here for each source's line. */
  report?: { version: 1; sources: ({ id: string; units: number; dropped: string[]; droppedCount: number; mathsPictures: number[]; ocrPages: number; skippedPages: number })[]; weeks: unknown[] };
  warnings: string[];
}

export interface PipelineJob {
  id: string;
  status: "uploading" | "queued" | "running" | "done" | "error" | "cancelled";
  output: string;
  error: string | null;
  createdAt: string;
  resultFiles?: { path: string; text?: string }[];
}

/** The pipeline.json a job carries: the course's tree and every live source. */
export type ReadingReceipt = Pick<PipelineResult["processed"][number], "id" | "fingerprint" | "parts">;

export function pipelineRequest(course: FolderEntity, sources: SourceEntity[], step: PipelineStep, extra: import("../../bridge/ink-steps").InkOptions & import("../../bridge/course-workflow").LearningOptions & { activityLessons?: ActivityLesson[]; outputs?: import("../../bridge/course-workflow").RunOutputs; applyHandwriting?: boolean; handwriting?: import("../../bridge/handwriting").VerificationMode; inkDecisions?: import("../../bridge/handwriting").InkDecision[]; roles?: RoleSettings; escalate?: boolean; segment?: boolean; planning?: Planning; receipts?:ReadingReceipt[]; skipBooks?: string[]; routing?: PipelineResult["routing"]; studio?:import("../../bridge/studio").StudioRequest; revise?: import("../../bridge/revise").Revision; rewrite?: { textbook?: boolean }; policy?: {adaptive: boolean; instructions: string; writers: number; separateReview?: boolean; maxCalls?: number; maxTokens?: number; mechanicalModel?: string}; fallbacks?: import("./chat-ui").ModelChoice[]; only?: string[]; reusePending?: boolean; weekScope?: number[]; newTopicWeeks?: number[]; sourceWeeks?: Record<string, number>; pageRanges?: Record<string, string>; reorganise?: { week: number; sources: string[] }; weeksToRender?: number[]; note?: string; previous?: CourseConcept[]; commentary?: boolean; smallParts?: boolean; fullBooks?: boolean; quality?: import("../../bridge/course-workflow").QualitySettings; holdScans?: boolean; maxMathsPages?: number; priority?: { id: string; level: "high" | "medium" | "low" }[]; study?: Record<string, StudyOpen>; urgency?: number[]; plainFirst?: boolean; inkWeeks?: number[] } = {}) {
  const c = course.data.course!;
  // A plain-page follow-up can be queued before the first result passes review.
  // Supply its checked evidence without marking any source processed in the database.
  const {receipts, ...options} = extra;
  const ready = new Map(receipts?.map(item=>[item.id,item]));
  // A note a revision already answered is in the lesson: sent again, it would have the whole of it written again.
  const notes = activitiesOnly(extra.outputs) ? [] : Object.entries(c.writingNotes ?? {}).filter(([, v]) => !v.job);
  const version = extra.roles || extra.planning || extra.segment || step === "plan" ? 3 as const : step === "assign" || extra.weekScope || extra.pageRanges || receipts?.some(r=>r.parts) ||
    sources.some(s=>s.data.processed?.parts) ? 2 as const : 1 as const;
  return {
    version,
    course: c.code,
    step,
    concepts: c.concepts ?? [],
    weeks: c.weeks ?? [],
    // Marked supplementary, a file has no say in the topics, and what was read from it leaves the lessons.
    // The Mac still gets it for the pages, because it may turn out to be a textbook.
    sources: sources.filter((s) => !s.deleted && s.data.state !== "deleted" && !(s.data.supplementary && !isTextbook(s.data) && step !== "process" && step !== "pages" && step !== "plan")).map(({id,data}) => {
      const book = data.isBook === undefined ? {} : { book: data.isBook };
      if (data.supplementary) return { ...book, id, path: data.path, name: data.name, fingerprint: data.fingerprint, class: data.class as SourceClass, state: "new" as const, modifiedAt: data.modifiedAt };
      const receipt = ready.get(id);
      const checked = receipt?.fingerprint === data.fingerprint ? receipt : undefined;
      // Topics changed since it was read: a new reading replaces its saved page ranges.
      const reread = !checked && data.processed?.stale && extra.only?.includes(id);
      const previous = checked ?? (reread ? { ...data.processed!, parts: undefined } : data.processed);
      return {
        id, ...book, ...(extra.planning ? {size:data.size} : {}), path: data.path, name: data.name, fingerprint: data.fingerprint, class: data.class as SourceClass,
        ...(previous?.parts ? { readParts: previous.parts } : {}),
        state: checked ? "processed" as const : data.state, modifiedAt: data.modifiedAt,
        ...(previous ? { processed: previous.fingerprint } : {}),
      };
    }),
    // What students still found hard in a section, for the Mac to write it again with (plan 4.1).
    ...(step !== "assign" && notes.length ? { notes: Object.fromEntries(notes.map(([k, v]) => [k, v.note])) } : {}),
    ...(c.discarded?.length ? { discarded: c.discarded } : {}),
    ...(c.retired && Object.keys(c.retired).length ? { retired: c.retired } : {}),
    ...(c.assessment ? { assessment: c.assessment } : {}),
    ...options,
    // This app puts a page's pictures back itself, so the Mac never has to leave any out.
    pictures: true,
  };
}

const QUESTIONS: Record<PipelineStep, string> = {
  concepts: "Propose the concept tree",
  assign: "Assign source weeks",
  plan: "Plan source reading",
  process: "Process new and changed sources",
  pages: "Update page layout",
};

export function pipelineJobBody(course: FolderEntity, sources: SourceEntity[], step: PipelineStep, extra: Parameters<typeof pipelineRequest>[3] = {}, options: Record<string, unknown> = {}, model = taskModel("pipeline")) {
  const body = pipelineRequest(course, sources, step, extra);
  // Show the initial role on the queue. The bridge resolves enabled logins and
  // fallbacks against its live catalog separately for every task.
  const first = step === "assign" ? "reader" : step === "pages" ? "writer"
    : step === "process" && !extra.planning ? "reader" : "planner";
  const lead = extra.roles ? roleModel(first, extra.roles[first]) : model;
  return {
    kind: "pipeline", notebookId: course.id, agent: lead.agent, options: { ...lead.options, ...options, pipelineStep: step },
    question: activitiesOnly(extra.outputs) ? `Update Week ${extra.weeksToRender?.[0]} Activities for ${body.course}` : extra.revise || extra.rewrite ? `${extra.revise ? "Revise" : "Rewrite"} the Week ${extra.weeksToRender?.[0]} lesson for ${body.course}` : `${QUESTIONS[step]} for ${body.course}${body.weekScope ? " · Week " + body.weekScope.join(", ") : ""}`,
    files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify(body) }],
  };
}

/** Queues a pipeline job for the Mac; returns its id. */
export async function requestPipeline(course: FolderEntity, step: PipelineStep, extra: Parameters<typeof pipelineRequest>[3] = {}, options: Record<string, unknown> = {}, model = taskModel("pipeline"), snapshot?: SourceEntity[]): Promise<string> {
  const sources = snapshot ?? await courseSources(course.id);
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(pipelineJobBody(course, sources, step, extra, options, model)),
  });
  const r = (await res.json().catch(() => ({}))) as { job?: { id: string }; error?: string };
  if (!res.ok || !r.job) throw new Error(r.error ?? `Couldn't ask the Mac (HTTP ${res.status}).`);
  return r.job.id;
}

export async function getPipelineJob(id: string): Promise<PipelineJob> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return ((await res.json()) as { job: PipelineJob }).job;
}

export function parseResult(job: Pick<PipelineJob, "resultFiles">): PipelineResult | null {
  const text = job.resultFiles?.find((f) => f.path === "result.json")?.text;
  if (!text) return null;
  try {
    const r = JSON.parse(text) as PipelineResult;
    return r?.version === 1 && Array.isArray(r.pages) ? r : null;
  } catch {
    return null;
  }
}

// ── The concept tree ─────────────────────────────────────────────────────────────────────────

export async function patchCourse(courseId: string, patch: (c: CourseData) => CourseData) {
  const row = (await db.entities.get(courseId)) as FolderEntity | undefined;
  if (!row?.data.course) return;
  await putEntities([{ ...row, data: { ...row.data, course: patch(row.data.course) } }]);
}

/** Approves a proposed tree. Concepts already approved can't change or go (their ids are in use). */
export async function approveConcepts(courseId: string, proposal: { concepts: CourseConcept[]; weeks: CourseWeek[] }, keep?: Set<string>) {
  await patchCourse(courseId, (c) => {
    const have = new Map((c.concepts ?? []).map((x) => [x.id, x]));
    const ids = new Set(have.keys());
    for (const x of proposal.concepts) if (!have.has(x.id) && CONCEPT_ID_RE.test(x.id) && (!keep || keep.has(x.id))) ids.add(x.id);
    const byId = new Map([...proposal.concepts.map((x) => [x.id, x] as const), ...have]);
    // A concept left out takes its new children with it.
    const concepts = [...ids].map((id) => byId.get(id)!).filter((x) => have.has(x.id) || !x.parent || ids.has(x.parent));
    const weeks = new Map((c.weeks ?? []).map((w) => [w.n, w]));
    for (const w of proposal.weeks) if (!weeks.has(w.n)) weeks.set(w.n, w);
    return { ...c, concepts: sortConcepts(concepts), weeks: [...weeks.values()].sort((a, b) => a.n - b.n) };
  });
  await logEvent(courseId, null, "concepts_approve", { concepts: proposal.concepts.length });
}

export function sortConcepts<T extends { id: string }>(list: T[]) {
  const key = (id: string) => id.slice(1).split(".").map(Number);
  return [...list].sort((a, b) => {
    const x = key(a.id);
    const y = key(b.id);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === undefined) return -1;
      if (y[i] === undefined) return 1;
      if (x[i] !== y[i]) return x[i] - y[i];
    }
    return 0;
  });
}

// ── Links between concepts ───────────────────────────────────────────────────────────────────

const linkKey = (a: string, b: string) => (a < b ? `${a}>${b}` : `${b}>${a}`);

/**
 * Connections the dialogues keep making (each study record's `links`, lib/study.ts) that aren't in
 * the tree yet: the more records that make one, the higher it comes. Parents and children are
 * already linked by the tree, so they're left out.
 */
export function suggestedLinks(course: CourseData, rows: { data: { concept: string; links?: string[] } }[]) {
  const byId = new Map((course.concepts ?? []).map((c) => [c.id, c]));
  const have = new Set<string>();
  for (const c of byId.values()) {
    for (const r of c.related ?? []) have.add(linkKey(c.id, r));
    if (c.parent) have.add(linkKey(c.id, c.parent));
  }
  for (const k of course.linksDismissed ?? []) have.add(k);
  const count = new Map<string, { from: string; to: string; count: number }>();
  for (const r of rows) {
    for (const to of r.data.links ?? []) {
      const from = r.data.concept;
      if (from === to || !byId.has(from) || !byId.has(to) || have.has(linkKey(from, to))) continue;
      const k = linkKey(from, to);
      const s = count.get(k) ?? { from, to, count: 0 };
      s.count++;
      count.set(k, s);
    }
  }
  return [...count.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from, undefined, { numeric: true }));
}

/** Adds a link (on `from`); the pages show it on both concepts (bridge/pages.ts relatedTo). */
export async function approveLink(courseId: string, from: string, to: string) {
  await patchCourse(courseId, (c) => ({
    ...c,
    concepts: (c.concepts ?? []).map((x) => (x.id === from ? { ...x, related: [...new Set([...(x.related ?? []), to])] } : x)),
  }));
}

export async function dismissLink(courseId: string, from: string, to: string) {
  await patchCourse(courseId, (c) => ({ ...c, linksDismissed: [...new Set([...(c.linksDismissed ?? []), linkKey(from, to)])].slice(-500) }));
}

/** How deep a concept sits (C5 is 0, C5.1 is 1), for indenting. */
export const conceptDepth = (c: CourseConcept, byId: Map<string, CourseConcept>) => {
  let d = 0;
  for (let p = c.parent, seen = new Set<string>(); p && byId.has(p) && !seen.has(p); p = byId.get(p)!.parent) {
    seen.add(p);
    d++;
  }
  return d;
};

// ── Applying a result ────────────────────────────────────────────────────────────────────────

const INK = ["stroke", "textbox", "image"] as const;

/** The course's weeks whose generated pages have ink (plan 3.2: their printed side changes once, not twice). */
export async function weeksWithInk(courseId: string): Promise<number[]> {
  const out = new Set<number>();
  for (const nb of await courseNotebooks(courseId)) {
    const m = /\/w(\d+)\/(?:reference|overview)$/.exec(nb.data.doc ?? "");
    if (!m || out.has(Number(m[1]))) continue;
    const sections = ((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[]).filter(retainedSection);
    for (const s of sections) if (await inkCount(s.id)) { out.add(Number(m[1])); break; }
  }
  return [...out].sort((a, b) => a - b);
}

const inkCount = (sectionId: string) => pageCount(sectionId, INK);

/** The sources a section's page quotes (its data-source attributes). */
function quotedSources(body: string) {
  const tpl = document.createElement("template");
  tpl.innerHTML = body;
  return [...new Set([...tpl.content.querySelectorAll("[data-source]")].map((el) => el.getAttribute("data-source")!).filter(Boolean))];
}

export interface PageChange {
  notebookId: string;
  title: string;
  created: boolean;
  added: number;
  updated: number;
  /** Sections where only the For-you block changed (plan 2.3): applied without a preview. */
  personal?: number;
  orphaned: number;
  removed: number;
}

/** What one page's sections become (FT-022's preview): added, updated (the pad and its ink stay),
 *  to the orphan tray (it has ink or notes), or removed (nothing on it). */
export interface SectionPlan { concept: string; title: string; sectionId?: string; action: "add" | "update" | "personal" | "unchanged" | "orphan" | "delete"; ink: number }

/** A section's page without its For-you block (bridge/pages.ts forYouBlock, `data-personal`). */
export const withoutPersonal = (body: string | undefined) => (body ?? "").replace(/<aside\b[^>]*\bdata-personal\b[^>]*>[\s\S]*?<\/aside>/g, "");

/** Ground independent Activities in the published page, even after the Mac's source cache
 * has been cleared. Never include the learner's pad, feedback, solution or previous tool. */
export async function activityLessons(courseId: string, weeks?: number[]): Promise<ActivityLesson[]> {
  const { htmlText } = await import("./html-page");
  const lessons: ActivityLesson[] = [];
  for (const { id, data: { doc } } of await courseNotebooks(courseId)) {
    const page = weeklyPage(doc);
    if (!doc || page?.kind !== "reference" || (weeks && !weeks.includes(page.week))) continue;
    const rows = (await liveSections(id)).filter(row => row.data.html?.concept);
    const excerpt = activityExcerptLength(rows.length);
    const sections: ActivityLesson["sections"] = [];
    for (const row of rows) {
      const side = row.data.html;
      if (!side?.concept) continue;
      const tpl = document.createElement("template");
      tpl.innerHTML = withoutPersonal(side.body);
      tpl.content.querySelectorAll(".solution, [data-solution], [data-personal]").forEach(el => el.remove());
      const text = htmlText(tpl.innerHTML).slice(0, excerpt);
      if (text) sections.push({ id: row.id, hlc: row.hlc, concept: side.concept, text, hasActivity: !!side.tool });
    }
    if (sections.length) lessons.push({ doc, week: page.week, sections });
  }
  return lessons;
}

/** Two versions of a section's data differ only in the For-you block: nothing printed above it moves. */
export function onlyPersonal(a: SectionData, b: SectionData) {
  if (!a.html || !b.html || a.html.body === b.html.body) return false;
  const strip = (d: SectionData) => JSON.stringify({ ...d, order: 0, html: { ...d.html, body: withoutPersonal(d.html!.body), semantic: undefined } });
  return strip(a) === strip(b);
}

/** One page's planned change: the rows it writes (or the notebook it makes), computed without writing. */
export interface PagePlan {
  doc: string;
  title: string;
  change: PageChange;
  activityOnly?: true;
  sections: SectionPlan[];
  writes: Entity[];
  /** No notebook yet for this page: the sections it's made with. */
  create?: { sections: Omit<SectionData, "order" | "createdAt">[] };
}

/** One rendered page against its notebook, read only: made the first time, matched by concept after that.
 *  `jobId`: the run that has its pictures, put back in here so the notebook holds them itself. */
export async function planPage(courseId: string, page: PipelineResult["pages"][number], now = Date.now(), jobId?: string): Promise<PagePlan | null> {
  if (page.activityTarget) {
    const target = page.activityTarget;
    const sections = "sections" in target ? target.sections : [{ ...target, concept: page.onlySection }];
    const nb = (await courseNotebooks(courseId)).find(n => n.data.doc === page.doc);
    const saved = weeklyPage(page.doc);
    const stale = "The Lesson changed. Start Activities again from the saved Lesson.";
    if (!nb || page.kind !== "reference" || saved?.kind !== "reference" || saved.week !== page.week ||
        !sections.length || sections.length !== Object.keys(page.tools ?? {}).length ||
        new Set(sections.map(s => s.concept)).size !== sections.length) throw new Error(stale);
    // Validate the complete proposal before writing any part of it. A newer section must
    // invalidate the review even if all of the other activities are still applicable.
    const rows = await db.entities.bulkGet(sections.map(s => s.id)) as (SectionEntity | undefined)[];
    const plan: PagePlan = { doc: page.doc, title: page.title, activityOnly: true, writes: [], sections: [],
      change: { notebookId: nb.id, title: page.title, created: false, added: 0, updated: sections.length, orphaned: 0, removed: 0 } };
    for (const [i, { concept, hlc }] of sections.entries()) {
      const old = rows[i];
      const tool = concept && page.tools?.[concept];
      if (!concept || typeof tool !== "string" || !tool.trim() || old?.kind !== "section" || old.notebookId !== nb.id ||
          old.deleted || old.data.orphaned || old.hlc !== hlc || old.data.html?.concept !== concept) throw new Error(stale);
      plan.writes.push({ ...old, data: { ...old.data, html: { ...old.data.html, tool } } });
      plan.sections.push({ concept, title: old.data.title ?? concept, sectionId: old.id, action: "update", ink: 0 });
    }
    return plan;
  }
  let parsed = { sections: [] as HtmlPageParse["sections"] };
  if (page.html.includes("data-concept")) {
    const { parseHtmlPage, MAX_COURSE_PAGE_CHARS } = await import("./html-page");
    const { hasRunPictures, withPictures } = await import("./run-pictures");
    if (hasRunPictures(page.html) && !jobId) throw new Error("This page came without the run that has its pictures. Render the week again.");
    parsed = parseHtmlPage(jobId ? await withPictures(jobId, page.html) : page.html, page.title, MAX_COURSE_PAGE_CHARS);
  }
  // The original tree covers the entire concept. When the sync size limit
  // splits it, let every part use its own HTML text, including the first.
  const split = new Set(parsed.sections.flatMap(s => {
    const id = s.html?.concept;
    return id?.endsWith("~2") ? [id.slice(0,-2)] : [];
  }));
  const fresh = parsed.sections
    .filter((s) => s.html?.concept)
    .map((s) => ({
      ...s,
      // What the HTML was made from (plan 4.7), so the AI and the app read the pieces, not the markup.
      html: {
        ...s.html!,
        ...(!split.has(s.html!.concept!) && page.semantic?.[s.html!.concept!] ? { semantic: page.semantic[s.html!.concept!] } : {}),
        ...(Object.hasOwn(page.tools ?? {}, s.html!.concept!) ? { tool: page.tools![s.html!.concept!] } : {}),
      },
      sources: quotedSources(s.html!.body).map((id) => ({ attachmentId: id })),
      ...(page.solutions[s.html!.concept!] ? { solution: page.solutions[s.html!.concept!] } : {}),
    }));
  const nb = (await courseNotebooks(courseId)).find((n) => n.data.doc === page.doc);
  if (page.onlySection) {
    const concept = page.onlySection;
    if (!nb || fresh.length!==1 || fresh[0].html!.concept!==concept) throw new Error("This section needs a published notebook. Refresh the page before retrying.");
    const old = ((await db.entities.where("[notebookId+kind]").equals([nb.id,"section"]).toArray()) as SectionEntity[]).find(s=>!s.deleted && !s.data.orphaned && s.data.html?.concept===concept);
    if(!old) throw new Error("The original section has moved. Reload the notebook before retrying.");
    const f = fresh[0];
    const data = {...old.data, title:f.title, html:{...f.html!,width:old.data.html?.width},sources:f.sources};
    return {doc:page.doc,title:nb.data.title,writes:[{...old,data}],
      sections:[{concept,title:f.title ?? concept,sectionId:old.id,action:"update",ink:await inkCount(old.id)}],
      change:{notebookId:nb.id,title:nb.data.title,created:false,added:0,updated:1,orphaned:0,removed:0}};
  }
  if (!nb) {
    if (!fresh.length) return null;
    return {
      doc: page.doc, title: page.title, writes: [], create: { sections: fresh },
      change: { notebookId: "", title: page.title, created: true, added: fresh.length, updated: 0, orphaned: 0, removed: 0 },
      sections: fresh.map((f) => ({ concept: f.html!.concept!, title: f.title ?? f.html!.concept!, action: "add" as const, ink: 0 })),
    };
  }

  const all = ((await db.entities.where("[notebookId+kind]").equals([nb.id, "section"]).toArray()) as SectionEntity[])
    .filter(retainedSection)
    .sort((a, b) => a.data.order - b.data.order);
  const change: PageChange = { notebookId: nb.id, title: page.title, created: false, added: 0, updated: 0, orphaned: 0, removed: 0 };
  const sections: SectionPlan[] = [];
  const isPage = (s: SectionEntity) => !!s.data.html?.concept;
  const byConcept = new Map<string, SectionEntity>();
  for (const s of all) {
    const concept = s.data.html?.concept;
    if (!concept) continue;
    const prior = byConcept.get(concept);
    if (!prior || (prior.data.orphaned && !s.data.orphaned)) byConcept.set(concept, s);
  }
  // Your own sections ride along with the page section above them (or stay at the top).
  const followers = new Map<string, SectionEntity[]>();
  const top: SectionEntity[] = [];
  let anchor: string | null = null;
  for (const s of all) {
    if (s.data.orphaned) continue;
    if (isPage(s)) anchor = s.id;
    else if (anchor) followers.set(anchor, [...(followers.get(anchor) ?? []), s]);
    else top.push(s);
  }

  const order: SectionEntity[] = [...top];
  const writes: Entity[] = [];
  const wanted = new Set<string>();
  for (const f of fresh) {
    const concept = f.html!.concept!;
    wanted.add(concept);
    const old = byConcept.get(concept);
    if (!old) {
      const s = newEntity<"section", SectionData>("section", nb.id, "", { ...f, order: 0, createdAt: now });
      order.push(s);
      change.added++;
      sections.push({ concept, title: f.title ?? concept, sectionId: s.id, action: "add", ink: 0 });
      continue;
    }
    const { orphaned: _was, ...keep } = old.data;
    void _was;
    // The pad stays yours: only the page side, its title, sources and solution are the page's.
    const data: SectionData = { ...keep, title: f.title, html: { ...f.html!, ...(old.data.html?.width && !f.html!.width ? { width: old.data.html.width } : {}) }, sources: f.sources, solution: f.solution };
    // Skipping practice leaves the existing exercise in place on a retained concept.
    if (page.keepPractice && old.data.html?.tool && data.html && !data.html.tool)
      data.html.tool = old.data.html.tool;
    // The semantics alone arriving or changing (an older section getting its tree, plan 4.7) is
    // written without a preview: nothing printed moves.
    const printed = (d: SectionData) => JSON.stringify({ ...d, order: 0, ...(d.html ? { html: { ...d.html, semantic: undefined } } : {}) });
    const ink = await inkCount(old.id);
    // Reintroducing an empty concept is still an addition in the preview. Reuse
    // its id even here, in case the first stroke hasn't reached us yet.
    const added = !!old.deleted && !ink;
    const changed = printed(old.data) !== printed(data);
    const personal = changed && onlyPersonal(old.data, data);
    if (added) change.added++;
    else if (personal) change.personal = (change.personal ?? 0) + 1;
    else if (changed) change.updated++;
    sections.push({ concept, title: f.title ?? concept, sectionId: old.id, action: added ? "add" : personal ? "personal" : changed ? "update" : "unchanged", ink });
    order.push({ ...old, deleted: 0, data });
    order.push(...(followers.get(old.id) ?? []));
  }
  // Concepts no longer on the page.
  for (const s of all) {
    if (!isPage(s) || wanted.has(s.data.html!.concept!) || byConcept.get(s.data.html!.concept!) !== s || s.data.orphaned) continue;
    const ink = await inkCount(s.id);
    // The last sync may predate the first annotation. Keep the concept's identity
    // on the tombstone so either the tray or a later refresh can recover it.
    const orphaned = { sourceId: "", sourceName: `${page.title} (the concept left the page)`, at: now };
    const annotated = ink > 0 || s.data.blocks.length > 0;
    writes.push({ ...s, deleted: annotated ? 0 : 1, data: { ...s.data, orphaned } });
    if (annotated) {
      change.orphaned++;
      sections.push({ concept: s.data.html!.concept!, title: s.data.title ?? s.data.html!.concept!, sectionId: s.id, action: "orphan", ink });
    } else {
      change.removed++;
      sections.push({ concept: s.data.html!.concept!, title: s.data.title ?? s.data.html!.concept!, sectionId: s.id, action: "delete", ink: 0 });
    }
    // Its followers go to the end, in their order.
    order.push(...(followers.get(s.id) ?? []));
  }
  order.forEach((s, i) => {
    const before = all.find((x) => x.id === s.id);
    const next = { ...s, data: { ...s.data, order: i + 1 } };
    if (!before || JSON.stringify(before.data) !== JSON.stringify(next.data)) writes.push(next);
  });
  if (nb.data.title !== page.title) writes.push({ ...nb, data: { ...nb.data, title: page.title } });
  return { doc: page.doc, title: page.title, change, sections, writes };
}

/** Writes a page's plan: the notebook made, or exactly the planned rows. */
export async function writePagePlan(courseId: string, plan: PagePlan): Promise<PageChange> {
  if (plan.create) {
    const id = await createNotebook(plan.title, plan.create.sections, undefined, undefined, undefined, courseId);
    const row = (await db.entities.get(id)) as NotebookEntity;
    await putEntities([{ ...row, data: { ...row.data, doc: plan.doc } }]);
    return { ...plan.change, notebookId: id };
  }
  await putEntities(plan.writes);
  return plan.change;
}

/** One rendered page into its notebook: made the first time, matched by concept after that. */
export async function applyPage(courseId: string, page: PipelineResult["pages"][number], now = Date.now()): Promise<PageChange | null> {
  const plan = await planPage(courseId, page, now);
  return plan ? writePagePlan(courseId, plan) : null;
}

export interface ApplySummary {
  processed: number;
  failed: number;
  pages: PageChange[];
  alreadyApplied: boolean;
}

/** Applies a finished job's result: pages into notebooks, sources marked. Safe to call twice. */
export async function applyResult(courseId: string, jobId: string, r: PipelineResult, now = Date.now()): Promise<ApplySummary> {
  const { planCourseRefresh, applyCourseRefresh } = await import("./course-refresh");
  return applyCourseRefresh(await planCourseRefresh(courseId, jobId, r, now), r, now);
}

/** "3 processed, 1 failed · Week 5 Lesson: 2 new, 4 updated, 1 to the orphan tray". */
export function applySummary(a: ApplySummary, r: PipelineResult) {
  if (a.alreadyApplied) return "Already applied.";
  const parts = [
    a.processed && `${a.processed} processed`,
    a.failed && `${a.failed} failed`,
    r.skipped.length && `${r.skipped.length} skipped`,
  ].filter(Boolean).join(", ");
  const pages = a.pages.map((p) => `${p.title.replace(/^.*? · /, "")}: ${p.created ? "new" : [p.added && `${p.added} new`, p.updated && `${p.updated} updated`, p.personal && `For you on ${p.personal}`, p.orphaned && `${p.orphaned} to the orphan tray`, p.removed && `${p.removed} removed`].filter(Boolean).join(", ") || "unchanged"}`);
  const cal = r.calendar && ("created" in r.calendar ? (r.calendar.created + r.calendar.updated + r.calendar.deleted ? `calendar: ${r.calendar.created} added, ${r.calendar.updated} moved, ${r.calendar.deleted} removed` : "") : "error" in r.calendar ? `calendar failed: ${r.calendar.error}` : "");
  return [parts, ...pages, cal].filter(Boolean).join(" · ") || "Nothing changed.";
}
