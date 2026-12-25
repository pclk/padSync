// Runs the source pipeline (bridge/pipeline.ts) on a real course folder without padSync, to look at
// what it makes and compare versions (docs/developer/10-courses-and-pipeline.md, "Checking quality"). Keeps its own approved
// tree and processed sources in --out, and writes the week's pages there as HTML files.
//
//   node scripts/pipeline-eval.ts CS1231S concepts --out ~/padsync-eval/cs1231s
//   node scripts/pipeline-eval.ts CS1231S process --only 'Lecture06|Relations|tut0[56]' --out …
//   node scripts/pipeline-eval.ts CS1231S pages --weeks 6 --out …
//   node scripts/pipeline-eval.ts compare ~/padsync-eval/before ~/padsync-eval/after [--weights signal.json]
//   node scripts/pipeline-eval.ts judge ~/padsync-eval/after                (plan 0.2)
//   node scripts/pipeline-eval.ts calibrate ~/padsync-eval/after person.json (plan 0.2)
//   node scripts/pipeline-eval.ts CS1231S tree-eval --runs 3 --reference tests/fixtures/trees/CS1231S.json --out … (plan 0.3)
//
// Each run writes metrics.json (bridge/report.ts): coverage, drop and rejection rates, reading
// time, and every model call with its time; `compare` prints what changed and which concepts got
// worse (heaviest first with --weights, a course's exported "Pages to improve" signal, plan 4.2).
// `judge` scores each concept's section on the rubric with a model of the other family; `calibrate`
// says whether to trust it. Every model call is printed as it runs, with what code kept of it;
// --stream also prints its thinking and text as they arrive.
//
// --agent claude|codex (default claude), --model, --effort. Recordings are skipped (no
// speech model here). Generated caches stay under --out.

