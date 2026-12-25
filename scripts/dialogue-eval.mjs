#!/usr/bin/env node
// Dialogue learning, start to finish, with real models on a real Lesson of yours: a student with a
// planted misconception talks to the tutor, and the study record, the practice, its assessment and
// the delayed check are followed through (docs/developer/11-studying.md, "The same, with real models").
// It uses this Mac's Claude and Codex logins, takes about six minutes, and never touches p.siew.dev.
//
//   node scripts/dialogue-eval.mjs                     the first case in tests/eval/cases.mjs
//   node scripts/dialogue-eval.mjs antisymmetric       one by name (several run side by side)
//   node scripts/dialogue-eval.mjs --all
//   node scripts/dialogue-eval.mjs --voice             the student speaks, through speech recognition
//   node scripts/dialogue-eval.mjs --recording memo.m4a --concept "Inverse of a matrix" [--thought "what I had wrong"]
//
// --recording (again for each further turn) sends your own voice instead of the played student.
// --tutor claude:opus or codex:<model> picks the tutor, else the login's default; --account
// claude_work the Claude login, else the first that answers. Lessons come from --lesson, or
// ~/padsync-eval, where the first run copies the one it uses to dialogue/lessons so later runs compare.
// Each run leaves transcript.md and report.json in ~/padsync-eval/dialogue. Exits 1 if a check failed.
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { agentCommand, runAgent } from "../bridge/lib.ts";
import { CASES } from "../tests/eval/cases.mjs";
import { cleanEnv } from "../tests/eval/env.mjs";

const { values: v, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    all: { type: "boolean" }, voice: { type: "boolean" }, recording: { type: "string", multiple: true }, concept: { type: "string" },
    thought: { type: "string" }, tutor: { type: "string" }, account: { type: "string" }, lesson: { type: "string" },
  },
});
const finish = (r) => { console.log(JSON.stringify(r)); process.exit(r.ok ? 0 : 1); };
const fail = (next) => finish({ ok: false, next });
const repo = path.resolve(import.meta.dirname, "..");
const evals = path.join(homedir(), "padsync-eval");
const home = path.join(evals, "dialogue");
const pins = path.join(home, "lessons");

const recordings = (v.recording ?? []).map((f) => path.resolve(f));
for (const f of recordings) if (!existsSync(f)) fail(`No recording at ${f}.`);
if (recordings.length && !v.concept) fail('Say what the recording is about: --concept "Inverse of a matrix".');
const names = recordings.length ? ["recording"] : v.all ? Object.keys(CASES) : positionals.length ? positionals : [Object.keys(CASES)[0]];
for (const n of names) if (n !== "recording" && !CASES[n]) fail(`No case ${n}. There are: ${Object.keys(CASES).join(", ")}.`);

const lessons = (dir) => (existsSync(dir) ? readdirSync(dir, { recursive: true }).filter((f) => f.endsWith("_reference.html")).map((f) => path.join(dir, f)) : [])
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
const has = (file, title) => [...readFileSync(file, "utf8").matchAll(/data-concept="[^"]+" data-title="([^"]*)"/g)].some((m) => m[1].toLowerCase().includes(title.toLowerCase()));
/** The Lesson with this concept: the one given, the copy an earlier run kept, or the newest. */
function lessonFor(concept, name) {
  if (v.lesson) return path.resolve(v.lesson);
  const fits = (f) => (!name || path.basename(f) === name) && has(f, concept);
  const kept = lessons(pins).find(fits);
  if (kept) return kept;
  const file = lessons(evals).find(fits);
  if (!file) fail(`No Lesson in ${evals} has a section called "${concept}". Pass one with --lesson <file.html> (scripts/pipeline-eval.ts writes them).`);
  mkdirSync(pins, { recursive: true });
  const copy = path.join(pins, path.basename(file));
  if (existsSync(copy)) return file;
  copyFileSync(file, copy);
  return copy;
}

const [agent, model] = (v.tutor ?? "claude").split(":");
if (!["claude", "codex"].includes(agent)) fail("--tutor is claude or codex, with :<model> after it if you like.");
/** Whether a login answers, and with which model when it says. */
async function answers(who, dir, m) {
  let used = null;
  const r = await runAgent({
    cwd: "/tmp", prompt: "Reply with the word ready.", command: agentCommand(who, { noTools: true, lean: true }, false, { model: m, effort: "low" }), timeoutMs: 60_000, onText: () => {},
    env: { ...cleanEnv(), ...(dir ? { CLAUDE_CONFIG_DIR: dir } : {}) },
    onLine: (line) => { used ??= /"subtype":"init".*?"model":"([^"]+)"/.exec(line)?.[1] ?? null; },
  });
  if (r.status !== "done") console.log(`${dir ? path.basename(dir) : who}: ${r.error ?? r.status}`);
  return r.status === "done" && { model: used };
}
const profile = (id) => (id === "claude" ? undefined : path.join(homedir(), `.${id}`));
let account = null, reply = false;
for (const id of v.account ? [v.account] : ["claude", "claude_work"]) {
  if (profile(id) && !existsSync(profile(id))) continue;
  reply = await answers("claude", profile(id), agent === "claude" ? model : undefined);
  if (reply) { account = id; break; }
}
if (!account) fail("No Claude login answers on this Mac: run claude and sign in.");
const codex = await answers("codex", undefined, agent === "codex" ? model : undefined);
if (!codex) fail("Codex doesn't answer on this Mac: run codex login. It writes the practice and judges Claude's side.");
const login = account === "claude" ? {} : { account };
const tutor = { agent, ...(model ? { model } : {}), ...(agent === "claude" ? login : {}) };
const tutorModel = model ?? (agent === "claude" ? reply.model : null);
const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
console.log(`Claude login: ${account}. Tutor: ${agent} ${tutorModel ?? "(its default model)"}.`);

const results = await Promise.all(names.map(async (name) => {
  const c = name === "recording" ? { concept: v.concept, wrong: v.thought } : CASES[name];
  const lesson = lessonFor(c.concept, c.lesson);
  const out = path.join(home, `${stamp}-${name}`);
  mkdirSync(out, { recursive: true });
  const run = {
    name, out, lesson, tutor, tutorModel, voice: !!v.voice || recordings.length > 0, recordings,
    case: { ...c, lesson: path.basename(lesson), course: c.course ?? path.basename(lesson).split("_")[0].toUpperCase() },
    student: { agent: "claude", model: "sonnet", effort: "low", ...login },
    claude: { agent: "claude", model: "opus", effort: "medium", ...login }, codex: { agent: "codex", effort: "medium" },
  };
  const code = await new Promise((done) => spawn("npx", ["vitest", "run", "--config", "vitest.eval.config.mts"], { cwd: repo, stdio: "inherit", env: { ...process.env, PADSYNC_DIALOGUE_EVAL: JSON.stringify(run) } }).once("exit", done));
  const report = path.join(out, "report.json");
  const checks = existsSync(report) ? JSON.parse(readFileSync(report, "utf8")).checks : [];
  return { name, ok: code === 0, passed: checks.filter((x) => x.ok).length, checks: checks.length, failed: checks.filter((x) => !x.ok && !x.watch).map((x) => x.what), watch: checks.filter((x) => !x.ok && x.watch).map((x) => x.what), transcript: path.join(out, "transcript.md") };
}));
finish({ ok: results.every((r) => r.ok), results });
