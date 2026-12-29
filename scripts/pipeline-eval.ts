// Runs the source pipeline (bridge/pipeline.ts) on a real course folder without padSync, to look at
// what it makes and compare versions (docs/developer/10-courses-and-pipeline.md, "Checking quality"). Keeps its own approved
// tree and processed sources in --out, and writes the week's pages there as HTML files.
//
//   node scripts/pipeline-eval.ts CS1231S concepts --out ~/padsync-eval/cs1231s
//   node scripts/pipeline-eval.ts CS1231S process --only 'Lecture06|Relations|tut0[56]' --out …
//   node scripts/pipeline-eval.ts CS1231S pages --weeks 6 --out …
//   node scripts/pipeline-eval.ts compare ~/padsync-eval/before ~/padsync-eval/after [--weeks 6] [--weights signal.json] [--json]
//   node scripts/pipeline-eval.ts judge ~/padsync-eval/after                (plan 0.2)
//   node scripts/pipeline-eval.ts calibrate ~/padsync-eval/after person.json (plan 0.2)
//   node scripts/pipeline-eval.ts CS1231S tree-eval --runs 3 --reference tests/fixtures/trees/CS1231S.json --out … (plan 0.3)
//
// Use separate output directories with the same course, tree, sources and weeks. Keep cache
// conditions alike for timing. compare also takes explicit metrics.json or bridge result.json
// files. It exits 1 on concept regressions, 2 on an incomplete comparison, 0 otherwise.
// Use --weeks to explicitly compare a subset. Resource rows always describe the whole job.
// Each run writes metrics.json (bridge/report.ts): coverage, drop and rejection rates, reading
// time, and every model call with its time; `compare` prints what changed and which concepts got
// worse (heaviest first with --weights, a course's exported "Pages to improve" signal, plan 4.2).
// `judge` scores each concept's section on the rubric with a model of the other family; `calibrate`
// says whether to trust it. Every model call is printed as it runs, with what code kept of it;
// --stream also prints its thinking and text as they arrive.
//
// --agent claude|codex (default claude), --model, --effort, --teaching faithful|balanced|learning
// (default faithful, use the same mode for process and pages). Recordings are skipped (no
// speech model here). Generated caches stay under --out. --maxCalls with --maxTokens stops starting
// model calls once either is reached. Cached input counts, 0 allows none, and the result's
// "refused" lists what was stopped. --noActivities skips the interactive exercises the writer asks
// for: each costs two more calls with file tools. For a trial, --writerHint "…" adds a line to the
// writer's prompt and --without worked-example takes that rule of the app's out of it.

