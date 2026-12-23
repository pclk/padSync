// What this Mac has already verified, cached build artifacts, and which verifications are running.
// Shared by every worktree through ~/.padsync, so a merge worktree or sibling thread can reuse passes
// and APFS-cloned build outputs.
import { createHash } from "node:crypto";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, utimesSync, writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { git, REPO, run, STATE_DIR, until } from "../../_lib/padsync.mjs";

const PASSES = path.join(STATE_DIR, "verified");
const SUBSYS_PASSES = path.join(STATE_DIR, "verified-subsys");
const BUILD_CACHE = path.join(STATE_DIR, "build-cache");
const RUNS = path.join(STATE_DIR, "verify-runs");
const MAX_AGE_MS = 24 * 60 * 60_000;
const BUILD_CACHE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
const ARTIFACT_KINDS = ["web-out", "ios-sim", "mac-app"];

const files = (dir) => { try { return readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; } };
const read = (file) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const names = (out) => out.split("\n").filter(Boolean);
/** Docs change what no check but the build sees, and that one has them in its `recheck`. */
const code = (list) => list.filter((f) => !/^docs\/|\.md$/.test(f));

const sha256 = (value) => createHash("sha256").update(value).digest("hex");

// ---------------------------------------------------------------------------------------------
// Subsystem content-addressed hashing (single-pass over git ls-tree + git status -z).

const SHARED_NODE_MANIFESTS = new Set(["package.json", "package-lock.json"]);
const isTsFile = (f) => /\.[cm]?tsx?$/.test(f);
const isJsTsFile = (f) => /\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(f);
const isGeneratedDir = (f) => /^(out|worker\/dist|ios\/build|mac\/build|node_modules)\//.test(f);

