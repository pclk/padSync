// One repair per audit, shared across scheduled worktrees. The scheduler supplies the
// live T3 snapshot. Only a landing checkpoint can authorize unattended shipping.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { atomic, candidates, getRun, home, openHistory } from "./history.mjs";
import { config, devices, readState, REPO, run } from "../../_lib/padsync.mjs";
import { lastShipped } from "../../ship/scripts/ship-lib.mjs";

const minute = 60_000, hour = 60 * minute, windowMs = 72 * hour;
const targets = ["worker", "bridge", "mac", "ipad", "iphone"];
const validSha = (s) => /^[a-f0-9]{7,40}$/.test(s);
const job = (db, id) => db.prepare("SELECT * FROM repair_jobs WHERE run=?").get(id);
const terminal = ["done", "attention", "stopped"];
const requestId = (j) => "padsync-resume-" + j.run + "-" + j.attempts;

export function watch(db, audit, thread, checkout) {
  if (!thread) return;
  db.prepare("INSERT OR IGNORE INTO repair_jobs(run,thread,checkout,updated) VALUES(?,?,?,?)")
    .run(audit.id, thread, checkout, audit.started);
}

// Bring a pre-upgrade audit under observation. A historical recovery can only
// be recorded with an already-landed commit and matching local receipts.
function adopt(db, id, { thread, sha, names }) {
  const audit = getRun(db, id, "complete");
  const path = thread.worktreePath;
  if (!thread.threadId || !path || job(db, id) || git(path, "rev-parse", "--show-toplevel") !== path ||
      git(path, "rev-parse", "--path-format=absolute", "--git-common-dir") !== git(REPO, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    throw Error("Expected the original unregistered audit checkout");
  if (git(path, "rev-parse", "HEAD") !== (sha || audit.revision)) throw Error("Unexpected checkout revision");
  if (sha && (!contains(sha, "origin/main") || !names?.length || missing(names, sha, readState("ship.json", {}), readState("installs.json", {})).length))
    throw Error("Incomplete historical release");
  return atomic(db, () => {
    watch(db, audit, thread.threadId, path);
    if (!sha) return { state: "watching" };
    db.prepare("UPDATE repair_jobs SET failed=?,sha=? WHERE run=?").run(thread.latestRunId, sha, id);
    return outcome(db, id, "done", "Recovered and confirmed " + names.join(", "), Date.now());
  });
}

function outcome(db, id, state, note, now, due = 0) {
  db.prepare("UPDATE repair_jobs SET state=?,note=?,updated=?,due=? WHERE run=?").run(state, note, now, due, id);
  return { state, note };
}

function delivered(db, id, wanted, result, now) {
  const left = wanted.filter((name) => result?.targets?.[name]?.ok !== true);
  db.prepare("UPDATE repair_jobs SET targets=? WHERE run=?").run(JSON.stringify(left), id);
  if (!left.length) return outcome(db, id, "done", wanted.length ? "Confirmed " + wanted.join(", ") : "No release requested", now);
  const detail = left.map((name) => name + " " + (result?.targets?.[name]?.detail || "unconfirmed")).join(", ");
  const exhausted = job(db, id).deliveries >= 2;
  const delay = job(db, id).deliveries ? 2 * hour : 15 * minute;
  return outcome(db, id, exhausted ? "attention" : "shipping", detail.slice(0, 350), now, now + (exhausted ? 0 : delay));
}

// The land hook is inert outside the original dedicated quality checkout.
export function releaseJournal(checkout, thread, dir = home()) {
  if (!existsSync(join(dir, "history.sqlite"))) return;
  const db = openHistory(dir);
  const j = db.prepare(`SELECT j.run FROM repair_jobs j JOIN runs r ON j.run=r.id
    WHERE j.thread=? AND j.checkout=? AND r.phase='complete' ORDER BY r.started DESC LIMIT 1`).get(thread, checkout);
  db.close();
  if (!j) return;
  const write = (fn) => {
    const store = openHistory(dir);
    try { atomic(store, () => fn(store)); } finally { store.close(); }
  };
  return {
    prepare(sha, names) {
      const wanted = names.filter((t) => targets.includes(t));
      write((store) => store.prepare(`UPDATE repair_jobs SET sha=?,targets=?,deliveries=0,state='landing',
        updated=?,due=?,note='Awaiting push and release confirmation' WHERE run=?`)
        .run(sha, JSON.stringify(wanted), Date.now(), Date.now() + 15 * minute, j.run));
    },
    finish(sha, result) {
      write((store) => {
        const row = job(store, j.run);
        if (row.sha === sha) delivered(store, j.run, JSON.parse(row.targets), result, Date.now());
      });
    },
  };
}

export function pendingJobs(db, now = Date.now()) {
  db.prepare(`UPDATE repair_jobs SET state='attention',note='Recovery window expired',updated=?
    WHERE state IN ('landing','resuming','shipping','releasing') AND due<=?
    AND run IN (SELECT id FROM runs WHERE started<?)`).run(now, now, now - windowMs);
  return db.prepare(`SELECT j.run,j.thread,j.checkout,j.state,j.sha,j.targets,j.attempts,j.deliveries,r.day,r.lane
    FROM repair_jobs j JOIN runs r ON j.run=r.id WHERE r.phase='complete' AND j.due<=?
    AND ((j.state='watching' AND r.started>=?) OR j.state IN ('landing','shipping','releasing','resuming'))
    ORDER BY j.updated`).all(now, now - windowMs);
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", timeout: 60_000 }).trim();
function contains(sha, ref) {
  if (!validSha(sha) || !(ref === "origin/main" || validSha(ref))) return false;
  const result = spawnSync("git", ["merge-base", "--is-ancestor", sha, ref], { cwd: REPO });
  if (result.status !== 0 && result.status !== 1) throw Error("Cannot verify release ancestry");
  return result.status === 0;
}

export function missing(names, sha, shipped, installs, includes = contains) {
  return names.filter((name) => {
    if (!targets.includes(name)) throw Error("Unknown release target");
    const receipt = lastShipped(name, shipped, installs);
    return !receipt || !includes(sha, receipt);
  });
}

function inspect(j) {
  const head = git(REPO, "rev-parse", "origin/main");
  if (j.sha && contains(j.sha, head)) {
    const left = missing(JSON.parse(j.targets), j.sha, readState("ship.json", {}), readState("installs.json", {}));
    return { landed: true, left, head, ready: git(REPO, "rev-parse", "HEAD") === head && !git(REPO, "status", "--porcelain") };
  }
  const tip = git(j.checkout, "rev-parse", "HEAD");
  return { landed: false, unfinished: Boolean(git(j.checkout, "status", "--porcelain")) || !contains(tip, head) };
}

const transient = /timed? ?out|sent nothing for|not responding|gateway|API unknown|overloaded|connection (?:reset|lost|closed)|ECONNRESET|\b(502|503|504)\b/i;
const paused = (t) => t.archived || t.snoozed || t.settled || t.activeRunId || t.pendingRequestCount ||
  t.waitingForInput || t.pendingBackgroundTasks?.length || t.blockedOnThreadWait;

export function claim(db, id, snapshot, inspectRepo = inspect, now = Date.now()) {
  return atomic(db, () => {
    const j = job(db, id), audit = getRun(db, id, "complete");
    const { thread: t, latest, error, authorization } = snapshot;
    const skip = (note) => ({ state: "skip", note });
    const stop = (note) => outcome(db, id, "attention", note, now);
    if (!j || terminal.includes(j.state) || j.due > now) return skip("Inactive or cooling down");
    if (audit.started < now - windowMs) return skip("Expired");
    if (t.threadId !== j.thread || t.worktreePath !== j.checkout || !latest.runId ||
        t.latestRunId !== latest.runId || t.status !== latest.status || paused(t)) return skip("Stale or busy thread");
    if (["cancelled", "rolled_back"].includes(t.status)) return outcome(db, id, "stopped", "Cancelled by owner", now);
    if (!["failed", "interrupted", "completed"].includes(t.status)) return skip("Still active");
    const ended = Date.parse(latest.completedAt);
    if (!Number.isFinite(ended) || ended < audit.started || ended > now - 10 * minute) return skip("Wait for the original run");
    if (db.prepare("SELECT 1 FROM actions WHERE run=? AND outcome IN ('blocked','rejected')").get(id))
      return outcome(db, id, "stopped", "Repair was blocked or rejected", now);
    const failed = latest.status !== "completed";
    if (failed && !(error?.type === "error" && error.runId === latest.runId && error.title === "Provider error" &&
        transient.test(error.text) && !/cancel|abort|permission|credential|payment|quota|denied|stopped by/i.test(error.text)))
      return skip("No confirmed transient provider failure");
    if (!failed && j.state === "watching") return skip("No interruption");
    const eligible = audit.mode === "repair" && candidates(db, audit).includes(authorization?.key);
    const approved = authorization?.owner === true || eligible;
    if (!j.sha && !approved && failed) return skip("Missing original repair approval");
    const repo = inspectRepo(j);
    if (repo.landed) {
      db.prepare("UPDATE repair_jobs SET failed=COALESCE(failed,?) WHERE run=?").run(latest.runId, id);
      if (!repo.left.length) return outcome(db, id, "done", "Confirmed by release receipts", now);
      if (j.deliveries >= 2) return stop("Delivery retry budget exhausted");
      if (!repo.ready) return skip("Need a clean checkout at current origin/main");
      if (db.prepare("SELECT 1 FROM repair_jobs WHERE state='releasing' AND due>?").get(now)) return skip("Another release is active");
      db.prepare("UPDATE repair_jobs SET targets=?,deliveries=deliveries+1 WHERE run=?").run(JSON.stringify(repo.left), id);
      outcome(db, id, "releasing", "Checking " + repo.left.join(", "), now, now + 2 * hour);
      return { state: "release", targets: repo.left, head: repo.head, sha: j.sha, attempt: j.deliveries + 1 };
    }
    if (!failed || !repo.unfinished) return stop("No confirmed landing or unfinished changes. Check the original result");
    if (!approved) return skip("Missing original repair approval");
    if (j.resumed && latest.runId !== j.resumed) return skip("A different turn superseded the retry");
    if (latest.runId === j.failed && j.resumed) return skip("Continuation already accepted");
    if (latest.runId !== j.failed) {
      if (j.attempts >= 2) return stop("Implementation retry budget exhausted");
      db.prepare("UPDATE repair_jobs SET failed=?,resumed=NULL,attempts=attempts+1 WHERE run=?").run(latest.runId, id);
    }
    const current = job(db, id);
    outcome(db, id, "resuming", "Requested a continuation in the original checkout", now, now + 30 * minute);
    return {
      state: "resume", threadId: j.thread, clientRequestId: requestId(current), mode: "queue",
      message: "Resume only the approved interrupted padSync repair for audit " + id +
        ". Check for newer owner instructions, active work, changes on main and release receipts first. Stop if superseded or already delivered. Preserve the existing worktree and the original scope, review, cost and verification limits. Never rerun an audit, paid evaluation or collection. Use the normal land skill only for unlanded changes. Report the commit and actual delivery, or the precise blocker.",
    };
  });
}

export function sent(db, id, request, runId) {
  return atomic(db, () => {
    const j = job(db, id);
    if (j?.state !== "resuming" || request !== requestId(j) || !runId || runId === j.failed || (j.resumed && j.resumed !== runId))
      throw Error("Unexpected continuation");
    db.prepare("UPDATE repair_jobs SET resumed=?,note='Continuation accepted by T3' WHERE run=?").run(runId, id);
    return { state: "resuming" };
  });
}

// Never push from recovery. For a missing or interrupted deployment only retry the
// current main workflow once. A successful newer deployment covers older repairs.
export function deploymentAction(info, attempt) {
  if (attempt !== 1) return "verify";
  if (!info) return "dispatch";
  if (info.status === "completed" && ["failure", "timed_out", "startup_failure"].includes(info.conclusion)) return "rerun";
  return "verify";
}

async function recoverWorker(plan, execute) {
  // An interrupted deployment may have left the version endpoint unavailable.
  const live = await fetch(config().prodUrl + "/version.json?t=" + Date.now(), {
    signal: AbortSignal.timeout(10000), headers: { "cache-control": "no-cache" },
  }).then(async (response) => response.ok && (await response.json()).sha).catch(() => null);
  if (live && contains(plan.sha, live)) return { ok: true, detail: "Already live" };
  const gh = async (...args) => {
    const r = await execute("gh", args, { timeout: 60_000, quiet: true });
    if (r.code !== 0) throw Error("Could not check or restart the deployment workflow");
    return r.stdout;
  };
  const [info] = JSON.parse(await gh("run", "list", "--workflow", "deploy.yml", "--commit", plan.head,
    "--branch", "main", "--json", "databaseId,status,conclusion", "--limit", "1"));
  const action = deploymentAction(info, plan.attempt);
  if (action === "rerun") await gh("run", "rerun", String(info.databaseId), "--failed");
  if (action === "dispatch") await gh("workflow", "run", "deploy.yml", "--ref", "main");
  return null;
}

export async function release(db, id, plan, ship = shipTargets, worker = recoverWorker, list = devices) {
  const results = {};
  const needsUser = [];
  const offline = [];
  const shipPart = async (names) => {
    const result = await ship(names, plan);
    Object.assign(results, result.targets);
    needsUser.push(...(result.needsUser ?? []));
  };
  try {
    if (plan.targets.includes("worker")) {
      const live = await worker(plan, run);
      if (live) results.worker = live;
      else await shipPart(["worker"]);
    }
    const mobile = plan.targets.filter((t) => t === "ipad" || t === "iphone");
    if (mobile.length) {
      const available = (await list()).devices;
      for (const name of mobile) {
        if (!available.some((d) => d.kind === name && d.physical && d.paired && d.tunnel !== "unavailable")) {
          offline.push(name);
          results[name] = { ok: false, detail: "waiting for connection" };
        }
      }
    }
    const rest = plan.targets.filter((t) => t !== "worker" && !offline.includes(t));
    if (rest.length && (!plan.targets.includes("worker") || results.worker?.ok === true)) await shipPart(rest);
  } catch (e) {
    for (const name of plan.targets) results[name] ??= { ok: false, detail: e.message };
  }
  return atomic(db, () => {
    const j = job(db, id);
    if (j.state !== "releasing" || j.sha !== plan.sha || j.deliveries !== plan.attempt) throw Error("Release superseded");
    if (offline.length && plan.targets.every((t) => offline.includes(t) || results[t]?.ok === true))
      db.prepare("UPDATE repair_jobs SET deliveries=deliveries-1 WHERE run=?").run(id);
    const result = delivered(db, id, plan.targets, { targets: results }, Date.now());
    return { ...result, targets: results, needsUser };
  });
}

async function shipTargets(names, plan) {
  if (git(REPO, "rev-parse", "HEAD") !== plan.head || git(REPO, "rev-parse", "origin/main") !== plan.head ||
      git(REPO, "status", "--porcelain")) throw Error("Release checkout changed");
  const result = await run(process.execPath, [join(REPO, ".claude/skills/ship/scripts/ship.mjs"),
    "--targets", names.join(","), "--config", "Release", "--json-only"], { timeout: 100 * minute });
  return JSON.parse(result.stdout.trim().split("\n").pop());
}

if (import.meta.main) {
  process.umask(0o077);
  const [action, id, request, runId] = process.argv.slice(2);
  const db = openHistory();
  try {
    let result;
    if (action === "pending") result = { jobs: pendingJobs(db) };
    else if (action === "adopt") result = adopt(db, id, JSON.parse(readFileSync(0, "utf8")));
    else if (action === "sent") result = sent(db, id, request, runId);
    else if (action === "check") {
      const snapshot = JSON.parse(readFileSync(0, "utf8"));
      git(REPO, "fetch", "--quiet", "origin", "main");
      result = claim(db, id, snapshot);
      if (result.state === "release") result = await release(db, id, result);
    } else throw Error("Use pending, check ID or adopt ID with a T3 snapshot on stdin, or sent ID REQUEST RUN");
    console.log(JSON.stringify({ ok: true, ...result }));
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }));
    process.exitCode = 1;
  } finally {
    db.close();
  }
}
