import { DatabaseSync } from "node:sqlite";
import { readFileSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";

export const lanes = ["ux-audit", "perf-guard", "student-journey", "learning-eval"];
export const dayOf = (ms) => new Date(ms + 9 * 3600_000).toISOString().slice(0, 10);
export const home = () => resolve(process.env.PADSYNC_QUALITY_HOME || join(homedir(), ".padsync", "quality"));
export const save = (file, value) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });

export function openHistory(dir = home()) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "history.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY, lane TEXT NOT NULL, day TEXT NOT NULL, started INTEGER NOT NULL,
      revision TEXT NOT NULL, phase TEXT NOT NULL, mode TEXT NOT NULL, dir TEXT NOT NULL,
      evidence TEXT, review TEXT, UNIQUE(lane,day));
    CREATE TABLE IF NOT EXISTS findings (
      key TEXT PRIMARY KEY, lane TEXT NOT NULL, state TEXT NOT NULL, firstSeen TEXT NOT NULL,
      lastSeen TEXT NOT NULL, sightings INTEGER NOT NULL, detail TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS observations (
      run TEXT NOT NULL REFERENCES runs, key TEXT NOT NULL, state TEXT NOT NULL, title TEXT NOT NULL, PRIMARY KEY(run,key));
    CREATE TABLE IF NOT EXISTS actions (
      id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES runs, key TEXT NOT NULL REFERENCES findings,
      outcome TEXT NOT NULL, reason TEXT NOT NULL, proof TEXT, revision TEXT, shipping TEXT);
    CREATE TABLE IF NOT EXISTS repair_jobs (
      run TEXT PRIMARY KEY REFERENCES runs, thread TEXT NOT NULL, checkout TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'watching', updated INTEGER NOT NULL, due INTEGER NOT NULL DEFAULT 0,
      failed TEXT, resumed TEXT, attempts INTEGER NOT NULL DEFAULT 0, deliveries INTEGER NOT NULL DEFAULT 0,
      sha TEXT, targets TEXT NOT NULL DEFAULT '[]', note TEXT NOT NULL DEFAULT '');
  `);
  return db;
}
export function atomic(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function policy(db, lane, day) {
  const { n } = db.prepare("SELECT count(*) n FROM runs WHERE lane=? AND phase='complete' AND day<?").get(lane, day);
  // Independent successful nights, never wall time or failed / incomplete runs.
  const threshold = { "student-journey": 3, "perf-guard": 4, "ux-audit": 5 }[lane];
  return { n, mode: threshold && n >= threshold ? "repair" : "observe" };
}

export function start(db, lane, revision, dir = home(), now = Date.now()) {
  if (!lanes.includes(lane)) throw Error("Unknown quality task");
  return atomic(db, () => {
    const day = dayOf(now);
    const existing = db.prepare("SELECT * FROM runs WHERE day=? AND lane=?").get(day, lane);
    if (existing) return { ...existing, duplicate: true };
    const { n, mode } = policy(db, lane, day);
    const id = randomUUID();
    const folder = join(dir, day, lane);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    db.prepare("INSERT INTO runs(id,lane,day,started,revision,phase,mode,dir) VALUES(?,?,?,?,?,'running',?,?)").run(
      id,
      lane,
      day,
      now,
      revision,
      mode,
      folder,
    );
    return { id, lane, day, started: now, revision, dir: folder, mode, n, phase: "running" };
  });
}

export function past(db, lane) {
  return db
    .prepare("SELECT day,dir,revision,evidence FROM runs WHERE phase='complete' AND lane=? ORDER BY day DESC LIMIT 30")
    .all(lane)
    .map((r) => ({ ...r, evidence: JSON.parse(r.evidence) }));
}
export function evidence(db, id, data, phase = "review") {
  if (!["review", "failed", "skipped"].includes(phase)) throw Error("Bad collection state");
  const r = db
    .prepare("UPDATE runs SET phase=?,evidence=? WHERE id=? AND phase='running'")
    .run(phase, JSON.stringify(data), id);
  if (!r.changes) throw Error("Task already collected");
}
export function getRun(db, id, phase) {
  const row = db.prepare("SELECT * FROM runs WHERE id=?").get(id);
  if (!row || (phase && row.phase !== phase)) throw Error("Missing task or wrong phase");
  return { ...row, evidence: JSON.parse(row.evidence), review: JSON.parse(row.review) };
}

const required = (value) => typeof value === "string" && value.trim().length > 0;
export function artifact(run, name) {
  if (!required(name)) throw Error("Expected an evidence file");
  const path = realpathSync(resolve(run.dir, name));
  if (!path.startsWith(realpathSync(run.dir) + sep) || !statSync(path).isFile() || !statSync(path).size)
    throw Error("Evidence must be a nonempty file from this run");
  return path;
}

const allowed = { "perf-guard": ["speed"], "ux-audit": ["visual"], "student-journey": ["bug", "test"] };
// A later audit can verify work already on main even in observe mode. This
// creates a dated closure, never a new sighting or permission to edit code.
export function pending(db, lane) {
  return db
    .prepare(
      `SELECT f.key, f.lastSeen, f.detail, r.revision, r.dir
    FROM findings f JOIN runs r ON r.day=f.lastSeen AND r.lane=f.lane
    WHERE f.lane=? AND f.state NOT IN ('resolved','rejected') ORDER BY f.key`,
    )
    .all(lane)
    .map((r) => ({ ...r, detail: JSON.parse(r.detail) }));
}

function reconcile(db, run, review, phase, checkCommit) {
  const open = new Map(pending(db, run.lane).map((r) => [r.key, r]));
  const seen = new Set(review.findings.map((f) => f.key));
  for (const item of review.rechecks ?? []) {
    const prior = open.get(item.key);
    if (!prior || seen.has(item.key) || !required(item.reason)) throw Error("Invalid or repeated recheck " + item.key);
    seen.add(item.key);
    if (item.outcome === "uncovered") continue;
    if (
      item.outcome !== "verified" ||
      phase !== "complete" ||
      !item.revision?.match(/^[a-f0-9]{7,40}$/) ||
      !required(item.shipping) ||
      item.verified !== true ||
      item.independent !== true ||
      !checkCommit
    )
      throw Error("A closure needs a complete run and independent verification");
    const proof = artifact(run, item.proof);
    const other = artifact(run, item.confirmation);
    if (
      other === proof ||
      other === artifact(run, "review.json") ||
      !JSON.parse(readFileSync(other, "utf8")).verifiedKeys?.some((key) => key === item.key)
    )
      throw Error("Missing independent confirmation for " + item.key);
    if (run.lane === "ux-audit" && !Object.hasOwn(run.evidence.shots, item.proof))
      throw Error("Recheck the current screenshot");
    if (
      run.lane === "perf-guard" &&
      ![...run.evidence.metrics, ...run.evidence.readings].some(
        (m) => m.name === prior.detail.metric && !m.regressed && !m.overBudget && (m.values ?? m.samples).length >= 5,
      )
    )
      throw Error("No passing measurement for " + item.key);
    const revision = checkCommit(prior.revision, item.revision, run.revision);
    db.prepare(
      `INSERT INTO actions(run,key,outcome,reason,proof,revision,shipping) VALUES(?,?,'verified',?,?,?,?)`,
    ).run(run.id, item.key, item.reason, item.proof, revision, item.shipping);
    db.prepare("UPDATE findings SET state='resolved' WHERE key=?").run(item.key);
  }
  for (const key of run.evidence.recheckKeys ?? []) {
    if (open.has(key) && !seen.has(key)) throw Error("Account for previous finding " + key);
  }
}

export function finish(db, id, review, checkCommit) {
  return atomic(db, () => {
    const run = getRun(db, id, "review");
    if (!required(review.summary) || !Array.isArray(review.findings)) throw Error("Expected summary and findings");
    const phase = run.evidence.failures?.length || run.evidence.missing?.length ? "partial" : "complete";
    reconcile(db, run, review, phase, checkCommit);
    const used = new Set();
    for (const f of review.findings) {
      if (
        !/^[a-z0-9][a-z0-9.-]{2,99}$/.test(f.key || "") ||
        used.has(f.key) ||
        !required(f.title) ||
        !["bug", "visual", "test", "speed", "decision"].includes(f.kind) ||
        !["high", "medium", "low"].includes(f.severity)
      )
        throw Error("Invalid or duplicate finding");
      used.add(f.key);
      artifact(run, f.proof);
      if (run.lane === "ux-audit" && !/\.png$/i.test(f.proof)) throw Error("UI evidence needs a screenshot");
      const old = db.prepare("SELECT * FROM findings WHERE key=?").get(f.key);
      const eligible =
        phase === "complete" &&
        (!old || old.lane === run.lane) &&
        run.mode === "repair" &&
        allowed[run.lane]?.includes(f.kind) &&
        f.reproduced === true &&
        f.requiresDecision === false &&
        f.independent === true &&
        (run.lane !== "perf-guard" || run.evidence.regressions?.some((m) => m.name === f.metric));
      // One owner per key. Never retry a rejected approach or silently undo a previous fix.
      let state = eligible ? "eligible" : "review";
      if (old && (old.state === "resolved" || old.state === "rejected" || old.state === "recurred"))
        state = old.state === "rejected" ? "rejected" : "recurred";
      db.prepare("INSERT INTO observations VALUES(?,?,?,?)").run(id, f.key, state, f.title);
      db.prepare(
        `INSERT INTO findings VALUES(?,?,?,?,?,1,?) ON CONFLICT(key) DO UPDATE SET
        state=excluded.state,lastSeen=excluded.lastSeen,sightings=sightings+1,detail=excluded.detail`,
      ).run(f.key, run.lane, state, run.day, run.day, JSON.stringify(f));
    }
    db.prepare("UPDATE runs SET phase=?,review=? WHERE id=?").run(phase, JSON.stringify(review), id);
    return phase === "complete" ? candidates(db, run) : [];
  });
}
export function candidates(db, run) {
  if (db.prepare("SELECT 1 FROM actions WHERE run=? AND outcome<>'verified'").get(run.id)) return [];
  return db
    .prepare("SELECT key FROM findings WHERE lastSeen=? AND lane=? AND state='eligible'")
    .all(run.day, run.lane)
    .map((r) => r.key);
}
export function record(db, id, a) {
  return atomic(db, () => {
    const r = getRun(db, id);
    if (
      r.phase !== "complete" ||
      r.mode !== "repair" ||
      !candidates(db, r).includes(a.key) ||
      !required(a.reason) ||
      !["resolved", "rejected", "blocked"].includes(a.outcome)
    )
      throw Error("No eligible repair or invalid outcome");
    if (a.outcome === "resolved") {
      if (!/^[0-9a-f]{7,40}$/.test(a.revision || "") || !required(a.shipping))
        throw Error("Missing commit or shipping outcome");
      const f = r.review.findings.find((f) => f.key === a.key);
      if (
        r.revision.startsWith(a.revision) ||
        a.revision.startsWith(r.revision) ||
        artifact(r, a.proof) === artifact(r, f.proof) ||
        !a.proof.startsWith("after/") ||
        a.verified !== true ||
        a.independent !== true
      )
        throw Error("A resolved repair requires a new commit and independent after/ evidence");
    }
    db.prepare("INSERT INTO actions(run,key,outcome,reason,proof,revision,shipping) VALUES(?,?,?,?,?,?,?)").run(
      id,
      a.key,
      a.outcome,
      a.reason,
      a.proof ?? null,
      a.revision ?? null,
      a.shipping ?? null,
    );
    db.prepare("UPDATE findings SET state=? WHERE key=?").run(a.outcome, a.key);
    db.prepare("UPDATE observations SET state=? WHERE key=? AND run=?").run(a.outcome, a.key, id);
  });
}

export function backlog(db) {
  return db
    .prepare(
      `SELECT f.key,f.state,f.lastSeen,f.sightings,json_extract(f.detail,'$.title') title,
    (SELECT reason FROM actions WHERE key=f.key ORDER BY id DESC LIMIT 1) lastAttempt
    FROM findings f ORDER BY f.lastSeen DESC`,
    )
    .all();
}
export { report, weekly, auditStatus } from "./reports.mjs";