/** Deterministic matchers defining every file that affects each verifiable subsystem. */
export const SUBSYSTEMS = {
  "web-out": (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("src/") || f.startsWith("public/") || f.startsWith("docs/developer/") ||
      f.startsWith("ios/PadSync/Renderer/") ||
      f === "index.html" || f === "vite.config.ts" || f === "scripts/vite-plugins.ts" ||
      f === "tsconfig.json" || SHARED_NODE_MANIFESTS.has(f)
    ),
  "worker-src": (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("worker/src/") || f === "worker/vite.config.ts" ||
      f === "worker/cloudflare.config.ts" || f === "worker/tsconfig.json" ||
      f === "worker/package.json" || f === "worker/package-lock.json" ||
      f.startsWith("src/lib/") || f === "bridge/live-routing.ts"
    ),
  "ios-sim": (f) =>
    !isGeneratedDir(f) && (
      (f.startsWith("ios/") && !f.endsWith(".md") && !/^ios\/(build|ChatReader|[^/]+\.xcodeproj)\//.test(f)) ||
      f.startsWith("src/notebook/Notebook.xcassets/") ||
      f.startsWith("tests/fixtures/pencil/native/") ||
      f.startsWith("src/chat-reader/") ||
      f === "scripts/build-chat-reader.mjs" || f === "scripts/build-ios-renderer.mjs" ||
      f === "scripts/xcodegen-if-stale.mjs" || f === "scripts/apple-build.sh" ||
      f === "src/globals.css" || SHARED_NODE_MANIFESTS.has(f)
    ),
  "mac-app": (f) =>
    !isGeneratedDir(f) && (
      (f.startsWith("mac/") && !f.endsWith(".md") && !/^mac\/(build|ChatReader|MarkdownReader|[^/]+\.xcodeproj)\//.test(f)) ||
      f === "ios/PadSync/Chat/ChatAnswer.swift" ||
      f === "ios/PadSync/Library/HandwritingReview.swift" ||
      f === "ios/PadSync/Settings/NotebookConnection.swift" ||
      f === "ios/PadSyncTests/ChatAnswerTests.swift" ||
      f.startsWith("ios/Packages/") || f.startsWith("ios/PadSync/Renderer/") ||
      f.startsWith("src/notebook/Notebook.xcassets/") || f.startsWith("docs/developer/") ||
      f === "bridge/transcribe.py" || f.startsWith("src/chat-reader/") ||
      f === "scripts/build-chat-reader.mjs" || f === "scripts/build-ios-renderer.mjs" ||
      f === "scripts/xcodegen-if-stale.mjs" || f === "scripts/apple-build.sh" ||
      f === "src/globals.css" || SHARED_NODE_MANIFESTS.has(f)
    ),
  typecheck: (f) =>
    !isGeneratedDir(f) && (
      isTsFile(f) || f === "tsconfig.json" || f === "worker/tsconfig.json" ||
      f === "bridge/tsconfig.json" || f === "tests/tsconfig.worker.json" ||
      f === "scripts/typecheck.mjs" ||
      SHARED_NODE_MANIFESTS.has(f) || f === "worker/package.json" || f === "worker/package-lock.json" ||
      f === "bridge/package.json" || f === "bridge/package-lock.json"
    ),
  lint: (f) =>
    !isGeneratedDir(f) && (
      isJsTsFile(f) || /^eslint\.config\./.test(f) ||
      SHARED_NODE_MANIFESTS.has(f) || f === "worker/package.json" || f === "worker/package-lock.json"
    ),
  ported: (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("src/") || f.startsWith("ios/") || f === "scripts/check-ported.mjs" ||
      SHARED_NODE_MANIFESTS.has(f)
    ),
  golden: (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("src/") || f.startsWith("tests/") || f === "scripts/check-golden.mjs" ||
      f === "vitest.golden.config.mts" || f === "vitest.config.mts" ||
      SHARED_NODE_MANIFESTS.has(f)
    ),
  pencil: (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("src/") || f.startsWith("tests/") || f === "vitest.config.mts" ||
      SHARED_NODE_MANIFESTS.has(f)
    ),
  "ios-renderer": (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("src/") || f.startsWith("ios/renderer/") || f.startsWith("ios/PadSync/Renderer/") ||
      f === "scripts/build-ios-renderer.mjs" || SHARED_NODE_MANIFESTS.has(f)
    ),
  "swift-packages": (f) =>
    !isGeneratedDir(f) && (
      f.startsWith("ios/Packages/") || f.startsWith("tests/golden/") || f === "scripts/apple-build.sh"
    ),
};

/** Maps each check id with a whole-subsystem input hash to its subsystem key. */
export const CHECK_SUBSYSTEM = {
  typecheck: "typecheck",
  lint: "lint",
  build: "web-out",
  ported: "ported",
  golden: "golden",
  pencil: "pencil",
  "ios-renderer": "ios-renderer",
  "ios-build": "ios-sim",
  "mac-build": "mac-app",
  "swift-packages": "swift-packages",
};

function hashWorkingFile(repo, rel) {
  const full = path.join(repo, rel);
  let st;
  try { st = lstatSync(full); } catch { return null; }
  if (st.isSymbolicLink()) {
    try { return `l:${readlinkSync(full)}`; } catch { return null; }
  }
  if (!st.isFile()) return null;
  const mode = (st.mode & 0o111) ? "x" : "f";
  return `${mode}:${sha256(readFileSync(full))}`;
}

/**
 * Computes deterministic SHA-256 hashes per subsystem in a single fast pass:
 * `git ls-tree -r -z HEAD` for tracked blobs + `git status --porcelain=v1 -z -uall`
 * hashing ONLY dirty or untracked files. Returns `{ all, hashes }` or `null` outside a repo / no HEAD.
 */
export async function subsystemHashes(repo = REPO) {
  const [lsRes, statusRes] = await Promise.all([
    git(["-C", repo, "ls-tree", "-r", "-z", "HEAD"]),
    git(["-C", repo, "status", "--porcelain=v1", "-z", "-uall"]),
  ]);
  if (lsRes.code !== 0 || statusRes.code !== 0) return null;

  const entries = new Map();
  if (lsRes.stdout) {
    for (const rec of lsRes.stdout.split("\0")) {
      if (!rec) continue;
      const tab = rec.indexOf("\t");
      if (tab < 0) continue;
      const meta = rec.slice(0, tab);
      const file = rec.slice(tab + 1);
      const parts = meta.split(" ");
      if (parts.length >= 3) entries.set(file, `${parts[0]}:${parts[2]}`);
    }
  }

  // Apply only dirty/untracked entries on top of HEAD's blob hashes.
  if (statusRes.stdout) {
    const tokens = statusRes.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok || tok.length < 4) continue;
      const xy = tok.slice(0, 2);
      const file = tok.slice(3);
      if (xy[0] === "R" || xy[0] === "C") {
        const oldPath = tokens[++i];
        if (xy[0] === "R" && oldPath) entries.delete(oldPath);
      }
      const tag = hashWorkingFile(repo, file);
      if (tag === null) entries.delete(file);
      else entries.set(file, tag);
    }
  }

  const keys = Object.keys(SUBSYSTEMS);
  const hashers = Object.fromEntries(keys.map((k) => [k, createHash("sha256").update(`subsys-v1:${k}\0`)]));
  const allHasher = createHash("sha256").update("all-v1\0");
  const sortedPaths = [...entries.keys()].sort();
  for (const f of sortedPaths) {
    const line = `${f}\0${entries.get(f)}\0`;
    allHasher.update(line);
    for (const k of keys) {
      if (SUBSYSTEMS[k](f)) hashers[k].update(line);
    }
  }
  const hashes = Object.fromEntries(keys.map((k) => [k, hashers[k].digest("hex").slice(0, 24)]));
  return { all: allHasher.digest("hex").slice(0, 32), hashes };
}

