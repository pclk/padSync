import { db } from "./db";
import { taskModel } from "./task-models";
import { htmlText } from "./html-page";
import { newEntity, putEntities } from "./store";
import type { BundleFile } from "./context";
import type { FolderEntity, NotebookEntity, SectionEntity, StudyData, StudyEntity, StudyPhase } from "./types";

// The study record (plan §7–§8, docs/study.md): what you've said about each concept of a course.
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

export const STUDY_PHASES: Record<StudyPhase, { name: string; guide: string }> = {
  survey: {
    name: "Survey & Question",
    guide: [
      "The student is surveying this week's Overview: figures, the gist and the questions they'll be asked.",
      "Be a guide. Ask what they think a figure shows, what they already know, and what they would want to know.",
      "Don't answer the material yet: when they ask a real question about it, say it's a good one and that the Reference will answer it. Their questions are recorded and shown on the section until answered.",
    ].join(" "),
  },
  recite: {
    name: "Read & Recite",
    guide: [
      "The student is reading the Reference for this concept and explaining it in their own words (the Feynman technique).",
      "Be a curious, slightly naive student: ask them to explain, then ask \"why?\", ask for an example, catch jargon they haven't unpacked, wrong claims and gaps.",
      "Never explain the concept yourself: point to the exact quoted passage or lecture clip on the page that answers it, and let them try again.",
      "Check off, out loud and briefly, what's still missing: the key ideas named, no open misconceptions, one problem attempted. When they say they're done, accept it; what's missing is recorded and they move on.",
    ].join(" "),
  },
  review: {
    name: "Consolidation & Review",
    guide: [
      "The student has finished the week's Reference and is consolidating.",
      "Be an examiner and a peer: what is the one idea of this week? How do the concepts connect to each other and to earlier weeks? Which of the Overview's preview questions can they now do, and how would they start it?",
      "Bring up their open gaps from the week, one at a time. Don't lecture; ask.",
    ].join(" "),
  },
};

export const studyId = (courseId: string, concept: string) => `study-${courseId}-${concept}`.slice(0, 100);

/** The course folder a notebook is in (directly or deeper), or null. */
export async function courseOf(notebookId: string): Promise<FolderEntity | null> {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
  for (let id = nb?.data.folderId, seen = new Set<string>(); id && !seen.has(id); ) {
    seen.add(id);
    const f = (await db.entities.get(id)) as FolderEntity | undefined;
    if (!f || f.deleted || f.kind !== "folder") return null;
    if (f.data.course) return f;
    id = f.data.folderId;
  }
  return null;
}

/** The phase a section is studied in: the Overview surveys, the Reference recites, its last section reviews. */
export function phaseOf(nb: Pick<NotebookEntity, "data">, section: Pick<SectionEntity, "data">): StudyPhase | null {
  const concept = section.data.html?.concept;
  if (!concept) return null;
  if (concept.startsWith("review-")) return "review";
  if (nb.data.doc?.endsWith("/overview")) return "survey";
  return "recite";
}

export const emptyStudy = (concept: string): StudyData => ({ concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0 });

export async function getStudy(courseId: string, concept: string): Promise<StudyEntity | null> {
  const row = (await db.entities.get(studyId(courseId, concept))) as StudyEntity | undefined;
  return row && !row.deleted ? row : null;
}

export async function courseStudy(courseId: string): Promise<StudyEntity[]> {
  return ((await db.entities.where("[notebookId+kind]").equals([courseId, "study"]).toArray()) as StudyEntity[]).filter((r) => !r.deleted);
}

async function saveStudy(courseId: string, concept: string, patch: (d: StudyData) => StudyData) {
  const row = await getStudy(courseId, concept);
  const base = row ?? newEntity<"study", StudyData>("study", courseId, "", emptyStudy(concept), studyId(courseId, concept));
  const data = patch(structuredClone(base.data));
  await putEntities([{ ...base, data: { ...data, updatedAt: Date.now() } }]);
}

const open = <T extends { closedAt?: number }>(xs: T[]) => xs.filter((x) => !x.closedAt);

