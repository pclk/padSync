// What this Mac has already verified, and which verifications are running. Shared by every worktree
// through ~/.padsync, so a merge worktree can use the passes of the thread it merges.
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, REPO, run, STATE_DIR, until } from "../../_lib/padsync.mjs";

const PASSES = path.join(STATE_DIR, "verified");
const RUNS = path.join(STATE_DIR, "verify-runs");
const MAX_AGE_MS = 24 * 60 * 60_000;

const files = (dir) => { try { return readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; } };
const read = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const names = (out) => out.split("\n").filter(Boolean);
/** Docs change what no check but the build sees, and that one has them in its `recheck`. */
const code = (list) => list.filter((f) => !/^docs\/|\.md$/.test(f));

/**
 * The checkout's exact content: a git tree of every file that isn't ignored, plus the files that differ
 * from the main it's based on. Uses a copy of the index, so nothing gets staged. Null outside a repo.
 */
export async function snapshot() {
  const index = await git(["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  if (index.code !== 0) return null;
  const dir = mkdtempSync(path.join(os.tmpdir(), "padsync-index-"));
  try {
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    copyFileSync(index.out, env.GIT_INDEX_FILE);
    if ((await git(["add", "-A"], { env })).code !== 0) return null;
    const tree = await git(["write-tree"], { env });
    if (tree.code !== 0) return null;
    const base = await git(["merge-base", "origin/main", "HEAD"]);
    const own = base.code === 0 ? await git(["diff", "--name-only", "--no-renames", base.out, tree.out]) : null;
    return { tree: tree.out, own: own?.code === 0 ? names(own.out) : null };
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Remembers that `check` passed on this content. */
export function recordPass(snap, check, cmd) {
  mkdirSync(PASSES, { recursive: true });
  for (const f of files(PASSES)) {
    const at = read(path.join(PASSES, f))?.at;
    if (!at || Date.now() - at > MAX_AGE_MS) rmSync(path.join(PASSES, f), { force: true });
  }
  const file = path.join(PASSES, `${snap.tree}-${check.replace(/\W/g, "_")}.json`);
  writeFileSync(`${file}.${process.pid}`, JSON.stringify({ ...snap, check, cmd, at: Date.now(), where: path.basename(REPO) }));
  renameSync(`${file}.${process.pid}`, file);
}

/**
 * Whether main moving from `pass` to `now` leaves a check's pass standing (pure, tested): the change
 * is the same files, and nothing that differs is one of them, something every check runs on, or something
 * this check reads (`recheck`). The files outside a change match the main it's based on, so everything
 * that differs came from main.
 */
export function survivesMerge(pass, now, differs, rerunAll, recheck) {
  if (!pass.own?.length || !now.own) return false;
  const own = code(now.own);
  if (!own.length || code(pass.own).join("\n") !== own.join("\n")) return false;
  if (recheck && differs.some((f) => new RegExp(recheck).test(f))) return false;
  return !code(differs).some((f) => own.includes(f) || new RegExp(rerunAll).test(f));
}

/** Finds a pass from the last day that still counts for a check: { why, moved } or null. */
export async function earlierPass(snap, check, cmd, { recheck, rerunAll }) {
  if (!snap) return null;
  const passes = files(PASSES).map((f) => read(path.join(PASSES, f)))
    .filter((p) => p?.check === check && p.cmd === cmd && Date.now() - p.at < MAX_AGE_MS)
    .sort((a, b) => b.at - a.at);
  const said = (p) => `${new Date(p.at).toTimeString().slice(0, 5)} in ${p.where}`;
  const same = passes.find((p) => p.tree === snap.tree);
  if (same) return { why: `passed on identical code at ${said(same)}`, moved: [] };
  for (const p of passes) {
    if (!survivesMerge(p, snap, [], rerunAll)) continue;
    const differs = await git(["diff", "--name-only", "--no-renames", p.tree, snap.tree]);
    if (differs.code !== 0) continue;
    const moved = names(differs.out);
    if (survivesMerge(p, snap, moved, rerunAll, recheck)) return { why: `passed at ${said(p)}; main has since changed other files only`, moved };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Running verifications.

const started = async (pid) => (await run("ps", ["-o", "lstart=", "-p", String(pid)], { quiet: true })).stdout.trim();

/** An older run a new one makes pointless (pure, tested): same checkout, other content, nothing the new one leaves out. */
export const supersedes = (mine, other) => other.repo === mine.repo && other.at < mine.at
  && !!mine.tree && !!other.tree && other.tree !== mine.tree && other.checks.every((c) => mine.checks.includes(c));

/** Registers this run and stops the older ones it replaces. Resolves { replaced: [pid], done() }. */
export async function startRun(snap, checks) {
  const mine = { pid: process.pid, started: await started(process.pid), repo: realpathSync(REPO), tree: snap?.tree ?? null, checks, at: Date.now() };
  mkdirSync(RUNS, { recursive: true });
  const file = path.join(RUNS, `${process.pid}.json`);
  writeFileSync(file, JSON.stringify(mine));
  const replaced = [];
  for (const f of files(RUNS)) {
    const other = read(path.join(RUNS, f));
    if (!other || other.pid === process.pid) continue;
    // The start time tells a live run from another process that got its number.
    const alive = async () => !!other.started && (await started(other.pid)) === other.started;
    if (!await alive()) { rmSync(path.join(RUNS, f), { force: true }); continue; }
    if (!supersedes(mine, other)) continue;
    process.kill(other.pid, "SIGTERM");
    replaced.push(other.pid);
    await until(async () => !await alive(), 35_000, 250);
  }
  return { replaced, done: () => rmSync(file, { force: true }) };
}

/** Stops a process and everything it started: npm and sh don't pass signals on. */
export async function stopTree(pid) {
  const rows = (await run("ps", ["-axo", "pid=,ppid="], { quiet: true })).stdout.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number));
  const tree = [pid];
  for (const parent of tree) tree.push(...rows.filter(([, p]) => p === parent).map(([child]) => child));
  for (const p of tree) try { process.kill(p, "SIGTERM"); } catch { /* already gone */ }
}