/** Content hash for partial `eslint <files>` passes: config + lockfiles + only the linted files. */
export function quickLintHash(lintFiles, repo = REPO) {
  const h = createHash("sha256").update("quick-lint-v1\0");
  const extras = ["eslint.config.mjs", "eslint.config.js", "package.json", "package-lock.json", "worker/package.json", "worker/package-lock.json"];
  for (const f of [...new Set([...extras, ...lintFiles])].sort()) {
    const tag = hashWorkingFile(repo, f);
    h.update(`${f}\0${tag ?? "missing"}\0`);
  }
  return h.digest("hex").slice(0, 24);
}

const subsysPassPath = (subsys, hash, check, cmd) =>
  path.join(SUBSYS_PASSES, `${subsys}-${hash}-${check.replace(/\W/g, "_")}-${sha256(cmd).slice(0, 8)}.json`);

/** O(1) lookup for a subsystem pass from the last 24 hours across all worktrees. */
export function subsystemPass(subsysState, check, cmd, { subsysOverride, hashOverride } = {}) {
  if (!subsysState && !hashOverride) return null;
  const subsys = subsysOverride ?? CHECK_SUBSYSTEM[check];
  const hash = hashOverride ?? subsysState?.hashes?.[subsys];
  if (!subsys || !hash) return null;
  const entry = read(subsysPassPath(subsys, hash, check, cmd));
  if (!entry || entry.check !== check || entry.cmd !== cmd || entry.hash !== hash) return null;
  if (!entry.at || Date.now() - entry.at > MAX_AGE_MS) return null;
  const said = `${new Date(entry.at).toTimeString().slice(0, 5)} in ${entry.where}`;
  return { why: `passed on identical code (${subsys}) at ${said}`, moved: [] };
}

/** Records a passing check into the O(1) subsystem cache. */
export function recordSubsystemPass(subsysState, check, cmd, { subsysOverride, hashOverride } = {}) {
  if (!subsysState && !hashOverride) return;
  const subsys = subsysOverride ?? CHECK_SUBSYSTEM[check];
  const hash = hashOverride ?? subsysState?.hashes?.[subsys];
  if (!subsys || !hash) return;
  mkdirSync(SUBSYS_PASSES, { recursive: true });
  const file = subsysPassPath(subsys, hash, check, cmd);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ subsys, hash, check, cmd, at: Date.now(), where: path.basename(REPO) }));
  renameSync(tmp, file);
  // Best-effort opportunistic cleanup so the directory never accumulates stale entries.
  const all = files(SUBSYS_PASSES);
  if (all.length > 400) {
    for (const f of all) {
      const at = read(path.join(SUBSYS_PASSES, f))?.at;
      if (!at || Date.now() - at > MAX_AGE_MS) rmSync(path.join(SUBSYS_PASSES, f), { force: true });
    }
  }
}

// ---------------------------------------------------------------------------------------------
// APFS build artifact cache (~/.padsync/build-cache/<kind>/<hash>/, LRU capped at 4 GB).

const artifactDir = (kind, hash) => path.join(BUILD_CACHE, kind, hash);

/** True if a cached build artifact exists for `kind` and `hash`. */
export function hasArtifact(kind, hash) {
  if (process.env.PADSYNC_DISABLE_ARTIFACT_CACHE === "1" || !kind || !hash) return false;
  return existsSync(path.join(artifactDir(kind, hash), ".ready"));
}