import { mkdir, mkdtemp, readdir, rm, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { agentCommand, agentEnv, cleanOptions, runAgent, type Agent } from "../bridge/lib.ts";
import { extractPages, renderPdfPages, renderFigure, runExtract, runPipeline, type AgentTask, type Concept, type PipelineSource, type Week } from "../bridge/pipeline.ts";
import { COURSE_RE, defaultSourcesRoot, scanCourse } from "../bridge/sources.ts";
import { pipelineMeter, type PipelineUsage } from "../bridge/pipeline-tokens.ts";
import { compareMetrics, metricsOf, scoreCoverage, type EvalMetrics } from "../bridge/report.ts";
import { agreement, checkJudgement, compareJudgements, judgeMeans, judgePrompt, sectionsOf, type Judgement } from "../bridge/judge.ts";
import { limitEvaluation } from "./eval-limit.ts";
import { scoreTree, stability, TREE_BAR } from "../bridge/tree-eval.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    root: { type: "string" },
    maxCalls: { type: "string" },
    maxTokens: { type: "string" },
    writerHint: { type: "string" },
    lightBreakdown: { type: "boolean" },
    smallParts: { type: "boolean" },
    out: { type: "string" },
    only: { type: "string" },
    weeks: { type: "string" },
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
const timings: EvalMetrics["calls"] = [];
function makeTask(agent: Agent): AgentTask {
  const o = cleanOptions(agent, { model: values.model, effort: values.effort });
  return async ({ files, prompt, outFile, label, images, phase }) => {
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
      const command = agentCommand(agent, {}, images?.length ? images : false, { ...options, allowEdits: true, allowCode: false, webSearch: false });
      const r = await runAgent({ cwd: dir, prompt: prompt(dir), command, timeoutMs: 30 * 60_000, onLine: meter.begin(agent, phase), onText: stream, onThinking: stream, env: agentEnv() as NodeJS.ProcessEnv });
      if (values.stream && shown) process.stdout.write("\n");
      if (r.status !== "done") throw new Error(`${label}: ${r.error ?? r.status}`);
      const text = await readFile(join(dir, "out", outFile), "utf8").catch(() => null);
      if (text === null) throw new Error(`${label}: no ${outFile} (it said: ${r.output.slice(-300)})`);
      console.log(`  ✓ ${label} (${Math.round((Date.now() - t0) / 1000)} s)`);
      timings.push({ label, ...(phase ? { phase } : {}), seconds: Math.round((Date.now() - t0) / 100) / 10 });
      return JSON.parse(text);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
const chooseAgent = (fallback: Agent): Agent => {
  const a = values.agent ?? fallback;
  if (a !== "codex" && a !== "claude") throw new Error("Choose codex or claude.");
  return a;
};
const outcome = (label: string, md: string) => console.log(`    ${label}:\n${md.split("\n").map((l) => `      ${l}`).join("\n")}`);

// ── compare ───────────────────────────────────────────────────────────────────────────────────
if (positionals[0] === "compare") {
  const [, a, b] = positionals;
  if (!a || !b) {
    console.error("usage: node scripts/pipeline-eval.ts compare <before dir> <after dir> [--weights signal.json]");
    process.exit(2);
  }
  const weights = values.weights ? (await readJson<{ concepts: Record<string, number> }>(values.weights)).concepts : undefined;
  const { lines, worse } = compareMetrics(await readJson<EvalMetrics>(join(a, "metrics.json")), await readJson<EvalMetrics>(join(b, "metrics.json")), weights);
  const ja = await readJson<Record<string, Judgement>>(join(a, "judge.json")).catch(() => null);
  const jb = await readJson<Record<string, Judgement>>(join(b, "judge.json")).catch(() => null);
  const judged = ja && jb ? compareJudgements(ja, jb) : null;
  console.log([...lines, ...(judged?.lines ?? [])].join("\n"));
  const all = [...worse, ...(judged?.worse ?? [])];
  console.log(all.length ? `\nWorse in ${all.length} place${all.length === 1 ? "" : "s"}${weights ? ", the concepts students struggled with first" : ""}:\n${all.map((w) => `  ${w}`).join("\n")}` : "\nNo concept got worse.");
  process.exit(all.length ? 1 : 0);
}

// ── judge (plan 0.2) ──────────────────────────────────────────────────────────────────────────
if (positionals[0] === "judge") {
  const dir = home(positionals[1] ?? "");
  const metrics = await readJson<EvalMetrics>(join(dir, "metrics.json")).catch(() => null);
  // Another family than the writer's, so the judge doesn't share its blind spots.
  const writer = metrics?.agent;
  const agent = chooseAgent(writer === "codex" ? "claude" : "codex");
  if (agent === writer) console.log(`note: judging with ${agent}, the writer's own family; --agent picks another`);
  const task = makeTask(agent);
  const sections = (await Promise.all((await readdir(dir)).filter((f) => f.endsWith("_reference.html")).map(async (f) => sectionsOf(await readFile(join(dir, f), "utf8"))))).flat();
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
  process.exit(0);
}

// ── calibrate (plan 0.2) ──────────────────────────────────────────────────────────────────────
if (positionals[0] === "calibrate") {
  const [, dir, person] = positionals;
  if (!dir || !person) {
    console.error("usage: node scripts/pipeline-eval.ts calibrate <dir with judge.json> <person.json: { \"C5.1\": { \"factualAccuracy\": 2, … } }>");
    process.exit(2);
  }
  const a = agreement(await readJson(join(dir, "judge.json")), await readJson(person));
  console.log(`${a.pairs} scores compared · ${Math.round(a.withinOne * 1000) / 10}% within one point${a.missedZeros.length ? ` · missed the person's 0 on ${a.missedZeros.join(", ")}` : ""}`);
  console.log(a.trusted ? "Trusted: at least 20 scores, 85% within one, every 0 caught." : "Not trusted yet: it needs at least 20 scores, 85% within one point, and every 0 the person gave.");
  process.exit(a.trusted ? 0 : 1);
}

// ── A course ──────────────────────────────────────────────────────────────────────────────────
const [course, step] = positionals;
if (!COURSE_RE.test(course ?? "") || !["concepts", "process", "pages", "tree-eval"].includes(step ?? "")) {
  console.error("usage: node scripts/pipeline-eval.ts <course> concepts|process|pages|tree-eval [--only regex] [--weeks 5,6] [--stream] --out <dir>");
  process.exit(2);
}
const out = home(values.out ?? join(homedir(), "padsync-eval", course.toLowerCase()));
await mkdir(out, { recursive: true });

interface State { concepts: Concept[]; weeks: Week[]; processed: Record<string, string> }
const statePath = join(out, "state.json");
const state: State = JSON.parse(await readFile(statePath, "utf8").catch(() => '{"concepts":[],"weeks":[],"processed":{}}'));

const root = values.root ? home(values.root) : defaultSourcesRoot();
const scan = await scanCourse(course, { root });
if (!scan.found) throw new Error(`no folder ${course} under ${root}`);
const sources: PipelineSource[] = scan.files.map((f) => ({
  id: `ps-${createHash("sha256").update(f.path).digest("hex").slice(0, 16)}`, path: f.path, name: f.path.split("/").pop()!, fingerprint: f.sha256, class: f.class, modifiedAt: f.mtime,
  ...(state.processed[f.path] === f.sha256 ? { state: "processed" as const, processed: f.sha256 } : { state: "new" as const }),
}));

const started = Date.now();
const agent = chooseAgent("claude");
const task = makeTask(agent);
const deps = (cacheDir: string) => ({
  root,
  cacheDir,
  agent: values.maxCalls || values.maxTokens || values.writerHint
    ? limitEvaluation(task, meter.result, Number(values.maxCalls), Number(values.maxTokens), values.writerHint)
    : task,
  layouts: async (file: string, numbers: number[]) => JSON.parse(await runExtract(["layouts", file, ...numbers.map(String)], "uv")),
  pdfPages: (file: string, numbers: number[], side?: number, crops?: Map<number, number>) => renderPdfPages(file, numbers, undefined, undefined, side, crops),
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
const res = await runPipeline(
  {
    version: 1, course, quality: {}, step: step as "concepts" | "process" | "pages", concepts: state.concepts, weeks: state.weeks, sources,
    ...(step === "process" ? { only: sources.filter((s) => !only || only.test(s.path)).filter((s) => s.class !== "video").map((s) => s.id) } : {}),
    ...(step === "pages" ? { weeksToRender: (values.weeks ?? "").split(",").filter(Boolean).map(Number) } : {}),
    ...(values.note ? { note: values.note } : {}),
    ...(values.smallParts ? { smallParts: true } : {}),
  },
  deps(join(out, "cache")),
);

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
  const metrics: EvalMetrics = { step, at: new Date().toISOString(), agent, metrics: metricsOf(res.report), report: res.report, tokenUsage: meter.result(), calls: timings };
  await writeFile(join(out, "metrics.json"), JSON.stringify(metrics, null, 1));
  const m = metrics.metrics;
  console.log(`\nmetrics: ${m.written}/${m.concepts} concepts written · coverage ${Object.entries(m.coverage).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(", ")} · ${Math.round(m.dropRate * 1000) / 10}% quotes dropped · ${Math.round(m.rejectRate * 1000) / 10}% claims rejected · ${m.readingMinutes.mean} min mean reading`);
}
await writeFile(join(out, `result-${step}.json`), JSON.stringify({ ...res, tokenUsage: meter.result(), pages: res.pages.map((p) => ({ doc: p.doc, bytes: p.html.length })) }, null, 1));
console.log(`\n${step}: ${calls} AI calls, ${Math.round((Date.now() - started) / 60_000)} min. processed ${res.processed.length}, failed ${res.failed.length}, pages ${res.pages.length}`);
for (const f of res.failed) console.log(`  failed ${f.id}: ${f.error}`);
for (const w of res.warnings) console.log(`  note: ${w}`);

if (res.failed.length || res.deferredWeeks.length) process.exitCode = 1;
