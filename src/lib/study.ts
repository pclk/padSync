import { db } from "./db";
import { taskModel } from "./task-models";
import { newEntity, putEntities } from "./store";
import type { BundleFile } from "./context";
import { onShelf } from "./reading";
import { STUDY_PHASES, conceptOf, emptyStudy, noteGap, open, phaseOf, reopenGap, sameWords, studyFile, type StudyExtras } from "./study-file";
import type { FolderEntity, NotebookEntity, SectionEntity, StudyData, StudyEntity, StudyPhase } from "./types";
import { reconcileFollowUps } from "./follow-up-schedule";

// The study record (plan §7–§8, docs/developer/11-studying.md): what you've said about each concept of a course.
// One `study` row per course concept: your Survey questions (open until answered in dialogue), the
// gaps and misconceptions the AI noticed (open until resolved), whether you and the AI are
// satisfied, the explanation that clicked, and a short note of what you understand.
//
// - Every chat and dialogue turn about a concept's section gets the record and the phase's way of
//   talking as study.md (studyContext): Survey (Overview) guides and doesn't answer yet; Recite
//   (Reference) is a naive student who asks "why?"; Review (the Reference's last section) examines.
// - After a conversation goes quiet, the device that sent it asks the Mac to read the new turns and
//   say what changed (a short `ask` job, recordJob); code applies the change (applyUpdate). The AI
//   never edits the record directly, and nothing is removed: questions and gaps are closed, not deleted.


export const studyId = (courseId: string, concept: string) => `study-${courseId}-${concept}`.slice(0, 100);

/** The course folder a notebook is in (directly or deeper), or null. A book on the shelf has none. */
export async function courseOf(notebookId: string): Promise<FolderEntity | null> {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
  if (onShelf(nb?.data)) return null;
  for (let id = nb?.data.folderId, seen = new Set<string>(); id && !seen.has(id); ) {
    seen.add(id);
    const f = (await db.entities.get(id)) as FolderEntity | undefined;
    if (!f || f.deleted || f.kind !== "folder") return null;
    if (f.data.course) return f;
    id = f.data.folderId;
  }
  return null;
}



export async function getStudy(courseId: string, concept: string): Promise<StudyEntity | null> {
  const row = (await db.entities.get(studyId(courseId, concept))) as StudyEntity | undefined;
  return row && !row.deleted ? row : null;
}

export async function courseStudy(courseId: string): Promise<StudyEntity[]> {
  return ((await db.entities.where("[notebookId+kind]").equals([courseId, "study"]).toArray()) as StudyEntity[]).filter((r) => !r.deleted);
}

export async function saveStudy(courseId: string, concept: string, patch: (d: StudyData) => StudyData) {
  const row = await getStudy(courseId, concept);
  const base = row ?? newEntity<"study", StudyData>("study", courseId, "", emptyStudy(concept), studyId(courseId, concept));
  const now = Date.now();
  // A misconception just corrected gets its delayed check; one reopened, its check dismissed (FT-027).
  const data = reconcileFollowUps(row ? row.data : null, patch(structuredClone(base.data)), now);
  await putEntities([{ ...base, data: { ...data, updatedAt: now } }]);
}


/** The course's card recall by concept (priority.ts mastery), kept a minute: every turn reads it. */
const recallCache = new Map<string, { at: number; recall: Promise<Record<string, number>> }>();
const RECALL_TTL_MS = 60_000;

async function courseRecall(course: FolderEntity, now = Date.now()): Promise<Record<string, number>> {
  const hit = recallCache.get(course.id);
  if (hit && now - hit.at < RECALL_TTL_MS) return hit.recall;
  const recall = (async () => {
    if (!course.data.course?.concepts?.length) return {};
    // Imported here: priority.ts and cards.ts load the scheduler, which a plain record doesn't need.
    const [{ mastery }, { cardStates, liveCards }, { courseNotebooks }] = await Promise.all([import("./priority"), import("./cards"), import("./sources")]);
    const nbs = new Set([course.id, ...(await courseNotebooks(course.id)).map((n) => n.id)]);
    const cards = (await liveCards()).filter((c) => nbs.has(c.notebookId));
    if (!cards.length) return {};
    const m = await mastery(course.data.course, cards, await cardStates(), now);
    return Object.fromEntries([...m].map(([id, v]) => [id, v.mastery]));
  })();
  recallCache.set(course.id, { at: now, recall });
  recall.catch(() => recallCache.delete(course.id));
  return recall;
}

