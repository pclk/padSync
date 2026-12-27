import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { randomInt } from "node:crypto";
import { join } from "node:path";
import { compareMetrics } from "../../../../bridge/report.ts";
import { planTrial } from "./trial.mjs";
import { cases, sample, hash } from "./samples.mjs";
import { command, read } from "../../quality-report/scripts/collect.mjs";
import { save, home } from "../../quality-report/scripts/history.mjs";

const trials = [
  [
    "worked-example",
    "--writerHint",
    "Work one short example using actual classes, values or cases from the cited source. Derive the result from the givens, never assume the conclusion. Show a contrasting failing case when supported. Omit the example if unsupported. Retain all source links.",
  ],
  [
    "practice",
    "--writerHint",
    "Use a source-grounded retrieval question before revealing each solution. Preserve the required output schema.",
  ],
  ["breakdown-effort", "--lightBreakdown"],
  ["context", "--smallParts"],
];
/** Per arm. A call may start below both. Cached input counts in full, as in the app's own run limit. */
export const limits = { calls: 12, tokens: 120000 };
const weights = { accuracy: 30, coverage: 20, teaching: 20, practice: 10, readability: 10 };
export function rubric(grades, baseline, usage, calibrated = false) {
  if (!["A", "B"].includes(baseline) || grades?.family !== "claude" || !grades.model?.trim())
    throw Error("Requires independent Claude review");
  /** @type {Record<string, {points:number, tokensPerCorrect:number|null, disqualified:boolean}>} */
  const rows = {};
  for (const key of ["A", "B"]) {
    const g = grades[key];
    if (
      !g?.reason?.trim() ||
      typeof g.factualError !== "boolean" ||
      !["C1", "C2"].every((id) => typeof g.correct?.[id] === "boolean")
    )
      throw Error("Missing concept verdict or reason");
    const correct = Object.values({ C1: g.correct.C1, C2: g.correct.C2 }).filter(Boolean).length;
    const tokens = usage[key];
    if (!Number.isSafeInteger(tokens) || tokens <= 0) throw Error("Incomplete usage");
    let points = 0;
    for (const [axis, w] of Object.entries(weights)) {
      if (![0, 1, 2].includes(g[axis])) throw Error("Invalid score for " + axis);
      points += (g[axis] * w) / 2;
    }
    rows[key] = {
      points,
      tokensPerCorrect: correct ? Math.round(tokens / correct) : null,
      disqualified: g.factualError || g.accuracy === 0,
    };
  }
  const best = Math.min(
    ...Object.values(rows)
      .filter((r) => !r.disqualified && r.tokensPerCorrect)
      .map((r) => r.tokensPerCorrect),
  );
  for (const r of Object.values(rows)) {
    if (!r.disqualified && Number.isFinite(best) && r.tokensPerCorrect)
      r.points += Math.round((100 * best) / r.tokensPerCorrect) / 10;
  }
  const a = rows[baseline],
    b = rows[baseline === "A" ? "B" : "A"];
  const verdict = b.disqualified
    ? "candidate disqualified"
    : !calibrated
      ? "advisory only · uncalibrated"
      : a.disqualified || b.points > a.points
        ? "review candidate"
        : "keep baseline";
  return { baseline, rows, verdict, summary: `Baseline ${a.points}/100 · candidate ${b.points}/100 · ${verdict}` };
}

export function calibration(model, records) {
  let pairs = 0,
    within = 0,
    missed = 0;
  const seen = new Set();
  for (const r of records.filter((x) => x.model === model)) {
    if (!r.id || seen.has(r.id)) throw Error("Duplicate calibration example");
    seen.add(r.id);
    for (const axis of Object.keys(weights)) {
      const x = r.human[axis],
        y = r.judge[axis];
      if (![0, 1, 2].includes(x) || ![0, 1, 2].includes(y)) throw Error("Invalid calibration pair");
      pairs++;
      if (Math.abs(x - y) <= 1) within++;
      if (!x && y) missed++;
    }
  }
  return { pairs, within, missed, trusted: pairs >= 20 && within / pairs >= 0.85 && !missed };
}
export function grade(run, grades) {
  const path = join(home(), "calibration.json");
  const c = calibration(grades.model, existsSync(path) ? read(path) : []);
  const data = read(join(run.dir, "experiment.json"));
  const result = rubric(grades, data.baseline, data.scoringUsage ?? data.usage, c.trusted);
  if (data.worse.length && !result.rows[data.candidate].disqualified) {
    result.verdict = "structural regressions · review required";
    result.summary += " · " + result.verdict;
  }
  save(join(run.dir, "scores.json"), { ...result, calibration: c });
  return result;
}

