import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  artifact,
  backlog,
  candidates,
  dayOf,
  evidence,
  finish,
  getRun,
  home,
  lanes,
  openHistory,
  past,
  policy,
  record,
  report,
  save,
  start,
} from "./history.mjs";
import { read } from "./collect.mjs";

const [action, arg, file] = process.argv.slice(2);
process.umask(0o077);
const collector = (lane) => {
  if (!lanes.includes(lane)) throw Error("Unknown quality task");
  return import("../../" + lane + "/scripts/collect.mjs");
};

async function run(db) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  if (action === "plan")
    return {
      home: home(),
      lanes: lanes.map((lane) => ({ lane, ...policy(db, lane, dayOf(Date.now())) })),
      backlog: backlog(db),
    };
  if (action === "report") return report(db, arg);
  if (action === "samples") {
    const { cases, sample } = await import("../../learning-eval/scripts/samples.mjs");
    return { samples: cases.map((c) => sample(c)) };
  }
  if (action === "run") {
    if (git("status", "--porcelain")) throw Error("Start a nightly run in a clean dedicated checkout");
    const r = start(db, arg, git("rev-parse", "HEAD"));
    if (r.duplicate) return { duplicate: true, id: r.id, phase: r.phase, dir: r.dir };
    let data;
    try {
      const mod = await collector(r.lane);
      data = await mod.collect(r, past(db, r.lane));
      save(join(r.dir, "evidence.json"), data);
      save(join(r.dir, "history.json"), backlog(db));
      if (r.lane === "student-journey") save(join(r.dir, "steps.json"), []);
      evidence(db, r.id, data);
    } catch (error) {
      evidence(db, r.id, { summary: error.message }, "failed");
      throw Error(r.id + " · " + r.dir + " · " + error.message);
    }
    return {
      id: r.id,
      dir: r.dir,
      mode: r.mode,
      priorNights: r.n,
      summary: data.summary,
      next: "Review evidence.json and history.json, then finish " + r.id,
    };
  }
  if (action === "explore") {
    const r = getRun(db, arg, "review");
    if (r.lane !== "student-journey") throw Error("Not a student journey");
    const mod = await collector(r.lane);
    return { log: await mod.explore(r) };
  }
  if (action === "finish") {
    const r = getRun(db, arg, "review");
    const review = read(artifact(r, "review.json"));
    delete review.scores;
    if (r.lane === "perf-guard") {
      const mod = await collector(r.lane);
      const rows = read(artifact(r, "readings.json"));
      for (const row of rows) artifact(r, row.proof);
      const readings = mod.compareReadings(rows, past(db, r.lane));
      const regressions = [...r.evidence.metrics.filter((m) => m.regressed), ...readings.filter((m) => m.regressed)];
      save(join(r.dir, "readings-compared.json"), readings);
      db.prepare("UPDATE runs SET evidence=? WHERE id=?").run(
        JSON.stringify({ ...r.evidence, readings, regressions }),
        arg,
      );
    }
    if (r.lane === "learning-eval")
      review.scores = (await collector(r.lane)).grade(r, read(artifact(r, "grades.json")));
    if (r.lane === "student-journey") {
      const trace = read(artifact(r, "trace.json"));
      if (
        !trace.some((t) => !t.error && t.step && !["inspect", "expect"].includes(t.step.action)) ||
        trace.some((t) => t.error)
      )
        throw Error("Save any failure separately and complete an exploratory path before finishing");
      for (const s of trace) artifact(r, s.shot);
    }
    if (r.lane === "ux-audit") {
      const covered = new Set();
      for (const f of ["reviewer-a.json", "reviewer-b.json"]) {
        const audit = read(artifact(r, f));
        if (!audit.summary?.trim() || !Array.isArray(audit.screens) || !audit.screens.length)
          throw Error("Missing visual review");
        for (const screen of audit.screens) {
          if (!Object.hasOwn(r.evidence.shots, screen)) throw Error("Uncaptured screen " + screen);
          covered.add(screen);
        }
      }
      if (covered.size !== Object.keys(r.evidence.shots).length) throw Error("Some screenshots still need review");
    }
    const eligible = finish(db, r.id, review);
    return { id: r.id, eligible, mode: r.mode, scores: review.scores, phase: getRun(db, r.id).phase };
  }
  if (action === "blocked") {
    const r = getRun(db, arg);
    if (!["running", "review"].includes(r.phase) || !file?.trim()) throw Error("Give a reason for an unfinished run");
    const data = { ...r.evidence, summary: [r.evidence?.summary, file].filter(Boolean).join(" · ") };
    db.prepare("UPDATE runs SET phase='failed', evidence=? WHERE id=? AND phase IN ('running','review')").run(
      JSON.stringify(data),
      arg,
    );
    return { id: r.id, phase: "failed" };
  }
  if (action === "after") {
    const r = getRun(db, arg);
    if (
      r.mode !== "repair" ||
      !["ux-audit", "perf-guard", "student-journey"].includes(r.lane) ||
      r.phase !== "complete" ||
      !candidates(db, r).length
    )
      throw Error("Requires a reviewed repair");
    if (r.lane === "student-journey") throw Error("Re-run only the failing named scenario for journey fixes");
    const dir = join(r.dir, "after");
    mkdirSync(dir);
    const data = await (
      await collector(r.lane)
    ).collect({ ...r, dir }, [r, ...past(db, r.lane).filter((p) => p.day !== r.day)]);
    save(join(dir, "evidence.json"), data);
    return { dir, summary: data.summary, failures: data.failures };
  }
  if (action === "record") {
    const r = getRun(db, arg);
    const a = read(artifact(r, file || "action.json"));
    if (a.outcome === "resolved") {
      if (!/^[0-9a-f]{7,40}$/.test(a.revision ?? "")) throw Error("Expected landed SHA");
      const landed = git("rev-parse", "--verify", a.revision + "^{commit}");
      git("merge-base", "--is-ancestor", r.revision, landed);
      git("merge-base", "--is-ancestor", landed, "origin/main");
    }
    record(db, r.id, a);
    return { id: r.id, key: a.key, outcome: a.outcome };
  }
  if (action === "calibrate") {
    const r = getRun(db, arg, "complete");
    if (r.lane !== "learning-eval") throw Error("Expected a learning trial");
    const path = join(home(), "calibration.json");
    const grades = read(artifact(r, "grades.json"));
    const human = read(artifact(r, "human.json"));
    const rows = existsSync(path) ? read(path) : [];
    const records = rows.filter((x) => !x.id.startsWith(r.id + "/"));
    for (const key of ["A", "B"])
      records.push({ id: r.id + "/" + key, model: grades.model, judge: grades[key], human: human[key] });
    const c = (await collector(r.lane)).calibration(grades.model, records);
    save(path, records);
    return c;
  }
  throw Error(
    "Use plan, samples, run LANE, explore ID, finish ID, blocked ID REASON, after ID, record ID, calibrate ID or report [DATE]",
  );
}

let db;
try {
  db = openHistory();
  console.log(JSON.stringify({ ok: true, ...(await run(db)) }));
} catch (error) {
  console.log(JSON.stringify({ ok: false, error: error.message }));
  process.exitCode = 1;
} finally {
  db?.close();
}