/** What study.md's Concept Context reads besides the record: the course's records and its card recall. */
export async function studyExtras(course: FolderEntity): Promise<StudyExtras> {
  const [rows, recall] = await Promise.all([courseStudy(course.id), courseRecall(course).catch(() => ({}))]);
  return { studies: rows.map((r) => r.data), recall };
}

/** What the AI gets with each turn about a concept's section: the phase, the student's standing and the record. */
export async function studyContext(notebookId: string, sectionId: string): Promise<BundleFile | null> {
  const [nb, section] = (await db.entities.bulkGet([notebookId, sectionId])) as [NotebookEntity | undefined, SectionEntity | undefined];
  if (!nb || !section || !phaseOf(nb, section)) return null;
  const course = await courseOf(notebookId);
  if (!course) return null;
  const record = (await getStudy(course.id, conceptOf(section)!))?.data ?? null;
  return studyFile(nb, section, course, record, await studyExtras(course));
}


export { STUDY_PHASES, conceptOf, emptyStudy, phaseOf, studyFile };

// ── Recording ──────────────────────────────────────────────────────────────────────────────

/** What the Mac is asked to return (out/study.json). Ids are the record's own (q1, g2). */
export interface StudyUpdate {
  questions?: string[];
  answered?: string[];
  gaps?: { text: string; misconception?: boolean }[];
  resolved?: string[];
  /** Closed gaps they got wrong again (resolvedGaps in record.json). */
  recurred?: string[];
  satisfied?: boolean | null;
  interpretation?: string | null;
  summary?: string;
  links?: string[];
}

export const RECORD_PROMPT = [
  "You keep a student's study record for one concept of their course. Read the conversation in transcript.md (the student and their study partner, an AI), the concept's page in section.md, and the record so far in record.json.",
  "Write out/study.json with only what this conversation changed, as JSON:",
  '{ "questions": ["new questions the student asked about the material and wants answered"],',
  '  "answered": ["ids of open questions this conversation answered, e.g. q2"],',
  '  "gaps": [{ "text": "something they couldn\'t explain, left out, or got wrong", "misconception": true }],',
  '  "resolved": ["ids of open gaps they have now explained correctly, e.g. g1"],',
  '  "recurred": ["ids from resolvedGaps they still got wrong by the end of this conversation, e.g. g3, however they put it; don\'t list it under gaps too"],',
  '  "satisfied": true or false (could they explain it: key ideas named, no open misconception, one problem attempted) or null if the conversation didn\'t get that far,',
  '  "interpretation": "which explanation clicked for them (e.g. the picture of the partition, the lecturer\'s example), or null",',
  '  "summary": "at most 4 sentences: what this student now understands about the concept and what they still don\'t, written to the next study partner",',
  '  "links": ["concept ids from record.json\'s tree they kept relating this to"] }',
  "Rules: judge only from what the student said, not the AI. Keep each item one short sentence in plain words. Don't repeat items already in record.json. Leave out a key with nothing to say. Write nothing else.",
  "Before you add a gap, hold it against openGaps and resolvedGaps in record.json. One of those again, a case of it, or the reason or example they gave for it isn't new, however they put it: leave an open one as it is, and put a resolved one's id in recurred. `gaps` is only for what would remain if those were corrected: a different mistake, or something else they were asked and couldn't explain.",
  "Never set satisfied to true when the student's final explanation leaned on heavy hedging (\"I think maybe…\", \"sort of\"), vague hand-waving, or the study partner having to prompt them for the core logical warrant (why the key step holds); use false, or null if it didn't get that far.",
].join("\n");

