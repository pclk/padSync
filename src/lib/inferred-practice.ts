import { getThread, listThreads } from "./chat-api";
import type { BundleFile } from "./context";
import { db } from "./db";
import { courseNotebooks } from "./sources";
import { courseStudy } from "./study";
import { CONCEPT_ID, PRACTICE_TAG } from "./study-file";
import { createNotebook } from "./store";
import { pipelineJobModel } from "./task-models";
import type { FolderEntity, SectionData } from "./types";

// Practice from difficulties inferred from conversation (FT-019). The course's own chats (only its
// notebooks', never another course's) and its study records go to the AI, which names the
// reasoning difficulties that keep coming back — with the turns that show them, no tags needed —
// and writes new problems on them. Each becomes a page to write on, its solution revealed only
// after an attempt (or "Reveal anyway").

export const MIN_TURNS = 3;
export const MAX_HISTORY_CHARS = 300_000;
export const NOT_ENOUGH = "Not enough course conversations yet to infer recurring difficulties — try discussing a concept first.";

export interface Difficulty { summary: string; evidence: string[] }
export interface PracticeProblem { title: string; concept?: string; /** The open gap it tests (study.json). */ gap?: string; inferredDifficulty: string; prompt: string; solution: string }

type Threads = { list: typeof listThreads; get: typeof getThread };
const api: Threads = { list: listThreads, get: getThread };

/** The course's conversations, newest first and bounded, plus its study records. */
export async function buildCourseDifficultyBundle(courseId: string, threads: Threads = api): Promise<{ files: BundleFile[]; turns: number; threadIds: string[] }> {
  const nbs = await courseNotebooks(courseId);
  const ids = new Set(nbs.map((n) => n.id));
  const titles = new Map(nbs.map((n) => [n.id, n.data.title]));
  const list = (await threads.list({})).threads.filter((t) => ids.has(t.notebookId));
  const chunks: { at: string; text: string }[] = [];
  for (const t of list) {
    const { turns } = await threads.get(t.id);
    for (const turn of turns) {
      if (turn.status !== "done" || !turn.question.trim()) continue;
      chunks.push({ at: turn.createdAt, text: `### ${titles.get(t.notebookId) ?? "Notebook"} · ${t.title} · turn ${turn.turn} (${turn.createdAt.slice(0, 10)})\n**Student:** ${turn.question.trim()}\n\n**Answer:** ${turn.output.trim().slice(0, 4000)}` });
    }
  }
  chunks.sort((a, b) => b.at.localeCompare(a.at));
  let size = 0;
  const kept = chunks.filter((c) => (size += c.text.length) <= MAX_HISTORY_CHARS);
  const study = (await courseStudy(courseId)).map((s) => ({ concept: s.data.concept, summary: s.data.summary,
    gaps: s.data.gaps.filter((g) => !g.closedAt).map((g) => ({ id: g.id, text: g.text, ...(g.misconception ? { misconception: true } : {}) })),
    corrected: s.data.gaps.filter((g) => g.closedAt).map((g) => g.text) }));
  const course = (await db.entities.get(courseId)) as FolderEntity | undefined;
  const concepts = (course?.data.course?.concepts ?? []).map((c) => `${c.id} ${c.label}`).join("\n");
  return {
    turns: kept.length,
    threadIds: list.map((t) => t.id),
    files: [
      { path: "conversation-history.md", mime: "text/markdown", text: `# This course's conversations, newest first\n\n${kept.map((c) => c.text).join("\n\n---\n\n")}` },
      { path: "study.json", mime: "application/json", text: JSON.stringify(study) },
      { path: "concepts.txt", mime: "text/plain", text: concepts },
    ],
  };
}

export const PRACTICE_QUESTION = [
  "`conversation-history.md` is everything the student asked in this course's chats, with the answers; `study.json` is their study record; `concepts.txt` the course's concepts.",
  "1. Find the 1–3 reasoning difficulties that RECUR across these conversations (a step they keep getting wrong, a confusion that comes back). Name each in one sentence and quote the turns that show it (the ### headings). Only what the conversations show: if nothing recurs, say so and write no problems. What `study.json` lists as `corrected` was put right since: leave it out, however often the conversations show it, unless a turn after that gets it wrong again.",
  "2. For each, write one NEW practice problem (not one from the conversations) that tests exactly that difficulty, with a full worked solution.",
  "Write `out/practice.json`: { \"difficulties\": [{ \"summary\", \"evidence\": [\"<### heading>\", …] }], \"problems\": [{ \"title\", \"concept\" (a concept id, if one fits), \"gap\" (the id in study.json of that concept's gap it tests, if one fits), \"inferredDifficulty\" (its summary), \"prompt\", \"solution\" }] }. Markdown, maths in LaTeX inside \\( … \\).",
].join("\n");

