// Runs the source pipeline (bridge/pipeline.ts) on a real course folder without padSync, to look at
// what it makes and compare versions (docs/developer/10-courses-and-pipeline.md, "Checking quality"). Keeps its own approved
// tree and processed sources in --out, and writes the week's pages there as HTML files.
//
//   node scripts/pipeline-eval.ts CS1231S concepts --out ~/padsync-eval/cs1231s
//   node scripts/pipeline-eval.ts CS1231S process --only 'Lecture06|Relations|tut0[56]' --out …
//   node scripts/pipeline-eval.ts CS1231S pages --weeks 6 --out …
//   node scripts/pipeline-eval.ts compare ~/padsync-eval/before ~/padsync-eval/after
//
// Each run writes metrics.json (bridge/report.ts): coverage, drop and rejection rates, reading
// time, and every model call with its time; `compare` prints what changed and which concepts got
// worse. Every model call is printed as it runs, with what code kept of it.
//
// --agent claude|codex (default claude), --model, --effort. Recordings are skipped (no
// speech model here). Generated caches stay under --out.

import { mkdir, mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { agentCommand, agentEnv, cleanOptions, runAgent, type Agent } from "../bridge/lib.ts";
import { extractPages, renderPdfPages, renderFigure, runPipeline, type AgentTask, type Concept, type PipelineSource, type Week } from "../bridge/pipeline.ts";
import { COURSE_RE, defaultSourcesRoot, scanCourse } from "../bridge/sources.ts";
import { compareMetrics, metricsOf, type EvalMetrics } from "../bridge/report.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string" },
    only: { type: "string" },
    weeks: { type: "string" },
    note: { type: "string" },
    agent: { type: "string", default: "claude" },
    model: { type: "string" },
    effort: { type: "string" },
  },
});
if (positionals[0] === "compare") {
  const [, a, b] = positionals;
  if (!a || !b) {
    console.error("usage: node scripts/pipeline-eval.ts compare <before dir> <after dir>");
    process.exit(2);
  }
  const load = async (d: string) => JSON.parse(await readFile(join(d.replace(/^~/, homedir()), "metrics.json"), "utf8")) as EvalMetrics;
  const { lines, worse } = compareMetrics(await load(a), await load(b));
  console.log(lines.join("\n"));
  console.log(worse.length ? `\nWorse in ${worse.length} place${worse.length === 1 ? "" : "s"}:\n${worse.map((w) => `  ${w}`).join("\n")}` : "\nNo concept got worse.");
  process.exit(worse.length ? 1 : 0);
}
const [course, step] = positionals;
if (!COURSE_RE.test(course ?? "") || !["concepts", "process", "pages"].includes(step ?? "")) {
  console.error("usage: node scripts/pipeline-eval.ts <course> concepts|process|pages [--only regex] [--weeks 5,6] --out <dir>");
  process.exit(2);
}
const out = (values.out ?? join(homedir(), "padsync-eval", course.toLowerCase())).replace(/^~/, homedir());
await mkdir(out, { recursive: true });

interface State { concepts: Concept[]; weeks: Week[]; processed: Record<string, string> }
const statePath = join(out, "state.json");
const state: State = JSON.parse(await readFile(statePath, "utf8").catch(() => '{"concepts":[],"weeks":[],"processed":{}}'));

const scan = await scanCourse(course);
if (!scan.found) throw new Error(`no folder ${course} under ${defaultSourcesRoot()}`);
const sources: PipelineSource[] = scan.files.map((f) => ({
  id: `ps-${createHash("sha256").update(f.path).digest("hex").slice(0, 16)}`, path: f.path, name: f.path.split("/").pop()!, fingerprint: f.sha256, class: f.class, modifiedAt: f.mtime,
  ...(state.processed[f.path] === f.sha256 ? { state: "processed" as const, processed: f.sha256 } : { state: "new" as const }),
}));

const started = Date.now();
let calls = 0;
const timings: EvalMetrics["calls"] = [];
if (values.agent !== "codex" && values.agent !== "claude") throw new Error("Choose codex or claude.");
const agent: Agent = values.agent;
const o = cleanOptions(agent, { model: values.model, effort: values.effort });
const task: AgentTask = async ({ files, prompt, outFile, label, images, phase }) => {
  const dir = await mkdtemp(join(tmpdir(), "padsync-eval-"));
  calls++;
  const t0 = Date.now();
  try {
    for (const [name, data] of Object.entries(files)) {
      await mkdir(dirname(join(dir, name)), { recursive: true });
      await writeFile(join(dir, name), data);
    }
    await mkdir(join(dir, "out"));
    const command = agentCommand(agent, {}, images?.length ? images : false, { ...o, allowEdits: true, allowCode: false, webSearch: false });
    const r = await runAgent({ cwd: dir, prompt: prompt(dir), command, timeoutMs: 30 * 60_000, onText: () => {}, env: agentEnv() as NodeJS.ProcessEnv });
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

const only = values.only ? new RegExp(values.only, "i") : null;
const res = await runPipeline(
  {
    version: 1, course, step, concepts: state.concepts, weeks: state.weeks, sources,
    ...(step === "process" ? { only: sources.filter((s) => !only || only.test(s.path)).filter((s) => s.class !== "video").map((s) => s.id) } : {}),
    ...(step === "pages" ? { weeksToRender: (values.weeks ?? "").split(",").filter(Boolean).map(Number) } : {}),
    ...(values.note ? { note: values.note } : {}),
  },
  {
    root: defaultSourcesRoot(),
    cacheDir: join(out, "cache"),
    agent: task,
    pdfPages: (file, numbers, side) => renderPdfPages(file, numbers, undefined, undefined, side),
    extract: (file) => extractPages(file),
    figure: (file, page, o) => renderFigure(file, page, o),
    progress: (line) => console.log(line),
    outcome: (label, md) => console.log(`    ${label}:\n${md.split("\n").map((l) => `      ${l}`).join("\n")}`),
  },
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
  const metrics: EvalMetrics = { step, at: new Date().toISOString(), metrics: metricsOf(res.report), report: res.report, calls: timings };
  await writeFile(join(out, "metrics.json"), JSON.stringify(metrics, null, 1));
  const m = metrics.metrics;
  console.log(`\nmetrics: ${m.written}/${m.concepts} concepts written · coverage ${Object.entries(m.coverage).map(([k, v]) => `${k} ${Math.round(v * 100)}%`).join(", ")} · ${Math.round(m.dropRate * 1000) / 10}% quotes dropped · ${Math.round(m.rejectRate * 1000) / 10}% claims rejected · ${m.readingMinutes.mean} min mean reading`);
}
await writeFile(join(out, `result-${step}.json`), JSON.stringify({ ...res, pages: res.pages.map((p) => ({ doc: p.doc, bytes: p.html.length })) }, null, 1));
console.log(`\n${step}: ${calls} AI calls, ${Math.round((Date.now() - started) / 60_000)} min. processed ${res.processed.length}, failed ${res.failed.length}, pages ${res.pages.length}`);
for (const f of res.failed) console.log(`  failed ${f.id}: ${f.error}`);
for (const w of res.warnings) console.log(`  note: ${w}`);

if (res.failed.length || res.deferredWeeks.length) process.exitCode = 1;