import { mkdir, mkdtemp, readdir, rename, rm, readFile, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { allOutputs } from "../bridge/course-workflow.ts";
import { WORK_EXAMPLES } from "../bridge/compose.ts";
import { inkTools } from "../bridge/handwriting.ts";
import { agentCommand, agentEnv, cleanOptions, runAgent, type Agent } from "../bridge/lib.ts";
import { extractPages, renderPdfPages, renderFigure, runExtract, runPipeline, type AgentTask, type Concept, type PipelineSource, type Week } from "../bridge/pipeline.ts";
import { COURSE_RE, defaultSourcesRoot, scanCourse } from "../bridge/sources.ts";
import { RetryWithFiles } from "../bridge/pipeline-fallback.ts";
import { buildDirectJsonPrompt, canDirectJson, parseJsonOutput, validExtraction } from "../bridge/pipeline-opt.ts";
import { pipelineMeter, type PipelineUsage } from "../bridge/pipeline-tokens.ts";
import { readingFiles } from "../bridge/reading-input.ts";
import { compareMetrics, metricsOf, scoreCoverage, type EvalMetrics } from "../bridge/report.ts";
import { agreement, checkJudgement, compareJudgements, judgeMeans, judgePrompt, sectionsOf, type Judgement } from "../bridge/judge.ts";
import { limitEvaluation, type EvalTask } from "./eval-limit.ts";
import { scoreTree, stability, TREE_BAR } from "../bridge/tree-eval.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    root: { type: "string" },
    maxCalls: { type: "string" },
    maxTokens: { type: "string" },
    writerHint: { type: "string" },
    without: { type: "string" },
    lightBreakdown: { type: "boolean" },
    smallParts: { type: "boolean" },
    noActivities: { type: "boolean" },
    selectOnly: { type: "boolean" },
    out: { type: "string" },
    only: { type: "string" },
    weeks: { type: "string" },
    teaching: { type: "string" },
    json: { type: "boolean" },
    note: { type: "string" },
    agent: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    stream: { type: "boolean", default: false },
    weights: { type: "string" },
    runs: { type: "string", default: "3" },
    reference: { type: "string" },
  },
});
const home = (p: string) => p.replace(/^~(?=\/|$)/, homedir());
const readJson = async <T>(p: string): Promise<T> => JSON.parse(await readFile(home(p), "utf8")) as T;
const missingFile = (e: unknown) => (e as NodeJS.ErrnoException).code === "ENOENT";
function weekSelection() {
  if (values.weeks === undefined) return;
  const parts = values.weeks.split(",").map(w => w.trim());
  if (parts.some(w => !/^\d+$/.test(w) || !Number.isSafeInteger(Number(w)))) throw new Error("Use --weeks with week numbers, such as --weeks 5,6.");
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

// ── Model calls, printed as they go ────────────────────────────────────────────────────────────
if (positionals[0] === "score") {
  const [, run, review] = positionals;
  if (!run || !review) throw new Error("Usage: pipeline-eval.ts score <metrics.json or result.json> <reviewed-ids.json>");
  const {report, tokenUsage} = await readJson<{report: EvalMetrics["report"]; tokenUsage?: PipelineUsage}>(run);
  if (!report || !tokenUsage) throw new Error("Scoring requires a generation report and measured usage.");
  console.log(JSON.stringify(scoreCoverage(report, tokenUsage, await readJson(review)), null, 2));
  process.exit(0);
}

const meter = pipelineMeter();
let calls = 0;
const timings: NonNullable<EvalMetrics["calls"]> = [];
/** Codex answers in one request where the app has it do so (bridge/padsync-bridge.ts). Given file
 * tools it sends its whole context again for every file it opens or writes. */
function makeTask(agent: Agent): EvalTask {
  const o = cleanOptions(agent, { model: values.model, effort: values.effort });
  return async ({ files: inputs, prompt, outFile, label, images, phase }, withFiles) => {
    const files = readingFiles(inputs, phase);
    const direct = agent === "codex" && !withFiles && canDirectJson(agent, false, files, images, phase);
    const dir = await mkdtemp(join(tmpdir(), "padsync-eval-"));
    calls++;
    const t0 = Date.now();
    console.log(`  … ${label}`);
    let shown = 0;
    const stream = (full: string) => {
      if (!values.stream) return;
      const fresh = full.slice(shown);
      shown = full.length;
      if (fresh.trim()) process.stdout.write(`\x1b[2m${fresh.replace(/\n/g, "\n      ")}\x1b[0m`);
    };
    try {
      for (const [name, data] of Object.entries(files)) {
        await mkdir(dirname(join(dir, name)), { recursive: true });
        await writeFile(join(dir, name), data);
      }
      await mkdir(join(dir, "out"));
      const options = values.lightBreakdown && phase === "breakdown" ? { ...o, effort: "low" as const } : o;
      const command = agentCommand(agent, { noTools: direct }, images?.length ? images : false, { ...options, allowEdits: !direct, allowCode: false, webSearch: false });
      const r = await runAgent({ cwd: dir, prompt: direct ? buildDirectJsonPrompt(prompt(dir), dir, files, outFile) : prompt(dir), command, timeoutMs: 30 * 60_000, onLine: meter.begin(agent, phase), onText: stream, onThinking: stream, env: agentEnv() as NodeJS.ProcessEnv });
      if (values.stream && shown) process.stdout.write("\n");
      if (r.status !== "done") throw new Error(`${label}: ${r.error ?? r.status}`);
      const text = direct ? r.output : await readFile(join(dir, "out", outFile), "utf8").catch(() => null);
      if (text === null) throw new Error(`${label}: no ${outFile} (it said: ${r.output.slice(-300)})`);
      const reply = readReply(text, direct);
      if (direct && !validExtraction(reply, phase, images)) throw new RetryWithFiles(`${label}: the direct reply isn't a valid ${outFile}`);
      console.log(`  ✓ ${label} (${Math.round((Date.now() - t0) / 1000)} s)`);
      return reply;
    } finally {
      timings.push({ label, ...(phase ? { phase } : {}), seconds: Math.round((Date.now() - t0) / 100) / 10 });
      await rm(dir, { recursive: true, force: true });
    }
  };
}
function readReply(text: string, direct: boolean) {
  try {
    return parseJsonOutput(text);
  } catch (e) {
    if (direct) return;
    throw e;
  }
}
const chooseAgent = (fallback: Agent): Agent => {
  const a = values.agent ?? fallback;
  if (a !== "codex" && a !== "claude") throw new Error("Choose codex or claude.");
  return a;
};
const outcome = (label: string, md: string) => console.log(`    ${label}:\n${md.split("\n").map((l) => `      ${l}`).join("\n")}`);

// ── compare ───────────────────────────────────────────────────────────────────────────────────
async function readJudgements(dir: string) {
  const file = join(dir, "judge.json");
  const raw = await readJson<unknown>(file).catch(e => {
    if (missingFile(e)) return undefined;
    throw new Error(`Cannot read ${file}: ${e.message}`);
  });
  if (raw === undefined) return;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error(`Expected scores by concept in ${file}.`);
  return checkJudgement(raw, Object.keys(raw));
}

async function readEvaluation(path: string) {
  const file = (await stat(home(path))).isDirectory() ? join(path, "metrics.json") : path;
  const run = await readJson<EvalMetrics>(file);
  if (!run?.step || !Array.isArray(run.report?.weeks) || !Array.isArray(run.report.sources))
    throw new Error(`${file} has no generation report. Supply metrics.json or a result.json with Lesson weeks.`);
  // A bridge result can be saved anywhere. Never pair it with a neighbouring job's scores.
  const scores = basename(file) === "metrics.json" ? await readJudgements(dirname(file)) : undefined;
  return { run, scores };
}

async function compare() {
  const [, a, b] = positionals;
  if (!a || !b) throw new Error("Usage: pipeline-eval.ts compare <baseline> <candidate> [--weeks 5,6] [--weights signal.json] [--json]");
  const left = await readEvaluation(a);
  const right = await readEvaluation(b);
  const signal = values.weights ? await readJson<{ course?: string; concepts: Record<string, number> }>(values.weights) : undefined;
  if (signal?.course && left.run.course && signal.course.toLowerCase() !== left.run.course.toLowerCase())
    throw new Error("Choose struggle weights from the course being compared.");
  const weights = signal?.concepts;
  const result = compareMetrics(left.run, right.run, weights, weekSelection());
  const { lines, issues, worse } = result;
  const describe = (r: EvalMetrics) => [r.course || "course unknown", r.step, r.teaching, r.agent, r.model, r.effort, r.at].filter(Boolean).join(" · ");
  lines.unshift("Baseline   " + describe(left.run), "Candidate  " + describe(right.run));
  const judged = left.scores || right.scores
    ? compareJudgements(left.scores ?? {}, right.scores ?? {}, result.concepts) : null;
  if (judged) {
    lines.push(`  Rubric hints on ${judged.paired} paired concepts. Calibrate against human scores before trusting them.`, ...judged.lines);
    if (judged.missingBefore.length) issues.push(`Missing or invalid baseline judgements for ${judged.missingBefore.join(", ")}. Check ${a}.`);
    if (judged.missingAfter.length) issues.push(`Missing or invalid candidate judgements for ${judged.missingAfter.join(", ")}. Check ${b}.`);
    worse.push(...judged.worse);
    if (weights) {
      const weight = (line: string) => weights[line.split(/[: ]/)[0]] ?? 0;
      worse.sort((x, y) => weight(y) - weight(x));
    }
  } else lines.push("  Structural checks only. No paired rubric scores. Review the Lessons for correctness.");
  const exitCode = worse.length ? 1 : issues.length ? 2 : 0;
  if (values.json) console.log(JSON.stringify({ ...result, judged, exitCode }, null, 2));
  else {
    console.log(lines.join("\n"));
    for (const issue of issues) console.log(`Incomplete: ${issue}`);
    if (worse.length) console.log(`\n${worse.length} regression(s):\n${worse.map(w => "  " + w).join("\n")}`);
    else if (!issues.length) console.log("\nNo regressions detected in the compared concept checks.");
  }
  return exitCode;
}

if (positionals[0] === "compare") {
  try {
    process.exitCode = await compare();
  } catch (e) {
    const error = (e as Error).message;
    if (values.json) console.log(JSON.stringify({ error, exitCode: 2 }));
    else console.error(`Cannot compare: ${error}`);
    process.exitCode = 2;
  }
  // Flush long course reports when stdout is a pipe.
  await new Promise<void>(resolve => process.stdout.write("", () => resolve()));
  process.exit();
}

// ── judge (plan 0.2) ──────────────────────────────────────────────────────────────────────────
if (positionals[0] === "judge") {
  if (!positionals[1]) throw new Error("Usage: pipeline-eval.ts judge <run directory>");
  const dir = home(positionals[1]);
  const metrics = await readJson<EvalMetrics>(join(dir, "metrics.json")).catch(e => {
    if (missingFile(e)) return;
    throw e;
  });
  // Another family than the writer's, so the judge doesn't share its blind spots.
  const writer = metrics?.agent;
  const agent = chooseAgent(writer === "codex" ? "claude" : "codex");
  if (agent === writer) console.log(`note: judging with ${agent}, the writer's own family; --agent picks another`);
  const task = makeTask(agent);
  // A pages run leaves other weeks' HTML in the output directory.
  const weeks = metrics?.report.weeks;
  const files = (await readdir(dir)).filter(f => {
    const match = f.match(/_w(\d+)_reference\.html$/);
    return match && (!weeks || weeks.some(w => w.week === Number(match[1])));
  }).sort();
  const sections = (await Promise.all(files.map(async f => sectionsOf(await readFile(join(dir, f), "utf8"))))).flat();
  const ids = new Set(sections.map(s => s.concept));
  if (!ids.size) throw new Error("No Lesson sections to judge. Render pages for the selected weeks first.");
  const expected = weeks?.flatMap(w => w.concepts.map(c => c.concept));
  if (ids.size !== sections.length || expected && (ids.size !== expected.length || expected.some(id => !ids.has(id))))
    throw new Error("Lesson HTML does not match the reported concepts. Render in a separate run directory before judging.");
  const out: Record<string, Judgement> = {};
  for (let i = 0; i < sections.length; i += 4) {
    const batch = sections.slice(i, i + 4);
    const raw = await task({ label: `Judge ${batch.map((s) => s.concept).join(", ")}`, phase: "judge", files: { "sections.json": JSON.stringify(batch, null, 1) }, outFile: "judge.json", prompt: (d) => judgePrompt(join(d, "sections.json")) });
    const got = checkJudgement(raw, batch.map((s) => s.concept));
    for (const s of batch) {
      if (!got[s.concept]) console.log(`    ${s.concept}: the judgement was malformed; left out`);
      else {
        const zeros = Object.entries(got[s.concept]).filter(([, v]) => v.score === 0);
        console.log(`    ${s.concept} ${s.title}: ${Object.values(got[s.concept]).map((v) => v.score).join(" ")}${zeros.length ? ` — 0 on ${zeros.map(([k, v]) => `${k} (${v.why})`).join("; ")}` : ""}`);
      }
    }
    Object.assign(out, got);
  }
  await writeFile(join(dir, "judge.json"), JSON.stringify(out, null, 1));
  console.log(`\njudged ${Object.keys(out).length} of ${sections.length} sections with ${agent}: ${Object.entries(judgeMeans(out)).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
  process.exit(Object.keys(out).length === sections.length ? 0 : 1);
}

// ── calibrate (plan 0.2) ──────────────────────────────────────────────────────────────────────
if (positionals[0] === "calibrate") {
  const [, dir, person] = positionals;
  if (!dir || !person) {
    console.error("usage: node scripts/pipeline-eval.ts calibrate <dir with judge.json> <person.json: { \"C5.1\": { \"factualAccuracy\": 2, … } }>");
    process.exit(2);
  }
  const a = agreement(await readJudgements(dir) ?? {}, await readJson(person));
  console.log(`${a.pairs} of ${a.pairs + a.missing.length} scores compared${a.pairs ? ` · ${Math.round(a.withinOne * 1000) / 10}% within one point` : ""}`);
  if (a.missing.length) console.log(`Missing or invalid judge scores: ${a.missing.join(", ")}. Check judge.json for this run.`);
  if (a.missedZeros.length) console.log(`Missed the person's 0 on ${a.missedZeros.join(", ")}.`);
  console.log(a.trusted ? "Trusted: at least 20 scores, 85% within one, every 0 caught." : "Not trusted yet: compare all supplied scores (at least 20), with 85% within one point and every 0 caught.");
  process.exit(a.trusted ? 0 : 1);
}

// ── A course ──────────────────────────────────────────────────────────────────────────────────
const [course, step] = positionals;
if (!COURSE_RE.test(course ?? "") || !["concepts", "process", "pages", "tree-eval"].includes(step ?? "")) {
  console.error("usage: node scripts/pipeline-eval.ts <course> concepts|process|pages|tree-eval [--only regex] [--weeks 5,6] [--stream] --out <dir>");
  process.exit(2);
}
const out = home(values.out ?? join(homedir(), "padsync-eval", course.toLowerCase()));
const weeksToRender = weekSelection();
if (step === "pages" && !weeksToRender) throw new Error("Choose Lesson weeks with --weeks 5,6.");
if (step !== "pages" && weeksToRender) throw new Error("Use --weeks with pages. Select process inputs with --only.");
if (step !== "process" && values.only) throw new Error("Use --only with process. Select pages with --weeks.");
const teaching = values.teaching ?? "faithful";
if (!["faithful", "balanced", "learning"].includes(teaching)) throw new Error("Choose --teaching faithful, balanced or learning.");
await mkdir(out, { recursive: true });

interface State { course?: string; concepts: Concept[]; weeks: Week[]; processed: Record<string, string> }
const statePath = join(out, "state.json");
const state: State = JSON.parse(await readFile(statePath, "utf8").catch(() => '{"concepts":[],"weeks":[],"processed":{}}'));
if (state.course && state.course !== course) throw new Error(`This output belongs to ${state.course}. Choose a different --out directory.`);
state.course = course;

const root = values.root ? home(values.root) : defaultSourcesRoot();
const scan = await scanCourse(course, { root });
if (!scan.found) throw new Error(`no folder ${course} under ${root}`);
const sources: PipelineSource[] = scan.files.map((f) => ({
  id: `ps-${createHash("sha256").update(f.path).digest("hex").slice(0, 16)}`, path: f.path, name: f.path.split("/").pop()!, fingerprint: f.sha256, class: f.class, modifiedAt: f.mtime,
  ...(state.processed[f.path] === f.sha256 ? { state: "processed" as const, processed: f.sha256 } : { state: "new" as const }),
}));

const agent = chooseAgent("claude");
if (values.without !== undefined && values.without !== "worked-example") throw new Error("Choose --without worked-example.");
if (values.without && values.writerHint) throw new Error("Change one thing at a time: --writerHint or --without.");
const change = values.without ? (prompt: string) => prompt.replace(WORK_EXAMPLES + "\n\n", "") : values.writerHint;
const refused: { label: string; phase?: string; reason: string }[] = [];
const task = values.maxCalls || values.maxTokens || change
  ? limitEvaluation(makeTask(agent), meter.result, Number(values.maxCalls), Number(values.maxTokens), change,
    ({ label, phase }, reason) => refused.push({ label, phase, reason }))
  : makeTask(agent);
// The app's one retry. It goes through the same limits and meter as a first call.
const ask: AgentTask = (t) => task(t).catch((e) => {
  if (!(e instanceof RetryWithFiles)) throw e;
  console.log(`  ↻ ${e.message}, retrying with files`);
  return task(t, true);
});
const deps = (cacheDir: string) => ({
  root,
  cacheDir,
  agent: ask,
  // As the app does: cuts out the drawings a Lesson shows and answers the writer's requests. Source-faithful
  // would also start reading handwriting with these, in calls of its own.
  ink: teaching === "faithful" ? undefined : inkTools("uv"),
  layouts: async (file: string, numbers: number[]) => JSON.parse(await runExtract(["layouts", file, ...numbers.map(String)], "uv")),
  pdfPages: (file: string, numbers: number[], side?: number, crops?: Map<number, number>) => renderPdfPages(file, numbers, undefined, undefined, side, crops),
  slides: (file: string, numbers: number[]) => renderPdfPages(file, numbers, undefined, undefined, 1100),
  extract: (file: string) => extractPages(file),
  figure: (file: string, page: number, o: string) => renderFigure(file, page, o),
  progress: (line: string) => console.log(line),
  outcome,
});

// ── tree-eval (plan 0.3) ──────────────────────────────────────────────────────────────────────
if (step === "tree-eval") {
  const runs = Math.max(1, Math.min(10, Number(values.runs) || 3));
  const reference = values.reference ? await readJson<{ concepts: Concept[] }>(values.reference) : null;
  const trees: Concept[][] = [];
  for (let i = 0; i < runs; i++) {
    console.log(`\nproposal ${i + 1} of ${runs}`);
    // Each from nothing approved; the text cache is shared so files are read once.
    const res = await runPipeline({ version: 1, course, step: "concepts", concepts: [], weeks: [], sources }, deps(join(out, "cache")));
    trees.push(res.proposal?.concepts ?? []);
    await writeFile(join(out, `tree-${i + 1}.md`), (res.proposal?.concepts ?? []).map((c) => `${"  ".repeat(c.id.split(".").length - 1)}- ${c.id} ${c.label}${c.week !== undefined ? ` (week ${c.week})` : ""}`).join("\n") + "\n");
  }
  const stable = stability(trees);
  const scores = reference ? trees.map((t) => scoreTree(reference.concepts, t)) : [];
  await writeFile(join(out, "tree-eval.json"), JSON.stringify({ at: new Date().toISOString(), agent, runs, stability: stable, scores }, null, 1));
  console.log(`\nstability across ${runs} proposals: ${Math.round(stable * 1000) / 10}% of concepts shared (bar ${TREE_BAR.stability * 100}%)`);
  for (const [i, s] of scores.entries()) {
    console.log(`proposal ${i + 1}: recall ${Math.round(s.recall * 1000) / 10}% (bar ${TREE_BAR.recall * 100}%) · precision ${Math.round(s.precision * 1000) / 10}% · weeks right ${Math.round(s.weekAccuracy * 1000) / 10}% · ${s.proposed} concepts, by depth ${JSON.stringify(s.perDepth)}`);
    if (s.missed.length) console.log(`  missed (check by hand: the label may differ): ${s.missed.join("; ")}`);
    if (s.extra.length) console.log(`  not in the reference: ${s.extra.join("; ")}`);
  }
  if (!reference) console.log("no --reference: only stability was measured (tests/fixtures/trees/README.md says how to write one)");
  const ok = stable >= TREE_BAR.stability && scores.every((s) => s.recall >= TREE_BAR.recall);
  console.log(ok ? "\nThe recipe clears the bar." : "\nBelow the bar: change the concepts recipe before trusting its trees.");
  process.exit(ok ? 0 : 1);
}

const only = values.only ? new RegExp(values.only, "i") : null;
const started = Date.now();
const res = await runPipeline(
  {
    version: 1, course, teaching, quality: {}, step, concepts: state.concepts, weeks: state.weeks, sources,
    ...(step === "process" ? { only: sources.filter((s) => !only || only.test(s.path)).filter((s) => s.class !== "video").map((s) => s.id) } : {}),
    weeksToRender,
    ...(values.note ? { note: values.note } : {}),
    ...(values.smallParts ? { smallParts: true } : {}),
    ...(values.selectOnly ? { commentary: false } : {}),
    ...(values.noActivities ? { outputs: { ...allOutputs, practice: false } } : {}),
  },
  deps(join(out, "cache")),
);
const { model, effort } = cleanOptions(agent, { model: values.model, effort: values.effort });
const run = { at: new Date().toISOString(), agent, model, effort, teaching, weeksToRender, only: values.only,
  elapsedMs: Date.now() - started, tokenUsage: meter.result(), calls: timings, ...(refused.length ? { refused } : {}) };

if (res.proposal) {
  state.concepts = res.proposal.concepts;
  state.weeks = res.proposal.weeks;
  await writeFile(join(out, "tree.md"), res.proposal.concepts.map((c) => `${"  ".repeat(c.id.split(".").length - 1)}- ${c.id} ${c.label}${c.week !== undefined ? ` (week ${c.week})` : ""}`).join("\n") + "\n");
}
for (const p of res.processed) {
  const s = sources.find((x) => x.id === p.id)!;
  state.processed[s.path] = p.fingerprint;
}
for (const p of res.pages) {
  await writeFile(join(out, `${p.doc.replace(/\//g, "_")}.html`), p.html);
  if (Object.keys(p.solutions).length) await writeFile(join(out, `${p.doc.replace(/\//g, "_")}.solutions.md`), Object.entries(p.solutions).map(([c, s]) => `## ${c}\n\n${s}`).join("\n\n"));
}
await writeFile(statePath, JSON.stringify(state, null, 1));
if (res.report) {
  const metrics: EvalMetrics = { ...run, course, step, metrics: metricsOf(res.report), report: res.report,
    failed: res.failed, deferredWeeks: res.deferredWeeks, staleWeeks: res.staleWeeks };
  // Keep old scores, but never apply them to newly generated Lessons with matching IDs.
  await rename(join(out, "judge.json"), join(out, `judge-before-${Date.now()}.json`)).catch(e => {
    if (!missingFile(e)) throw e;
  });
  await writeFile(join(out, "metrics.json"), JSON.stringify(metrics, null, 1));
  const m = metrics.metrics;
  const pct = (rate: number | null) => rate === null ? "n/a" : `${Math.round(rate * 1000) / 10}%`;
  console.log(`\nmetrics: ${m.written}/${m.concepts} concepts written · coverage ${Object.entries(m.coverage).map(([k, v]) => `${k} ${pct(v)}`).join(", ")} · ${pct(m.dropRate)} quotes dropped · ${pct(m.rejectRate)} section claims rejected · ${m.readingMinutes.mean} min mean reading`);
  const absent = weeksToRender?.filter(n => !metrics.report.weeks.some(w => w.week === n && w.concepts.length));
  if (absent?.length) {
    console.error(`No Lesson concepts for weeks ${absent.join(",")}. Check the tree and process the sources first.`);
    process.exitCode = 1;
  }
}
await writeFile(join(out, `result-${step}.json`), JSON.stringify({ ...res, ...run, pages: res.pages.map((p) => ({ doc: p.doc, bytes: p.html.length })) }, null, 1));
console.log(`\n${step}: ${calls} AI calls, ${run.elapsedMs / 1000} s. processed ${res.processed.length}, failed ${res.failed.length}, pages ${res.pages.length}`);
for (const f of res.failed) console.log(`  failed ${f.id}: ${f.error}`);
for (const w of res.warnings) console.log(`  note: ${w}`);

if (res.failed.length || res.deferredWeeks.length) process.exitCode = 1;