const LOCAL_PENDING = "padsync.study.pending";
const LOCAL_JOBS = "padsync.study.jobs";
const LOCAL_NOTED = "padsync.study.noted";
/** A conversation is recorded once it's been quiet this long (or the section changes). */
export const QUIET_MS = 90_000;
const MAX_TRANSCRIPT = 60_000;

export interface PendingTurn {
  jobId: string;
  threadId: string;
  notebookId: string;
  sectionId: string;
  question: string;
  output: string;
  at: number;
}

const load = <T>(key: string, fallback: T): T => {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
};
const store = (key: string, v: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    // A full or blocked storage only costs this recording.
  }
};

/** A finished turn this device sent about one section: kept until its conversation goes quiet. */
export function noteTurn(t: PendingTurn) {
  const noted = load<string[]>(LOCAL_NOTED, []);
  if (noted.includes(t.jobId) || !t.output.trim()) return;
  store(LOCAL_NOTED, [...noted, t.jobId].slice(-500));
  store(LOCAL_PENDING, [...load<PendingTurn[]>(LOCAL_PENDING, []), { ...t, question: t.question.slice(0, 8000), output: t.output.slice(0, 12000) }].slice(-200));
}

interface StudyJob {
  id: string;
  courseId: string;
  concept: string;
  phase: StudyPhase;
  turns: { jobId: string; threadId: string; notebookId: string; sectionId: string; at: number }[];
  at: number;
}

/** Takes these turns out of the pending list as it is now (turns noted meanwhile stay). */
function acknowledge(turns: PendingTurn[]) {
  const done = new Set(turns.map((t) => t.jobId));
  store(LOCAL_PENDING, load<PendingTurn[]>(LOCAL_PENDING, []).filter((t) => !done.has(t.jobId)));
}

let recordChain: Promise<unknown> = Promise.resolve();

/**
 * The pending turns as one transcript per concept whose conversation has gone quiet (all of them
 * with `force`). One run at a time, in one tab at a time (the chat's timer and its page-hide flush
 * both call this), each run after the one before, so no group is sent twice and a forced flush
 * queued behind a run still happens.
 */
export function recordQuiet(now = Date.now(), force = false, send = sendRecordJob): Promise<number> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const run = () => recordQuietOnce(now, force, send);
  const next = recordChain.then(async (): Promise<number> => (locks ? await locks.request("padsync.study.record", run) : await run()));
  recordChain = next.catch(() => 0);
  return next;
}

async function recordQuietOnce(now: number, force: boolean, send: typeof sendRecordJob): Promise<number> {
  const pending = load<PendingTurn[]>(LOCAL_PENDING, []);
  if (!pending.length) return 0;
  const groups = new Map<string, PendingTurn[]>();
  for (const t of pending) groups.set(`${t.notebookId}|${t.sectionId}`, [...(groups.get(`${t.notebookId}|${t.sectionId}`) ?? []), t]);
  let sent = 0;
  for (const turns of groups.values()) {
    const last = Math.max(...turns.map((t) => t.at));
    if (!force && now - last < QUIET_MS) continue;
    const { notebookId, sectionId } = turns[0];
    const [nb, section] = (await db.entities.bulkGet([notebookId, sectionId])) as [NotebookEntity | undefined, SectionEntity | undefined];
    const phase = nb && section ? phaseOf(nb, section) : null;
    const course = phase ? await courseOf(notebookId) : null;
    // Not a concept's section in a course: nothing to record, and nothing to keep.
    if (!phase || !course || !section) {
      acknowledge(turns);
      continue;
    }
    try {
      await send(course, section, phase, turns);
      sent++;
      // Only what was sent goes: a turn noted while it was sending waits for the next quiet spell.
      acknowledge(turns);
    } catch {
      // Kept: tried again next time.
    }
  }
  return sent;
}