const n = (value) => value.toLocaleString("en-US");
const cachedPart = (cached) => (cached === null ? "" : ", " + n(cached) + " of them cached input");

/** Processes the sample and renders its Lesson on one shared allowance. The render may start with
 * nothing left, since saved writing needs no model. A Lesson that a limit cut short is never compared.
 * Interactive activities are off: each costs two calls with file tools, and only one arm might ask.
 * `used` and usage.json fill in after each step, so a failed arm's use is kept too. */
export async function runArm({ dir, key, root, course, flags = /** @type {string[]} */ ([]), used, check = () => {}, shareSelection = false }) {
  const out = join(dir, key);
  const sum = (used[key] = { calls: 0, tokens: 0, input: 0, cached: 0, output: 0, steps: {} });
  // Freeze the source units before either writer starts. Each gets a clean
  // compose and verdict cache. B reserves the same allowance for selection
  // as A even though the provider only charges once.
  const reuse = shareSelection && key === "B";
  const shared = reuse ? used.A.steps.process : null;
  const reservedCalls = shared?.calls ?? 0;
  const reservedTokens = shared ? shared.input + shared.output : 0;
  for (const step of reuse ? ["pages"] : ["process", "pages"]) {
    check();
    const failed = await command(dir, key + "-" + step, [
      "node",
      "scripts/pipeline-eval.ts",
      course,
      step,
      "--root",
      root,
      "--out",
      out,
      "--agent",
      "codex",
      "--effort",
      "medium",
      "--noActivities",
      "--maxCalls",
      String(Math.max(0, limits.calls - reservedCalls - sum.calls)),
      "--maxTokens",
      String(Math.max(0, limits.tokens - reservedTokens - sum.tokens)),
      ...(step === "pages" ? ["--weeks", "1"] : []),
      ...(shareSelection && step === "process" ? ["--selectOnly"] : flags),
    ]).then(
      () => null,
      (error) => error,
    );
    // A step that fails on its sources still saves its result, and with it what it used.
    const file = join(out, "result-" + step + ".json");
    if (!existsSync(file)) throw failed ?? Error("No result from " + key + "-" + step);
    const r = read(file);
    const u = r.tokenUsage;
    if (u) {
      sum.calls += u.calls;
      sum.input += u.input;
      sum.output += u.output;
      sum.tokens = sum.input + sum.output;
      if (u.calls) sum.cached = sum.cached === null || u.cached === undefined ? null : sum.cached + u.cached;
      sum.steps[step] = u;
      save(join(dir, "usage.json"), { limits, arms: used });
    }
    const [stop] = r.refused ?? [];
    if (stop)
      throw Error(
        `Arm ${key} stopped ${stop.reason} before "${stop.label}" · ${sum.calls} of ${limits.calls} calls · ` +
          `${n(sum.tokens)} of ${n(limits.tokens)} tokens${cachedPart(sum.cached)}`,
      );
    if (failed) throw failed;
    if (
      !u ||
      u.calls !== u.reported ||
      !Number.isSafeInteger(u.input + u.output) ||
      r.failed.length ||
      r.deferredWeeks.length
    )
      throw Error("Incomplete " + step + " or unmeasured usage");
    if (shareSelection && step === "process") {
      if (!r.processed?.length || u.phases?.write?.calls) throw Error("Expected selection without writing");
      const next = join(dir, "B");
      mkdirSync(next);
      copyFileSync(join(out, "state.json"), join(next, "state.json"));
      for (const part of ["units", "figures", "text", "page-units"]) {
        const from = join(out, "cache", part);
        if (existsSync(from)) cpSync(from, join(next, "cache", part), { recursive: true });
      }
    }
    if (shareSelection && step === "pages" && (!u.phases?.write?.calls || u.phases?.breakdown?.calls))
      throw Error("Writing comparison needs fresh writing on the frozen selection");
    if (step === "pages" && (!r.pages.length || !r.report?.weeks?.length)) throw Error("No generated lesson");
  }
  const m = read(join(out, "metrics.json"));
  const ids = m.report.weeks.flatMap((w) => w.concepts.map((c) => c.concept)).sort();
  if (m.step !== "pages" || ids.join() !== "C1,C2" || !sum.tokens) throw Error("Unpaired lesson concepts");
  return m;
}