async function cloneDir(src, dst) {
  // Prefer APFS copy-on-write clone on macOS (fast, zero duplicate disk blocks).
  if (process.platform === "darwin") {
    const r = await run("cp", ["-cR", src, dst], { quiet: true });
    if (r.code === 0) return true;
    rmSync(dst, { recursive: true, force: true });
  }
  const r = await run("cp", ["-R", src, dst], { quiet: true });
  if (r.code === 0) return true;
  rmSync(dst, { recursive: true, force: true });
  return false;
}

/** Restores a cached build artifact into `destPath` atomically via APFS clone. */
export async function restoreArtifact(kind, hash, destPath) {
  if (!hasArtifact(kind, hash)) return false;
  const entry = artifactDir(kind, hash);
  const payload = path.join(entry, "payload");
  if (!existsSync(payload)) return false;
  mkdirSync(path.dirname(destPath), { recursive: true });
  const tmp = `${destPath}.restore-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const backup = `${destPath}.old-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    if (!await cloneDir(payload, tmp)) return false;
    const hadOld = existsSync(destPath);
    if (hadOld) renameSync(destPath, backup);
    try {
      renameSync(tmp, destPath);
    } catch (err) {
      if (hadOld && existsSync(backup)) renameSync(backup, destPath);
      throw err;
    }
    if (hadOld) rmSync(backup, { recursive: true, force: true });
    const now = new Date();
    try { utimesSync(entry, now, now); } catch { /* best effort */ }
    return true;
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
}

async function pruneBuildCache() {
  const entries = [];
  for (const kind of ARTIFACT_KINDS) {
    const dir = path.join(BUILD_CACHE, kind);
    if (!existsSync(dir)) continue;
    let namesInKind = [];
    try { namesInKind = readdirSync(dir); } catch { continue; }
    for (const name of namesInKind) {
      if (name.includes(".tmp-")) continue;
      const full = path.join(dir, name);
      let mtimeMs = 0;
      try { mtimeMs = lstatSync(full).mtimeMs; } catch { continue; }
      entries.push({ full, mtimeMs });
    }
  }
  if (!entries.length) return;
  const du = await run("du", ["-sk", ...entries.map((e) => e.full)], { quiet: true });
  if (du.code !== 0) return;
  const sized = [];
  let total = 0;
  for (const line of du.stdout.trim().split("\n")) {
    const m = /^(\d+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const bytes = Number(m[1]) * 1024;
    const entry = entries.find((e) => e.full === m[2]);
    if (!entry) continue;
    total += bytes;
    sized.push({ ...entry, bytes });
  }
  if (total <= BUILD_CACHE_MAX_BYTES) return;
  sized.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of sized) {
    if (total <= BUILD_CACHE_MAX_BYTES) break;
    rmSync(e.full, { recursive: true, force: true });
    total -= e.bytes;
  }
}

/** Saves `srcPath` into ~/.padsync/build-cache/<kind>/<hash>/ atomically, then enforces the 4 GB LRU cap. */
export async function cacheArtifact(kind, hash, srcPath) {
  if (process.env.PADSYNC_DISABLE_ARTIFACT_CACHE === "1" || !kind || !hash || !existsSync(srcPath)) return false;
  const kindDir = path.join(BUILD_CACHE, kind);
  const entry = artifactDir(kind, hash);
  if (hasArtifact(kind, hash)) {
    const now = new Date();
    try { utimesSync(entry, now, now); } catch { /* best effort */ }
    return true;
  }
  mkdirSync(kindDir, { recursive: true });
  const tmp = path.join(kindDir, `${hash}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`);
  try {
    mkdirSync(tmp, { recursive: true });
    if (!await cloneDir(srcPath, path.join(tmp, "payload"))) return false;
    writeFileSync(path.join(tmp, ".ready"), `${Date.now()}\n`);
    try {
      renameSync(tmp, entry);
    } catch {
      // Another process likely populated the same content-addressed entry concurrently.
      rmSync(tmp, { recursive: true, force: true });
    }
    await pruneBuildCache();
    return hasArtifact(kind, hash);
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Legacy git-tree snapshots (retained for full compatibility with merge-survival checks).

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