/** Queues the Mac's reading of one concept's conversation. */
export async function sendRecordJob(course: FolderEntity, section: SectionEntity, phase: StudyPhase, turns: PendingTurn[]) {
  const concept = conceptOf(section)!;
  const d = (await getStudy(course.id, concept))?.data ?? emptyStudy(concept);
  let transcript = turns.map((t) => `## Student\n${t.question}\n\n## Study partner\n${t.output}\n`).join("\n");
  if (transcript.length > MAX_TRANSCRIPT) transcript = transcript.slice(-MAX_TRANSCRIPT);
  const record = {
    concept, phase,
    label: course.data.course?.concepts?.find((c) => c.id === concept)?.label,
    tree: (course.data.course?.concepts ?? []).map((c) => `${c.id} ${c.label}`),
    openQuestions: open(d.questions).map((q) => ({ id: q.id, text: q.text })),
    openGaps: open(d.gaps).map((g) => ({ id: g.id, text: g.text, misconception: !!g.misconception })),
    // The latest closed ones, so one that comes back in other words opens again instead of a second beside it.
    resolvedGaps: d.gaps.filter((g) => g.closedAt).sort((a, b) => b.closedAt! - a.closedAt!).slice(0, 12).map((g) => ({ id: g.id, text: g.text })),
    summary: d.summary ?? null,
  };
  const model = taskModel("studyRecord");
  // A problem page is blocks, not a generated page.
  const sectionBody = (section.data.html ? (await import("./html-page")).htmlText(section.data.html.body) : section.data.blocks.map((b) => ("text" in b && typeof b.text === "string" ? b.text : "")).filter(Boolean).join("\n\n")).slice(0, 30_000);
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      kind: "ask", notebookId: `study:${course.id}`, sectionId: null, agent: model.agent, question: RECORD_PROMPT,
      // The model picked for the study record (Settings → Models, or the Study tab); a quick read by default.
      options: { effort: "low", ...model.options, allowEdits: true },
      files: [
        { path: "record.json", mime: "application/json", text: JSON.stringify(record, null, 1) },
        { path: "transcript.md", mime: "text/markdown", text: transcript },
        { path: "section.md", mime: "text/markdown", text: `# ${section.data.title ?? concept}\n\n${sectionBody}` },
      ],
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { job?: { id: string }; error?: string };
  if (!res.ok || !body.job) throw new Error(body.error ?? `HTTP ${res.status}`);
  const job: StudyJob = { id: body.job.id, courseId: course.id, concept, phase, turns: turns.map(({ jobId, threadId, notebookId, sectionId, at }) => ({ jobId, threadId, notebookId, sectionId, at })), at: Date.now() };
  store(LOCAL_JOBS, [...load<StudyJob[]>(LOCAL_JOBS, []), job].slice(-50));
}

let inFlight: Promise<void> | null = null;

/**
 * Applies the Mac's finished readings; a failed one is dropped (its turns stay unrecorded). One
 * collection at a time, in one tab at a time, so a reading is never applied twice (the chat's
 * recorder and the app's collector both call this).
 */
export function collectRecords(now = Date.now()): Promise<void> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  return (inFlight ??= (locks ? locks.request("padsync.study.collect", { ifAvailable: true }, (lock) => (lock ? collect(now) : undefined)) : collect(now))
    .then(() => {})
    .finally(() => (inFlight = null)));
}

