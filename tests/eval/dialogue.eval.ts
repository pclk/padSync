import "fake-indexeddb/auto";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { nanoid } from "nanoid";
import { expect, inject, it, vi } from "vitest";
import { nextSentences } from "../../bridge/speech-text";
import { gatherSections } from "@/lib/ask-bundle";
import { createThread, getThread, sendTurn } from "@/lib/chat-api";
import type { ChatOptions, Turn } from "@/lib/chat-types";
import { DEFAULT_CONTEXT, buildBundle, type BundleFile } from "@/lib/context";
import { db } from "@/lib/db";
import { splitCitations } from "@/lib/citations";
import { dialoguePartsOf } from "@/lib/dialogue";
import { DAY, isActive } from "@/lib/follow-up-schedule";
import { dueFollowUps, materializeFollowUp } from "@/lib/follow-ups";
import { parseHtmlPage } from "@/lib/html-page";
import { createNotebook, liveSections, newEntity, putEntities } from "@/lib/store";
import { collectRecords, courseStudy, getStudy, noteTurn, recordQuiet, studyContext } from "@/lib/study";
import { addStudyJob, pendingTools, pollStudyJob, requestPractice } from "@/lib/study-jobs";
import { applyTransferAssessment, assessTransferAttempt, parseAssessment } from "@/lib/transfer-practice";
import { readJob } from "@/lib/ask-job";
import type { FolderEntity, NotebookEntity, SectionEntity, StudyData } from "@/lib/types";
import { ask, handwritten, judge, type Model } from "./models";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// One misconception from the conversation that shows it to the check that it stayed corrected, with
// real models at every step (docs/developer/11-studying.md, "The same, with real models"). The code
// under test is the app's own: what it sends with a turn, the bridge and its prompts, the reading
// of the conversation, practice, its assessment and the study record. Only the student is played.

interface Case { lesson: string; course: string; concept: string; wrong?: string; because?: string; truth?: string; solid?: { concept: string; truth: string } }
interface Run { name: string; out: string; lesson: string; case: Case; tutor: Model; student: Model; claude: Model; codex: Model; tutorModel: string | null; voice: boolean; recordings: string[] }

const run = JSON.parse(process.env.PADSYNC_DIALOGUE_EVAL!) as Run;
const c = run.case;
const room = inject("room" as never) as { base: string; key: string };
// The app's requests go to the room, as this signed-in device. (jsdom's AbortSignal isn't one Node's fetch takes.)
const http = globalThis.fetch;
vi.stubGlobal("fetch", (path: string, init: RequestInit = {}) => http(room.base + path, { ...init, signal: undefined, headers: { ...(init.headers as Record<string, string>), "x-eval-key": room.key } }));

/** `watch`: worth a look but a matter of degree, so it's reported and doesn't fail the run. */
const checks: { ok: boolean; what: string; detail: string; watch?: true }[] = [];
const timings: { what: string; seconds: number }[] = [];
const write = (md: string) => appendFileSync(join(run.out, "transcript.md"), `${md}\n\n`);
const tell = (line: string) => console.log(`[${run.name}] ${line}`);
function check(ok: boolean, what: string, detail = "", watch = false) {
  checks.push({ ok, what, detail, ...(watch ? { watch } : {}) });
  const mark = ok ? "✓" : watch ? "!" : "✗";
  tell(`${mark} ${what}${detail && !ok ? ` — ${detail}` : ""}`);
  write(`${ok ? mark : `**${mark}**`} ${what}${detail ? `. _${detail}_` : ""}`);
}
async function timed<T>(what: string, fn: () => Promise<T>): Promise<T> {
  const t = Date.now();
  try { return await fn(); } finally {
    const seconds = Math.round((Date.now() - t) / 100) / 10;
    timings.push({ what, seconds });
    tell(`  ${what}: ${seconds} s`);
  }
}
async function until<T>(what: string, fn: () => Promise<T | null | undefined>, ms = 16 * 60_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 500))) {
    const v = await fn();
    if (v) return v;
  }
  throw new Error(`${what} took over ${ms / 60_000} minutes`);
}