const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : "");

/** The AI's practice.json, checked: difficulties with evidence, problems with a prompt and a solution. */
export function parsePractice(text: string): { difficulties: Difficulty[]; problems: PracticeProblem[] } {
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(text); } catch { return { difficulties: [], problems: [] }; }
  const difficulties = (Array.isArray(raw.difficulties) ? raw.difficulties : []).slice(0, 3).map((d) => {
    const r = (d ?? {}) as Record<string, unknown>;
    return { summary: str(r.summary, 400), evidence: (Array.isArray(r.evidence) ? r.evidence : []).map((e) => str(e, 200)).filter(Boolean).slice(0, 6) };
  }).filter((d) => d.summary && d.evidence.length);
  const problems = (Array.isArray(raw.problems) ? raw.problems : []).slice(0, 3).map((p) => {
    const r = (p ?? {}) as Record<string, unknown>;
    return { title: str(r.title, 120) || "Practice", ...(str(r.concept, 200) ? { concept: str(r.concept, 200).split(/\s/)[0] } : {}), ...(str(r.gap, 40) ? { gap: str(r.gap, 40) } : {}), inferredDifficulty: str(r.inferredDifficulty, 400), prompt: str(r.prompt, 8000), solution: str(r.solution, 12000) };
  }).filter((p) => p.prompt && p.solution);
  return { difficulties, problems };
}

/** Pages to write on: the problem, what it practises, room to work; the solution behind Reveal, after an attempt. */
export function practiceSections(problems: PracticeProblem[]): Omit<SectionData, "order" | "createdAt">[] {
  return problems.map((p) => ({
    kind: "problem",
    title: p.title,
    template: "dots",
    minHeight: 1032,
    blocks: [
      { type: "markdown", text: `${p.prompt}${p.inferredDifficulty ? `\n\n*Practises: ${p.inferredDifficulty}*` : ""}` },
      { type: "space", size: "xl" },
    ],
    solution: p.solution,
    revealAfterAttempt: true,
    // Its concept, so what you say and work out here goes on that concept's record.
    ...(p.concept && CONCEPT_ID.test(p.concept) ? { tags: [PRACTICE_TAG, p.concept], ...(p.gap ? { targetGaps: [p.gap] } : {}) } : {}),
  }));
}

type Submit = (body: unknown) => Promise<{ id: string }>;
const submitJob: Submit = async (body) => {
  const r = await fetch("/api/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.job?.id) throw new Error(d.error ?? "Couldn't ask for practice. Check your connection.");
  return { id: d.job.id };
};

/** Asks the Mac for practice on this course's recurring difficulties. Throws NOT_ENOUGH when there's too little to go on. */
export async function startPractice(courseId: string, o: { submit?: Submit; threads?: Threads } = {}): Promise<string> {
  const b = await buildCourseDifficultyBundle(courseId, o.threads);
  if (b.turns < MIN_TURNS) throw new Error(NOT_ENOUGH);
  const model = await pipelineJobModel();
  const job = await (o.submit ?? submitJob)({ kind: "ask", notebookId: courseId, agent: model.agent, options: { ...model.options, allowEdits: true }, question: PRACTICE_QUESTION, files: b.files });
  return job.id;
}

/** Makes the practice notebook in the course from a finished job's practice.json. Null when it found no recurring difficulty. */
export async function savePractice(course: FolderEntity, practiceJson: string, now = Date.now()) {
  const { difficulties, problems } = parsePractice(practiceJson);
  if (!problems.length) return { notebookId: null, difficulties };
  // Only a concept of this course, and a gap that's open on it, are kept.
  const known = new Set((course.data.course?.concepts ?? []).map((c) => c.id));
  const open = new Set((await courseStudy(course.id)).flatMap((r) => r.data.gaps.filter((g) => !g.closedAt).map((g) => `${r.data.concept} ${g.id}`)));
  for (const p of problems) {
    if (p.concept && !known.has(p.concept)) delete p.concept;
    if (p.gap && !open.has(`${p.concept} ${p.gap}`)) delete p.gap;
  }
  const date = new Date(now).toLocaleDateString(undefined, { day: "numeric", month: "short" });
  const notebookId = await createNotebook(`${course.data.name} · Practice from your questions (${date})`, practiceSections(problems),
    difficulties.length ? `Practises: ${difficulties.map((d) => d.summary).join("; ")}` : undefined, undefined, undefined, course.id);
  return { notebookId, difficulties };
}