export async function collect(run, history) {
  const epoch = Math.floor(Date.parse(run.day + "T00:00:00Z") / 86400000);
  const s = sample(cases[epoch % cases.length]);
  const [requested] = trials[Math.floor(epoch / cases.length) % trials.length];
  const plan = await planTrial(s, requested, history, trials);
  save(join(run.dir, "trial.json"), plan);
  const [trial, ...flags] = trials.find(([name]) => name === plan.trial);
  const shareSelection = flags[0] === "--writerHint";
  const dir = run.dir,
    root = join(dir, "input"),
    folder = join(root, s.course);
  const blind = join(dir, "blind");
  mkdirSync(folder, { recursive: true });
  mkdirSync(blind);
  const input = join(folder, "Lecture Week 01.pdf");
  copyFileSync(s.file, input);
  copyFileSync(input, join(blind, "source.pdf"));
  const baseline = randomInt(2) ? "A" : "B",
    candidate = baseline === "A" ? "B" : "A";
  const used = {},
    results = {};
  const state = {
    course: s.course,
    weeks: [{ n: 1 }],
    processed: {},
    concepts: s.labels.map((label, i) => ({ id: "C" + (i + 1), week: 1, label })),
  };
  save(join(blind, "targets.json"), state.concepts);
  for (const key of ["A", "B"]) {
    const out = join(dir, key);
    if (!shareSelection || key === "A") {
      mkdirSync(out);
      save(join(out, "state.json"), state);
    }
    results[key] = await runArm({
      dir,
      key,
      root,
      course: s.course,
      flags: key === candidate ? flags : [],
      shareSelection,
      used,
      check: () => {
        if (hash(input) !== s.digest || readdirSync(folder).length !== 1) throw Error("Changed sample input");
      },
    });
    for (const kind of ["reference", "overview"])
      copyFileSync(
        join(out, s.course.toLowerCase() + "_w01_" + kind + ".html"),
        join(blind, key + "-" + kind + ".html"),
      );
  }
  const { worse, issues = [], lines } = compareMetrics(results[baseline], results[candidate]);
  if (issues.length) throw Error(issues.join(" "));
  const last = history.find((p) => p.evidence.course === s.course && p.evidence.digest === s.digest);
  const usage = { A: used.A.tokens, B: used.B.tokens };
  const sharedTokens = shareSelection ? used.A.steps.process.input + used.A.steps.process.output : 0;
  const scoringUsage = { A: usage.A, B: usage.B + sharedTokens };
  const cached = used.A.cached === null || used.B.cached === null ? null : used.A.cached + used.B.cached;
  save(join(dir, "experiment.json"), { baseline, candidate, trial, usage, scoringUsage, sharedTokens, used, worse, lines, digest: s.digest });
  return {
    plan,
    course: s.course,
    digest: s.digest,
    trial,
    usage,
    sharedTokens,
    used,
    previous: last?.day,
    summary: `${s.course} · ${trial} · ${worse.length} structural regressions · ${n(usage.A + usage.B)} measured writer pipeline tokens${cachedPart(cached)}`,
  };
}