/** What the AI gets with each turn about a concept's section: the phase and the record. */
export async function studyContext(notebookId: string, sectionId: string): Promise<BundleFile | null> {
  const [nb, section] = (await db.entities.bulkGet([notebookId, sectionId])) as [NotebookEntity | undefined, SectionEntity | undefined];
  if (!nb || !section) return null;
  const phase = phaseOf(nb, section);
  const course = phase && (await courseOf(notebookId));
  if (!phase || !course) return null;
  const concept = section.data.html!.concept!;
  const label = course.data.course?.concepts?.find((c) => c.id === concept)?.label ?? section.data.title ?? concept;
  const d = (await getStudy(course.id, concept))?.data ?? emptyStudy(concept);
  const list = (title: string, items: string[]) => (items.length ? `\n## ${title}\n${items.map((t) => `- ${t}`).join("\n")}\n` : "");
  const text = [
    `# Studying ${concept} ${label}: ${STUDY_PHASES[phase].name}`,
    "",
    STUDY_PHASES[phase].guide,
    "Speak about the student's own record below when it helps (\"last time you weren't sure why…\"), but don't read it out.",
    d.summary ? `\n## What they understood last time\n${d.summary}\n` : "",
    list("Their open questions (from the Survey)", open(d.questions).map((q) => q.text)),
    list("Open gaps", open(d.gaps).map((g) => `${g.misconception ? "Misconception: " : ""}${g.text}`)),
    list("Misconceptions they've corrected", d.gaps.filter((g) => g.misconception && g.closedAt).map((g) => g.text)),
    d.interpretation ? `\nThe explanation that clicked for them: ${d.interpretation}.\n` : "",
    d.satisfied?.user ? `\nThey said they were satisfied with this concept on ${new Date(d.satisfied.user).toDateString()}.\n` : "",
    d.reopened ? `\nNew material arrived for it since (${d.reopened.what}): ask a short question about that rather than redoing everything.\n` : "",
  ].join("\n");
  return { path: "study.md", mime: "text/markdown", text };
}

// ── Recording ──────────────────────────────────────────────────────────────────────────────