async function collect(now: number) {
  const jobs = load<StudyJob[]>(LOCAL_JOBS, []);
  const left: StudyJob[] = [];
  for (const j of jobs) {
    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(j.id)}`);
      if (!res.ok) throw new Error(String(res.status));
      const job = ((await res.json()) as { job: { status: string; resultFiles?: { path: string; text?: string }[] } }).job;
      if (job.status === "done") {
        const text = job.resultFiles?.find((f) => /(^|\/)study\.json$/.test(f.path))?.text;
        if (text) {
          await applyUpdate(j.courseId, j.concept, j.phase, parseUpdate(text), j.turns, now);
          // What's open may have changed: the For-you blocks follow, rate-limited (src/lib/for-you.ts).
          void import("./for-you").then((m) => m.maybeRefreshForYou(j.courseId)).catch(() => {});
        }
      } else if (!["error", "cancelled"].includes(job.status) && now - j.at < 6 * 3_600_000) left.push(j);
    } catch {
      if (now - j.at < 6 * 3_600_000) left.push(j);
    }
  }
  // Readings sent while this one ran (a chat elsewhere) are kept, not overwritten.
  const sent = load<StudyJob[]>(LOCAL_JOBS, []).filter((j) => !jobs.some((o) => o.id === j.id));
  store(LOCAL_JOBS, [...left, ...sent]);
}

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ").slice(0, max) : undefined);
const strs = (v: unknown, max: number, n = 20) => (Array.isArray(v) ? v.map((x) => str(x, max)).filter((x): x is string => !!x).slice(0, n) : []);

export function parseUpdate(text: string): StudyUpdate {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(text.replace(/^```(?:json)?\s*|\s*```\s*$/g, "")) as Record<string, unknown>;
  } catch {
    return {};
  }
  return {
    questions: strs(raw.questions, 300),
    answered: strs(raw.answered, 20),
    gaps: (Array.isArray(raw.gaps) ? raw.gaps : []).flatMap((g) => {
      const t = typeof g === "string" ? str(g, 300) : str((g as { text?: unknown })?.text, 300);
      return t ? [{ text: t, ...((g as { misconception?: unknown })?.misconception === true ? { misconception: true } : {}) }] : [];
    }).slice(0, 20),
    resolved: strs(raw.resolved, 20),
    recurred: strs(raw.recurred, 20),
    satisfied: typeof raw.satisfied === "boolean" ? raw.satisfied : null,
    interpretation: str(raw.interpretation, 200) ?? null,
    summary: str(raw.summary, 900),
    // Ids only ("C2.3 Properties of relations" → "C2.3").
    links: strs(raw.links, 120).map((l) => /^C\d{1,3}(\.\d{1,3}){0,3}/.exec(l)?.[0]).filter((l): l is string => !!l),
  };
}

const nextId = (prefix: string, xs: { id: string }[]) => `${prefix}${Math.max(0, ...xs.map((x) => Number(x.id.slice(1)) || 0)) + 1}`;

/** The record after one conversation: new questions and gaps added (no repeats), answered and resolved ones closed, ones that came back open again. */
export function mergeUpdate(d: StudyData, u: StudyUpdate, phase: StudyPhase, turns: StudyJob["turns"], now: number): StudyData {
  const out = structuredClone(d);
  if (out.recorded.some((id) => turns.some((t) => t.jobId === id))) return out; // already applied
  for (const id of u.answered ?? []) {
    const q = out.questions.find((x) => x.id === id && !x.closedAt);
    if (q) q.closedAt = now;
  }
  const settled = new Set(u.resolved);
  for (const id of u.resolved ?? []) {
    const g = out.gaps.find((x) => x.id === id && !x.closedAt);
    if (g) g.closedAt = now;
  }
  for (const id of u.recurred ?? []) {
    const g = out.gaps.find((x) => x.id === id && x.closedAt && !settled.has(id));
    if (g) reopenGap(g, now);
  }
  for (const text of u.questions ?? []) {
    if (out.questions.some((q) => sameWords(q.text) === sameWords(text))) continue;
    out.questions.push({ id: nextId("q", out.questions), text, at: now, phase });
  }
  for (const g of u.gaps ?? []) noteGap(out.gaps, g, () => nextId("g", out.gaps), now, settled);
  if (u.satisfied !== null && u.satisfied !== undefined && phase !== "survey") out.satisfied = { ...out.satisfied, ai: u.satisfied, aiAt: now };
  if (u.interpretation) out.interpretation = u.interpretation;
  if (u.summary) out.summary = u.summary;
  if (u.links?.length) out.links = [...new Set([...(out.links ?? []), ...u.links])].slice(0, 20);
  out.phases = { ...out.phases, [phase]: now };
  const threads = new Map<string, { threadId: string; notebookId: string; sectionId: string; phase: StudyPhase; turns: number; at: number }>();
  for (const t of turns) {
    const c = threads.get(t.threadId) ?? { threadId: t.threadId, notebookId: t.notebookId, sectionId: t.sectionId, phase, turns: 0, at: t.at };
    c.turns++;
    c.at = Math.max(c.at, t.at);
    threads.set(t.threadId, c);
  }
  // One entry per conversation and phase: a later reading of the same thread extends it.
  for (const c of threads.values()) {
    const had = out.conversations.find((x) => x.threadId === c.threadId && x.phase === c.phase);
    if (had) {
      had.turns += c.turns;
      had.at = Math.max(had.at, c.at);
    } else out.conversations.push(c);
  }
  out.conversations = out.conversations.slice(-30);
  out.recorded = [...out.recorded, ...turns.map((t) => t.jobId)].slice(-300);
  if (out.reopened && phase !== "survey") delete out.reopened;
  return out;
}

export async function applyUpdate(courseId: string, concept: string, phase: StudyPhase, u: StudyUpdate, turns: StudyJob["turns"], now = Date.now()) {
  await saveStudy(courseId, concept, (d) => mergeUpdate(d, u, phase, turns, now));
}

// ── What you do yourself ─────────────────────────────────────────────────────────────────────

/** "I'm satisfied" is your call: the AI's view is kept beside it, and gaps stay recorded. */
export const setSatisfied = (courseId: string, concept: string, on: boolean) =>
  saveStudy(courseId, concept, (d) => ({ ...d, satisfied: { ...d.satisfied, user: on ? Date.now() : null } }));

export const closeItem = (courseId: string, concept: string, kind: "questions" | "gaps", id: string, closed: boolean) =>
  saveStudy(courseId, concept, (d) => ({ ...d, [kind]: d[kind].map((x) => (x.id === id ? { ...x, closedAt: closed ? Date.now() : undefined } : x)) }));

export const addQuestion = (courseId: string, concept: string, text: string) =>
  saveStudy(courseId, concept, (d) => (text.trim() ? { ...d, questions: [...d.questions, { id: nextId("q", d.questions), text: text.trim().slice(0, 300), at: Date.now(), phase: "survey" as const }] } : d));

/** New material for concepts you'd finished (the pipeline's touched concepts): a short catch-up instead of a redo. */
export async function markReopened(courseId: string, concepts: string[], what: string, now = Date.now()) {
  for (const c of concepts) {
    const row = await getStudy(courseId, c);
    if (row && (row.data.satisfied?.user || row.data.phases?.recite)) await saveStudy(courseId, c, (d) => ({ ...d, reopened: { at: now, what } }));
  }
}

// ── Mastery and the office-hours list ───────────────────────────────────────────────────────

export { dialogueMastery } from "./concept-context";

/**
 * What the dialogues recorded, for making cards (plan §7.3): misconceptions you corrected and gaps
 * first, then your questions. Each card made from one should set `concept` to its concept id.
 */
export function studyForCards(rows: StudyEntity[], course: FolderEntity) {
  const label = new Map((course.data.course?.concepts ?? []).map((c) => [c.id, c.label]));
  const parts = rows
    .filter((r) => r.data.gaps.length || r.data.questions.length)
    .sort((a, b) => a.data.concept.localeCompare(b.data.concept, undefined, { numeric: true }))
    .map((r) => {
      const d = r.data;
      return [
        `## ${d.concept} ${label.get(d.concept) ?? ""}`.trim(),
        ...d.gaps.filter((g) => g.misconception).map((g) => `- Misconception${g.closedAt ? " (corrected)" : ""}: ${g.text}`),
        ...d.gaps.filter((g) => !g.misconception).map((g) => `- Gap${g.closedAt ? " (resolved)" : ""}: ${g.text}`),
        ...d.questions.map((q) => `- Question${q.closedAt ? " (answered)" : ""}: ${q.text}`),
      ].join("\n");
    });
  if (!parts.length) return undefined;
  return [
    `# What your dialogues recorded (${course.data.course?.code ?? course.data.name})`,
    "",
    "Good cards come from here: a misconception becomes a card that asks the thing you got wrong; a gap, one that asks what you couldn't explain; a question, one that asks it. Quote the course's own words for the answer where you can (notebook.md), and set each card's `concept` to the concept id.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}

/** The questions and gaps still open, per concept, as Markdown to take to office hours. */
export function officeHours(rows: StudyEntity[], course: FolderEntity, weeks?: Set<number>) {
  const concepts = course.data.course?.concepts ?? [];
  const byId = new Map(concepts.map((c) => [c.id, c]));
  const week = (id: string) => {
    for (let c = byId.get(id), seen = new Set<string>(); c && !seen.has(c.id); c = c.parent ? byId.get(c.parent) : undefined) {
      seen.add(c.id);
      if (c.week !== undefined) return c.week;
    }
    const m = /^review-w(\d+)$/.exec(id);
    return m ? Number(m[1]) : 0;
  };
  const parts = rows
    .filter((r) => (!weeks || weeks.has(week(r.data.concept))) && (open(r.data.questions).length || open(r.data.gaps).length))
    .sort((a, b) => week(a.data.concept) - week(b.data.concept) || a.data.concept.localeCompare(b.data.concept, undefined, { numeric: true }))
    .map((r) => {
      const d = r.data;
      const name = byId.get(d.concept)?.label ?? (d.concept.startsWith("review-") ? "Week review" : d.concept);
      return [
        `## ${d.concept} ${name}${week(d.concept) ? ` (week ${week(d.concept)})` : ""}`,
        ...open(d.questions).map((q) => `- Question: ${q.text}`),
        ...open(d.gaps).map((g) => `- ${g.misconception ? "I thought" : "Not sure"}: ${g.text}`),
        d.summary ? `\n  _Where I am:_ ${d.summary}` : "",
      ].filter(Boolean).join("\n");
    });
  return `# ${course.data.course?.code ?? course.data.name}: questions for office hours\n\n${parts.length ? parts.join("\n\n") : "Nothing open."}\n`;
}

let collector = false;
let collecting = false;

/**
 * Collects the Mac's readings of finished conversations for the whole app (ClientOnly), so a
 * reading that comes back after you've left the chat is still applied. Only while some are out.
 */
export function startRecordCollector(everyMs = 30_000) {
  if (collector || typeof window === "undefined") return;
  collector = true;
  setInterval(async () => {
    if (collecting || document.visibilityState === "hidden" || !load<StudyJob[]>(LOCAL_JOBS, []).length) return;
    collecting = true;
    try {
      await collectRecords();
    } finally {
      collecting = false;
    }
  }, everyMs);
}

let recorder: { stop(): void; users: number } | null = null;

/** Records quiet conversations and collects the Mac's readings while a chat is open (one loop per page). */
export function startStudyRecorder(everyMs = 20_000) {
  if (recorder) {
    recorder.users++;
  } else {
    let busy = false;
    const tick = async (force = false) => {
      if (busy) return;
      busy = true;
      try {
        await recordQuiet(Date.now(), force);
        await collectRecords();
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(() => void tick(), everyMs);
    // Leaving the page records what's pending now rather than at the next visit.
    const leave = () => document.visibilityState === "hidden" && void tick(true);
    document.addEventListener("visibilitychange", leave);
    void tick();
    recorder = {
      users: 1,
      stop() {
        clearInterval(timer);
        document.removeEventListener("visibilitychange", leave);
      },
    };
  }
  return () => {
    if (recorder && --recorder.users === 0) {
      recorder.stop();
      recorder = null;
    }
  };
}