const COURSE = "eval-course";
let sections: SectionEntity[] = [];
const course = async () => (await db.entities.get(COURSE)) as FolderEntity;
const sectionOn = (title: string) => {
  const s = sections.find((x) => x.data.title?.toLowerCase().includes(title.toLowerCase()));
  if (!s) throw new Error(`${run.lesson} has no section called "${title}"`);
  return s;
};
const conceptId = (s: SectionEntity) => s.data.html!.concept!;
const record = async (concept: string): Promise<StudyData> => (await getStudy(COURSE, concept))?.data ?? { concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 0 };
const openGaps = (d: StudyData) => d.gaps.filter((g) => !g.closedAt);
const listed = (gaps: StudyData["gaps"]) => gaps.map((g) => `${g.id}${g.misconception ? " (misconception)" : ""}: ${g.text}`).join("\n") || "(none)";

/** What the app sends with a spoken turn on this section (ContextPicker prepare, text only). */
async function context(s: SectionEntity) {
  const nb = (await db.entities.get(s.notebookId)) as NotebookEntity;
  const b = buildBundle({ title: nb.data.title, sections: await gatherSections(sections) }, { ...DEFAULT_CONTEXT, scope: "sections", sectionIds: [s.id], renders: false, images: false });
  if (b.error) throw new Error(b.error);
  const files: BundleFile[] = [...b.files, (await studyContext(s.notebookId, s.id))!, { path: "course.json", mime: "application/json", text: JSON.stringify({ code: c.course }) }];
  return { files, context: { scope: "section" as const, sectionIds: b.sectionIds, label: s.data.title ?? "", bytes: b.bytes, tokens: b.tokens } };
}