/** What the Mac is asked to return (out/study.json). Ids are the record's own (q1, g2). */
export interface StudyUpdate {
  questions?: string[];
  answered?: string[];
  gaps?: { text: string; misconception?: boolean }[];
  resolved?: string[];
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
  '  "satisfied": true or false (could they explain it: key ideas named, no open misconception, one problem attempted) or null if the conversation didn\'t get that far,',
  '  "interpretation": "which explanation clicked for them (e.g. the picture of the partition, the lecturer\'s example), or null",',
  '  "summary": "at most 4 sentences: what this student now understands about the concept and what they still don\'t, written to the next study partner",',
  '  "links": ["concept ids from record.json\'s tree they kept relating this to"] }',
  "Rules: judge only from what the student said, not the AI. Keep each item one short sentence in plain words. Don't repeat items already in record.json. Leave out a key with nothing to say. Write nothing else.",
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

/** The pending turns as one transcript per concept whose conversation has gone quiet (all of them with `force`). */
export async function recordQuiet(now = Date.now(), force = false, send = sendRecordJob): Promise<number> {
  const pending = load<PendingTurn[]>(LOCAL_PENDING, []);
  if (!pending.length) return 0;
  const groups = new Map<string, PendingTurn[]>();
  for (const t of pending) groups.set(`${t.notebookId}|${t.sectionId}`, [...(groups.get(`${t.notebookId}|${t.sectionId}`) ?? []), t]);
  let sent = 0;
  const keep: PendingTurn[] = [];
  for (const turns of groups.values()) {
    const last = Math.max(...turns.map((t) => t.at));
    if (!force && now - last < QUIET_MS) {
      keep.push(...turns);
      continue;
    }
    const { notebookId, sectionId } = turns[0];
    const [nb, section] = (await db.entities.bulkGet([notebookId, sectionId])) as [NotebookEntity | undefined, SectionEntity | undefined];
    const phase = nb && section ? phaseOf(nb, section) : null;
    const course = phase ? await courseOf(notebookId) : null;
    // Not a concept's section in a course: nothing to record.
    if (!phase || !course || !section) continue;
    try {
      await send(course, section, phase, turns);
      sent++;
    } catch {
      keep.push(...turns); // try again next time
    }
  }
  store(LOCAL_PENDING, keep);
  return sent;
}

/** Queues the Mac's reading of one concept's conversation. */
export async function sendRecordJob(course: FolderEntity, section: SectionEntity, phase: StudyPhase, turns: PendingTurn[]) {
  const concept = section.data.html!.concept!;
  const d = (await getStudy(course.id, concept))?.data ?? emptyStudy(concept);
  let transcript = turns.map((t) => `## Student\n${t.question}\n\n## Study partner\n${t.output}\n`).join("\n");
  if (transcript.length > MAX_TRANSCRIPT) transcript = transcript.slice(-MAX_TRANSCRIPT);
  const record = {
    concept, phase,
    label: course.data.course?.concepts?.find((c) => c.id === concept)?.label,
    tree: (course.data.course?.concepts ?? []).map((c) => `${c.id} ${c.label}`),
    openQuestions: open(d.questions).map((q) => ({ id: q.id, text: q.text })),
    openGaps: open(d.gaps).map((g) => ({ id: g.id, text: g.text, misconception: !!g.misconception })),
    summary: d.summary ?? null,
  };
  const model = taskModel("studyRecord");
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
        { path: "section.md", mime: "text/markdown", text: `# ${section.data.title ?? concept}\n\n${section.data.html ? htmlText(section.data.html.body).slice(0, 30_000) : ""}` },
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
        if (text) await applyUpdate(j.courseId, j.concept, j.phase, parseUpdate(text), j.turns, now);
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
    satisfied: typeof raw.satisfied === "boolean" ? raw.satisfied : null,
    interpretation: str(raw.interpretation, 200) ?? null,
    summary: str(raw.summary, 900),
    // Ids only ("C2.3 Properties of relations" → "C2.3").
    links: strs(raw.links, 120).map((l) => /^C\d{1,3}(\.\d{1,3}){0,3}/.exec(l)?.[0]).filter((l): l is string => !!l),
  };
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const nextId = (prefix: string, xs: { id: string }[]) => `${prefix}${Math.max(0, ...xs.map((x) => Number(x.id.slice(1)) || 0)) + 1}`;

/** The record after one conversation: new questions and gaps added (no repeats), answered and resolved ones closed. */
export function mergeUpdate(d: StudyData, u: StudyUpdate, phase: StudyPhase, turns: StudyJob["turns"], now: number): StudyData {
  const out = structuredClone(d);
  if (out.recorded.some((id) => turns.some((t) => t.jobId === id))) return out; // already applied
  for (const id of u.answered ?? []) {
    const q = out.questions.find((x) => x.id === id && !x.closedAt);
    if (q) q.closedAt = now;
  }
  for (const id of u.resolved ?? []) {
    const g = out.gaps.find((x) => x.id === id && !x.closedAt);
    if (g) g.closedAt = now;
  }
  for (const text of u.questions ?? []) {
    if (out.questions.some((q) => norm(q.text) === norm(text))) continue;
    out.questions.push({ id: nextId("q", out.questions), text, at: now, phase });
  }
  for (const g of u.gaps ?? []) {
    if (out.gaps.some((x) => !x.closedAt && norm(x.text) === norm(g.text))) continue;
    out.gaps.push({ id: nextId("g", out.gaps), text: g.text, at: now, ...(g.misconception ? { misconception: true } : {}) });
  }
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

/** 0–1 from the dialogues: satisfied (yours and the AI's), recited, fewer open gaps; null if never discussed. */
export function dialogueMastery(d: StudyData | undefined): number | null {
  if (!d || (!d.phases?.recite && !d.phases?.review && !d.satisfied?.user)) return null;
  let m = 0.3;
  if (d.satisfied?.user) m += 0.3;
  if (d.satisfied?.ai) m += 0.3;
  if (d.phases?.review) m += 0.1;
  m -= 0.15 * open(d.gaps).length;
  return Math.max(0, Math.min(1, m));
}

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