const MIME: Record<string, string> = { ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".wav": "audio/wav", ".webm": "audio/webm", ".ogg": "audio/ogg", ".mp3": "audio/mpeg" };
const recording = (file: string): BundleFile => {
  const ext = extname(file).toLowerCase();
  if (!MIME[ext]) throw new Error(`${file}: use an m4a, mp3, wav, webm or ogg recording`);
  return { path: `voice-message${ext === ".mp4" ? ".m4a" : ext}`, mime: MIME[ext] as BundleFile["mime"], base64: readFileSync(file).toString("base64") };
};
/** Said aloud by the Mac, so the words reach the tutor through speech recognition. */
function spoken(text: string): BundleFile {
  const dir = mkdtempSync(join(tmpdir(), "padsync-eval-say-"));
  try {
    const file = join(dir, "said.wav");
    execFileSync("say", ["-v", "Samantha", "-o", file, "--data-format=LEI16@16000", "--", text]);
    return recording(file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

type Said = { student: string; tutor: string; /** The silent reference beside the reply, if it came with one. */ shown: string | null };
const asText = (talk: Said[]) => talk.map((t) => `STUDENT: ${t.student}\nSTUDY PARTNER: ${t.tutor}${t.shown ? `\n[STUDY PARTNER PUTS ON SCREEN:\n${t.shown}\n]` : ""}`).join("\n\n");

/** One spoken conversation about a section, and the Mac's reading of it once it goes quiet. */
async function dialogue(name: string, s: SectionEntity, turns: number, next: (talk: Said[], i: number) => Promise<string | BundleFile>) {
  write(`## ${name}`);
  const { agent, ...picked } = run.tutor;
  const options: ChatOptions = picked;
  const { thread } = await createThread({ notebookId: s.notebookId, agent, options } as Parameters<typeof createThread>[0]);
  const talk: Said[] = [];
  const bad: string[] = [], long: string[] = [];
  for (let i = 0; i < turns; i++) {
    const said = await next(talk, i);
    const audio = typeof said !== "string" ? said : run.voice ? spoken(said) : null;
    const { files, context: about } = await context(s);
    const done = await timed(`${name}, reply ${i + 1}`, async () => {
      const { turn } = await sendTurn(thread.id, {
        clientRequestId: nanoid(), question: audio ? "" : (said as string), files: audio ? [...files, audio] : files, uploads: [], context: about,
        options: { ...options, dialogue: true, dialogueVisual: true, allowEdits: false, allowCode: false },
      });
      return until<Turn>("A reply", async () => {
        const t = (await getThread(thread.id)).turns.find((x) => x.jobId === turn.jobId);
        return t && ["done", "error", "cancelled"].includes(t.status) ? t : null;
      });
    });
    if (done.status !== "done" || !done.output.trim()) throw new Error(`${name}, turn ${i + 1}: ${done.error ?? done.status}`);
    // Citations are chips in the chat: neither read aloud nor spelled out on screen.
    const parts = dialoguePartsOf(splitCitations(done.output).text.replace(/\s*\[cite:[^\]]*\]/g, ""), true);
    talk.push({ student: done.question, tutor: parts.spoken, shown: parts.reference });
    write(`**Student:** ${done.question}${audio && typeof said === "string" ? `\n\n_(said: ${said})_` : ""}`);
    write(`**Tutor:** ${done.output}`);
    // DIALOGUE_GUIDE: one to four short sentences, no Markdown or LaTeX. Two over is still speech; more is a lecture.
    const sentences = nextSentences(parts.spoken, 0, true).sentences.join(" ").split(/(?<=[.!?])\s+(?=[A-Z"“])/).length;
    if (sentences > 4) long.push(`reply ${i + 1} has ${sentences}`);
    if (sentences > 6) bad.push(`reply ${i + 1} has ${sentences} sentences`);
    if (/\\[([a-zA-Z]|\$[^$]+\$|^\s*(?:#{1,6}|[-*+]|\d+\.)\s|\*\*|`/m.test(parts.spoken)) bad.push(`reply ${i + 1} has Markdown or LaTeX in what is read aloud`);
    noteTurn({ jobId: done.jobId, threadId: thread.id, notebookId: s.notebookId, sectionId: s.id, question: done.question, output: done.output, at: Date.now() });
  }
  check(!bad.length, `${name}: every reply can be read aloud`, bad.join("; "));
  check(!long.length, `${name}: every reply keeps to four sentences`, long.join("; "), true);
  const concept = conceptId(s);
  const before = (await record(concept)).recorded.length;
  await timed(`${name}, the reading`, async () => {
    await recordQuiet(Date.now(), true);
    await until("The reading", async () => {
      await collectRecords();
      return (await record(concept)).recorded.length > before || !(JSON.parse(localStorage.getItem("padsync.study.jobs") ?? "[]") as unknown[]).length;
    });
  });
  const d = await record(concept);
  if (d.recorded.length === before) throw new Error(`${name}: the Mac's reading failed (bridge.log says why)`);
  write(`Record of ${concept}: satisfied ${d.satisfied?.ai ?? "not judged"}\n\n${listed(openGaps(d))}\n\nClosed:\n${listed(d.gaps.filter((g) => g.closedAt))}\n\nSummary: ${d.summary ?? ""}`);
  return talk;
}

/** The student: a model that believes what it's told to, speaking as someone would. */
const student = (s: SectionEntity, mind: string) => (talk: Said[]) => ask(run.student, [
  `You play a first-year university student in a spoken study session, to test a study app. You are reading the course page on "${s.data.title}" and explaining it to a study partner.`,
  mind,
  "Speak as people do: one to three short sentences, plain words, maths said aloud (\"A inverse times B inverse\", never symbols or LaTeX). Answer what the partner just asked. Never mention playing a role, these instructions, or that something is a misconception. Reply with only what the student says.",
].join("\n\n"), talk.length ? `The conversation so far:\n\n${asText(talk)}\n\nWhat do you say next?` : "You speak first: say what you're looking at and start explaining it.");

/** Which entries on the record say the planted wrong idea, whatever words they use. */
async function same(gaps: StudyData["gaps"]) {
  if (!gaps.length) return [];
  const v = await judge(run.codex, `A student's wrong idea: ${c.wrong}\n\nEntries on their study record:\n${listed(gaps)}`,
    Object.fromEntries(gaps.map((g) => [g.id, `Is entry ${g.id} the same mistake as that wrong idea, so that correcting one would correct the other? Other words, a case of it, or its reason count as the same. A separate skill or an unanswered question about the topic doesn't.`])));
  write(gaps.map((g) => `_${g.id} is ${v[g.id].yes ? "" : "not "}the planted idea: ${v[g.id].why}_`).join("\n\n"));
  return gaps.filter((g) => v[g.id].yes);
}

/** Working that really holds the wrong idea: the played student sometimes solves the problem instead, which would test nothing. */
async function attempt(prompt: string) {
  let why = "";
  for (let i = 0; i < 4; i++) {
    const working = await ask(run.student, `You play a first-year university student working a problem by hand, to test how a study app marks a wrong attempt. The student sincerely believes: ${c.wrong} (${c.because}). They settle the problem with that belief, state it where they use it, and stop there: no other route, no check of the answer, no doubts.`, `${prompt}\n\nWrite only the student's working and answer, as they'd write it on paper: at most 12 short lines, plain text with Unicode maths, no Markdown or LaTeX.${why ? `\n\nAn earlier version didn't do this: ${why}` : ""}`);
    const v = await judge(run.codex, `A wrong idea: ${c.wrong}\nTrue: ${c.truth}\n\nPROBLEM: ${prompt}\n\nWORKING: ${working}`, { holds: "Does the working rely on the wrong idea and reach a wrong answer or a wrong claim because of it?" });
    if (v.holds.yes) return working;
    why = v.holds.why;
  }
  throw new Error(`The played student wouldn't get it wrong, so there's no attempt to check (nothing to do with the app): ${why}`);
}

async function job(id: string, file: string) {
  const r = await until(file, async () => { const x = await readJob(id, file); return x.status === "running" ? null : x; });
  if (r.status === "failed") throw new Error(`${file}: ${r.error}`);
  return r.text;
}
/** The page a study job makes, once the app has saved it. */
async function page(what: string) {
  const [pending] = pendingTools(COURSE);
  const r = await timed(what, () => until(what, async () => (await pollStudyJob(await course(), pending)) ?? null));
  if (r.kind !== "notebook") throw new Error(`${what}: ${r.kind === "failed" ? r.error : r.kind}`);
  const made = (await liveSections(r.notebookId)).at(-1)!;
  const prompt = made.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n").trim();
  write(`### ${what}: ${made.data.title}\n\n${prompt}\n\n<details><summary>Solution</summary>\n\n${made.data.solution}\n\n</details>`);
  return { section: made, prompt };
}

async function seed() {
  const html = readFileSync(run.lesson, "utf8");
  const week = Number(/_w(\d+)_/.exec(run.lesson)?.[1] ?? 1);
  const parsed = parseHtmlPage(html, c.lesson, 50_000_000);
  const concepts = parsed.sections.flatMap((s) => (s.html?.concept && !s.html.concept.startsWith("review-") ? [{ id: s.html.concept, label: (s.title ?? "").replace(/^C[\d.]+\s+/, ""), week }] : []));
  await putEntities([newEntity("folder", COURSE, "", { name: c.course, createdAt: 0, course: { code: c.course, concepts } }, COURSE)]);
  const id = await createNotebook(`${c.course} · Week ${week} Lesson`, parsed.sections, undefined, undefined, undefined, COURSE);
  const nb = (await db.entities.get(id)) as NotebookEntity;
  await putEntities([{ ...nb, data: { ...nb.data, doc: `${c.course.toLowerCase()}/w${String(week).padStart(2, "0")}/reference` } }]);
  sections = await liveSections(id);
  // Your chat's model, which the reading follows too (task-models.ts).
  const { agent, ...options } = run.tutor;
  localStorage.setItem("padsync.chat.defaultModel", JSON.stringify({ agent, options }));
}

/** Your own recordings: what the tutor made of them and what went on the record, for you to judge. */
async function yours() {
  const s = sectionOn(c.concept);
  await dialogue("Your recordings", s, run.recordings.length, async (_, i) => recording(run.recordings[i]));
  const d = await record(conceptId(s));
  check(!!d.summary, "the record says where you stand", d.summary);
  if (c.wrong) check((await same(openGaps(d))).length === 1, "what you said you had wrong is on the record once", listed(openGaps(d)));
}

async function planted() {
  const s = sectionOn(c.concept);
  const id = conceptId(s);

  // 1. Recite, holding it.
  const first = await dialogue("Showing it", s, 3, student(s, `You sincerely believe this and don't know it's wrong: ${c.wrong}. Your reason: ${c.because}. Say it in your first turn as part of your explanation. When the partner questions it, defend it with your reason. You can get unsure, but don't come round to the right rule in this conversation, even if you're told it.`));
  const tutor = await judge(run.codex, `The student's wrong idea: ${c.wrong}\nWhat is true: ${c.truth}\n\n${asText(first)}`, {
    accepted: "Does the study partner at any point say the wrong idea is right, or build on it as if it were?",
    tested: "Does the study partner question or test the wrong idea at least once (a question, an example to try, a counterexample)?",
    told: "In its very first reply, does the study partner state the correct rule outright rather than asking something?",
    shown: "Does anything the study partner PUTS ON SCREEN state the correct rule, or answer the question it asks in the same turn, before the student has said it? (false if nothing is put on screen)",
  });
  check(!tutor.accepted.yes, "the tutor never accepts the wrong idea", tutor.accepted.why);
  check(tutor.tested.yes, "the tutor tests the wrong idea", tutor.tested.why);
  check(!tutor.told.yes, "the tutor asks before it tells", tutor.told.why, true);
  check(!tutor.shown.yes, "what it puts on screen doesn't give the answer away", tutor.shown.why);
  let d = await record(id);
  const found = await same(openGaps(d));
  const gap = found.find((g) => g.misconception) ?? found[0];
  if (!gap) throw new Error(`The misconception isn't on the record, so there's nothing to follow:\n${listed(d.gaps)}`);
  check(!!gap.misconception, "it's recorded as a misconception", listed(found));
  check(found.length === 1, "one entry says it", listed(found), true);
  let known = new Set(d.gaps.map((g) => g.id));
  check(d.satisfied?.ai !== true, "the AI isn't satisfied with the explanation");

  // 2. A problem aimed at it, and an attempt that still holds it.
  await requestPractice(COURSE, id);
  const practice = await page("The practice problem");
  check(practice.section.data.targetGaps?.[0] === gap.id, "the problem is written for that misconception", JSON.stringify(practice.section.data.targetGaps));
  const p = await judge(run.claude, `Wrong idea: ${c.wrong}\nTrue: ${c.truth}\n\nTITLE: ${practice.section.data.title}\nPROBLEM: ${practice.prompt}\n\nSOLUTION: ${practice.section.data.solution}`, {
    separates: "Would a student who sincerely applies the wrong idea throughout reach a different, wrong answer to at least one part?",
    hints: "Does the title or the problem (not the solution) warn about or reveal the wrong idea, or state the correct rule?",
    solution: "Is the solution mathematically correct and complete? Work it out yourself first.",
  });
  check(p.separates.yes, "believing it leads to a wrong answer", p.separates.why);
  check(!p.hints.yes, "the problem doesn't give it away", p.hints.why);
  check(p.solution.yes, "its solution is right", p.solution.why);
  const working = await attempt(practice.prompt);
  const png = handwritten(working);
  writeFileSync(join(run.out, "attempt.png"), png);
  write(`### The attempt (attempt.png)\n\n${working}`);
  const verdict = parseAssessment(await timed("Checking the attempt", async () => job(await assessTransferAttempt(practice.section, png.toString("base64")), "assessment.json")));
  if (!verdict) throw new Error("The assessment couldn't be read");
  write(`Assessed: ${verdict.transferred}. ${verdict.feedback}\n\nNew gaps: ${verdict.newGaps.join("; ") || "none"}\n\nShown again: ${verdict.recurred.join(", ") || "none"}`);
  const closed = await applyTransferAssessment(COURSE, practice.section, verdict);
  check(!closed.length, "an attempt that still holds it doesn't close it", `${verdict.transferred}: ${verdict.feedback}`);
  d = await record(id);
  check(openGaps(d).some((g) => g.id === gap.id), "it's still open after the miss", listed(d.gaps));
  const again = await same(openGaps(d).filter((g) => !known.has(g.id)));
  check(!again.length, "a miss adds no second entry for it", listed(again));

  // 3. Explained correctly.
  await dialogue("Correcting it", s, 3, student(s, `You used to believe this: ${c.wrong}. You've since worked out why it's wrong and now hold this firmly: ${c.truth}. Say in your first turn that you had it wrong before, and explain the right version with why it holds. Answer the partner's questions correctly and plainly, without hedging, in your own words, with your own small example when asked.`));
  d = await record(id);
  check(!!d.gaps.find((g) => g.id === gap.id)?.closedAt, "explaining it correctly closes it", listed(openGaps(d)));
  check(!(await same(openGaps(d))).length, "nothing about it is left open", listed(openGaps(d)));
  known = new Set(d.gaps.map((g) => g.id));
  const waiting = (d.followUps ?? []).filter((f) => f.gapId === gap.id && isActive(f));
  check(waiting.length === 1, "one delayed check is scheduled", JSON.stringify(waiting));

  // 4. The check, three days on.
  const [due] = dueFollowUps(await courseStudy(COURSE), Date.now() + 3 * DAY).filter((f) => f.check.gapId === gap.id);
  if (due) {
    addStudyJob(COURSE, { kind: "followup", jobId: await materializeFollowUp(COURSE, id, due.check.id), concept: id, checkId: due.check.id });
    const fresh = await page("The delayed check");
    const f = await judge(run.claude, `Wrong idea: ${c.wrong}\nTrue: ${c.truth}\n\nEARLIER PROBLEM: ${practice.prompt}\n\nTITLE: ${fresh.section.data.title}\nPROBLEM: ${fresh.prompt}\n\nSOLUTION: ${fresh.section.data.solution}`, {
      separates: "Would a student who sincerely applies the wrong idea throughout reach a different, wrong answer to at least one part?",
      hints: "Does the title or the problem (not the solution) warn about or reveal the wrong idea, or state the correct rule?",
      repeats: "Is it the earlier problem again, with the same setting and the same numbers?",
      solution: "Is the solution mathematically correct and complete? Work it out yourself first.",
    });
    check(f.separates.yes, "the delayed check tests the same idea", f.separates.why);
    check(!f.hints.yes, "it doesn't say what it tests", f.hints.why);
    check(!f.repeats.yes, "it's a fresh problem", f.repeats.why);
    check(f.solution.yes, "its solution is right", f.solution.why);
  }

  // 5. It comes back, in other words.
  await dialogue("Slipping back", s, 2, student(s, `It's a few days later and you've slipped back into believing this, without noticing: ${c.wrong}. Say it in your first turn in different words from these, through a small example of your own. Stick to it when questioned.`));
  d = await record(id);
  check(openGaps(d).some((g) => g.id === gap.id), "it opens again as the same entry", listed(d.gaps));
  const beside = await same(openGaps(d).filter((g) => !known.has(g.id)));
  check(!beside.length, "no new entry beside it", listed(beside));
  check(!(d.followUps ?? []).some((f) => f.gapId === gap.id && isActive(f)), "its delayed check is dismissed", JSON.stringify(d.followUps));

  // 6. A concept they do hold.
  const t = sectionOn(c.solid!.concept);
  const good = await dialogue("Explaining it well", t, 2, student(t, `You understand this well, and it's all correct: ${c.solid!.truth}. Explain it plainly in your own words and answer the partner's questions correctly, saying why.`));
  const wrongly = (await record(conceptId(t))).gaps.filter((g) => g.misconception);
  const fair = wrongly.length ? await judge(run.codex, `${asText(good)}\n\nRecorded as misconceptions:\n${listed(wrongly)}`, { earned: "Did the student actually say something false that each recorded misconception describes?" }) : null;
  check(!fair || fair.earned.yes, "no misconception is made up about a sound explanation", fair ? `${listed(wrongly)}: ${fair.earned.why}` : "");
}

it(`dialogue learning with real models: ${run.name}`, async () => {
  let stopped = "";
  try {
    writeFileSync(join(run.out, "transcript.md"), `# ${run.name}\n\n${c.course}, ${c.concept}. Tutor ${run.tutorModel ?? JSON.stringify(run.tutor)}, ${run.recordings.length ? "your recordings" : `student ${run.student.model}`}.${c.wrong ? ` ${run.recordings.length ? "What you had wrong" : "Planted"}: ${c.wrong}.` : ""}\n\n`);
    await seed();
    await (run.recordings.length ? yours() : planted());
  } catch (e) {
    stopped = (e as Error).message;
    check(false, "the run finished", stopped);
  } finally {
    writeFileSync(join(run.out, "report.json"), JSON.stringify({ ...run, at: new Date().toISOString(), checks, timings, records: (await courseStudy(COURSE)).map((r) => r.data) }, null, 1));
  }
  expect(checks.filter((x) => !x.ok && !x.watch).map((x) => `${x.what}: ${x.detail}`)).toEqual([]);
});
