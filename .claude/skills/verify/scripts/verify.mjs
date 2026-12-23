#!/usr/bin/env node
// Picks the checks a change needs (verify-rules.json) and runs them, cheapest first.
//
//   node .claude/skills/verify/scripts/verify.mjs                 # plan only: which checks and why
//   node .claude/skills/verify/scripts/verify.mjs --run           # the change's own quick checks (stops at the first failure)
//   node .claude/skills/verify/scripts/verify.mjs --run --only dev:ink                       # one device check, by name
//   node .claude/skills/verify/scripts/verify.mjs --run --only ios-unit --test InkTilesTests # one Swift test class
//   node .claude/skills/verify/scripts/verify.mjs --run --only ios-unit --test auto          # Swift test classes related to changed files
//   node .claude/skills/verify/scripts/verify.mjs --run --full    # everything the files map to: only when the owner asks
//   options: --base <ref> (default: merge-base with origin/main)   --files a,b (instead of git)
//            --only id,id   --skip id,id   --include id,id (force-add)   --keep-going   --headed
//            --fresh (run checks again even if they passed)
//
// Plain --run never uses a simulator, a second device or a Mac window: it lists those checks as optional.
//
// A check that passed on identical subsystem content in the last day isn't run again, in any worktree
// (~/.padsync/verified-subsys). Built web/iOS/Mac outputs are APFS-cloned from ~/.padsync/build-cache.
// When main moves under files the change doesn't touch, passes still count, except where main changed
// what the check reads (`recheck` in the rules). A new run stops an older one of the same worktree
// that it makes pointless.
//
// Two-device checks share ONE direct-Miniflare local Worker (isolated test-* rooms, leaving the default
// room clean for mac-app) and batch 2+ dev:* checks in parallel through scripts/two-device/suite.mjs.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { browserLane, hostLock, hostSlot } from "../../../../scripts/host-lock.mjs";
import { makeRoomName } from "../../../../scripts/two-device/devices.mjs";
import { acquireSimulator, simulatorEnv } from "../../../../scripts/two-device/sim-pool.mjs";
import { emit, git, parseArgs, REPO, run, until } from "../../_lib/padsync.mjs";
import {
  cacheArtifact, CHECK_SUBSYSTEM, earlierPass, hasArtifact, quickLintHash,
  recordPass, recordSubsystemPass, restoreArtifact, snapshot, startRun,
  stopTree, subsystemHashes, subsystemPass,
} from "./history.mjs";

export const RULES = JSON.parse(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../verify-rules.json"), "utf8"));

const APPLE_LOCAL_CHECKS = new Set(["ios-build", "mac-build", "mac-unit", "swift-packages"]);
const VITEST_CHECKS = new Set(["unit", "unit-related", "pencil", "golden"]);

// ---------------------------------------------------------------------------------------------
// Selection & static import graph (pure / injectable, tested).

/** Added lines of a unified diff, per file: { file: "added text" }. */
export function addedByFile(diff) {
  const out = {};
  let file = null;
  for (const l of diff.split("\n")) {
    const m = /^\+\+\+ b\/(.+)$/.exec(l);
    if (m) { file = m[1]; out[file] = out[file] ?? ""; continue; }
    if (file && l.startsWith("+") && !l.startsWith("+++")) out[file] += `${l.slice(1)}\n`;
  }
  return out;
}

/**
 * Changed files + added diff text → { selected: Map(check → Set(reasons)), optional, skipped, warnings }.
 * `quick` (the default run) leaves the device checks and whole suites out and lists them as `optional`.
 * `platform` "darwin" allows Xcode checks; others skip them with a reason.
 */
export function select(files, added = {}, { quick = false, platform = "darwin", rules = RULES } = {}) {
  const selected = new Map();
  const skipped = [];
  const optional = [];
  const want = (check, why) => {
    if (!selected.has(check)) selected.set(check, new Set());
    selected.get(check).add(why);
  };
  const addedAll = Object.values(added).join("\n");
  for (const r of rules.rules) {
    let hits = [];
    if (r.paths) hits = files.filter((f) => new RegExp(r.paths).test(f));
    if (r.diff) {
      const re = new RegExp(r.diff);
      const inFiles = Object.entries(added).filter(([f, t]) => re.test(t) && (!r.paths || new RegExp(r.paths).test(f))).map(([f]) => f);
      hits = r.paths ? hits.filter((f) => inFiles.includes(f)) : inFiles;
    }
    if (!hits.length) continue;
    for (const c of r.checks) want(c, `${r.why}: ${hits.slice(0, 3).join(", ")}${hits.length > 3 ? ` +${hits.length - 3}` : ""}`);
  }
  for (const [c] of [...selected]) {
    const def = rules.checks[c];
    if (!def) { skipped.push({ check: c, reason: "unknown check id in verify-rules.json" }); selected.delete(c); continue; }
    if (!quick && def.quickOnly) { selected.delete(c); continue; }
    if (def.mac && platform !== "darwin") { skipped.push({ check: c, reason: "needs macOS with Xcode" }); selected.delete(c); continue; }
    if (quick && (def.worker || def.simulator || def.fullOnly)) {
      // The related tests stand in for the whole unit suite, so there's nothing to choose there.
      if (c !== "unit") optional.push({ check: c, minutes: def.cost, why: [...selected.get(c)] });
      selected.delete(c);
    }
  }
  // Two-device checks run against the last build: make sure there is a fresh one.
  if ([...selected.keys()].some((c) => rules.checks[c]?.worker) && !selected.has("build")) want("build", "the local Worker serves the last build");
  const warnings = [];
  for (const w of rules.warnings ?? []) {
    const pathOk = !w.paths || files.some((f) => new RegExp(w.paths).test(f));
    const diffOk = !w.diff || Object.entries(added).some(([f, t]) => (!w.paths || new RegExp(w.paths).test(f)) && new RegExp(w.diff).test(t));
    if (pathOk && diffOk && (w.paths || w.diff)) warnings.push(w.message);
  }
  void addedAll;
  return { selected, optional, skipped, warnings };
}

/** Strips single-line and multi-line comments while preserving string literals and line count. */
export function stripComments(code) {
  let out = "";
  let i = 0;
  const n = code.length;
  let lastNonWs = "";
  while (i < n) {
    const ch = code[i];
    const next = code[i + 1];
    // Line comment
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && code[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    // String or template literal
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = code[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += code[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
      lastNonWs = q;
      continue;
    }
    // Simple regex literal guard so quotes/slashes inside regexes don't break parsing.
    if (ch === "/" && (lastNonWs === "" || "=(,[!&|?:;{}\n".includes(lastNonWs))) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < n && code[j] !== "\n") {
        if (code[j] === "\\" && j + 1 < n) { j += 2; continue; }
        if (code[j] === "[") inClass = true;
        else if (code[j] === "]") inClass = false;
        else if (code[j] === "/" && !inClass) { closed = true; break; }
        j++;
      }
      if (closed) {
        out += " ".repeat(j - i + 1);
        i = j + 1;
        lastNonWs = "/";
        continue;
      }
    }
    out += ch;
    if (ch !== " " && ch !== "\t" && ch !== "\r") lastNonWs = ch;
    i++;
  }
  return out;
}

const isAllTypeSpecifiers = (braceContent) => {
  const parts = braceContent.split(",").map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => /^type\s+/.test(p));
};

const STATIC_IMPORT_RE = /(?:^|[;\n])\s*import\s+(type\s+)?(?:(\{[^}]*\})|(\*\s+as\s+[\w$]+)|([\w$]+(?:\s*,\s*(?:\{[^}]*\}|\*\s+as\s+[\w$]+))?))?\s*(?:from\s+)?["']([^"']+)["']/g;
const EXPORT_FROM_RE = /(?:^|[;\n])\s*export\s+(type\s+)?(\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s+from\s+["']([^"']+)["']/g;
const DYNAMIC_IMPORT_RE = /(?<![.\w$])(?:import|vi\.mock|vi\.doMock)\s*\(\s*["']([^"']+)["']/g;

/** Extracts runtime module specifiers from JS/TS source, ignoring comments and type-only edges. */
export function extractRuntimeImports(source) {
  const clean = stripComments(source);
  const specs = new Set();

  STATIC_IMPORT_RE.lastIndex = 0;
  let m;
  while ((m = STATIC_IMPORT_RE.exec(clean))) {
    const [, typeKw, braceClause, , defaultAndMaybeMore, spec] = m;
    if (typeKw) continue;
    // Skip `import { type A, type B } from "..."` and `import Foo, { type A } from "..."`? (Default is runtime!)
    if (braceClause && !defaultAndMaybeMore && isAllTypeSpecifiers(braceClause.slice(1, -1))) continue;
    specs.add(spec);
  }

  EXPORT_FROM_RE.lastIndex = 0;
  while ((m = EXPORT_FROM_RE.exec(clean))) {
    const [, typeKw, clause, spec] = m;
    if (typeKw) continue;
    if (clause.startsWith("{") && isAllTypeSpecifiers(clause.slice(1, -1))) continue;
    specs.add(spec);
  }

  DYNAMIC_IMPORT_RE.lastIndex = 0;
  while ((m = DYNAMIC_IMPORT_RE.exec(clean))) specs.add(m[1]);

  return [...specs];
}

const normalizePosix = (p) => path.posix.normalize(p.replace(/\\/g, "/")).replace(/^\.\//, "");
const RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".mjs", ".cjs", ".js", "/index.ts", "/index.tsx", "/index.mts", "/index.mjs", "/index.js"];
const stemOf = (p) => normalizePosix(p).replace(/\.(?:[cm]?tsx?|[cm]?js)$/, "").replace(/\/index$/, "");

/** Resolves `@/...` and relative module specifiers to repo-relative paths (null for external packages). */
export function resolveModuleSpec(fromFile, spec, exists) {
  if (!spec) return null;
  let raw;
  if (spec.startsWith("@/")) raw = `src/${spec.slice(2)}`;
  else if (spec.startsWith("./") || spec.startsWith("../")) raw = path.posix.join(path.posix.dirname(normalizePosix(fromFile)), spec);
  else return null;
  raw = normalizePosix(raw);

  if (typeof exists === "function") {
    const candidates = [raw];
    const stripped = raw.replace(/\.(?:[cm]?js)$/, "");
    if (stripped !== raw) {
      for (const ext of [".ts", ".tsx", ".mts", ".mjs", ".js"]) candidates.push(stripped + ext);
    }
    for (const ext of RESOLVE_EXTS) candidates.push(raw + ext);
    for (const c of candidates) {
      if (exists(c)) return c;
    }
  }
  return stemOf(raw);
}

const NON_JS_SCRIPT_DIRS = /^(?:scripts|\.claude\/skills)\//;
const MODULE_SCAN_DIRS = ["src", "worker/src", "bridge", "scripts", ".claude/skills"];
const MODULE_EXT_RE = /\.(?:[cm]?tsx?|[cm]?js)$/;

function walkModules(rootDir, repo, out) {
  let entries;
  try { entries = readdirSync(rootDir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (e.name === "node_modules" || e.name === "dist" || e.name === "build" || e.name === ".git") continue;
    const full = path.join(rootDir, e.name);
    if (e.isDirectory()) walkModules(full, repo, out);
    else if (e.isFile() && MODULE_EXT_RE.test(e.name)) out.push(normalizePosix(path.relative(repo, full)));
  }
}

/**
 * Test files related to changed files via a static runtime import graph (bounded depth-2 transitive
 * reverse BFS, ignoring comments and type-only imports/exports). Backward-compatible with 3-arg calls.
 */
export function relatedTests(files, testFiles, readTest, opts = {}) {
  const normFiles = files.map(normalizePosix);
  const normTests = testFiles.map(normalizePosix);
  const out = new Set(normFiles.filter((f) => /^tests\/.*\.test\.ts$/.test(f)));
  const changedModules = normFiles.filter((f) => MODULE_EXT_RE.test(f) && !f.startsWith("tests/"));
  const changedScripts = normFiles.filter((f) => NON_JS_SCRIPT_DIRS.test(f) && !MODULE_EXT_RE.test(f));
  if (!changedModules.length && !changedScripts.length) return [...out].sort();

  const { readModule, exists, moduleFiles, maxDepth = 2 } = opts;

  // Full reverse runtime import graph when readModule is supplied (CLI path & graph tests).
  if (typeof readModule === "function") {
    const fileExists = typeof exists === "function" ? exists : (p) => readModule(p) !== null;
    const reverse = new Map();
    const addEdge = (target, importer) => {
      let set = reverse.get(target);
      if (!set) { set = new Set(); reverse.set(target, set); }
      set.add(importer);
    };
    const seenSources = new Set();
    const indexFile = (f, content) => {
      if (content == null || seenSources.has(f)) return;
      seenSources.add(f);
      for (const spec of extractRuntimeImports(content)) {
        const resolved = resolveModuleSpec(f, spec, fileExists);
        if (!resolved) continue;
        addEdge(resolved, f);
        addEdge(stemOf(resolved), f);
      }
    };

    if (Array.isArray(moduleFiles)) {
      for (const m of moduleFiles) {
        const nm = normalizePosix(m);
        if (!nm.startsWith("tests/")) indexFile(nm, readModule(nm));
      }
    }
    const testTexts = new Map();
    for (const t of normTests) {
      const text = readTest(t);
      testTexts.set(t, text);
      indexFile(t, text);
    }

    const testSet = new Set(normTests);
    const visited = new Set();
    let frontier = [];
    for (const m of changedModules) {
      for (const key of [m, stemOf(m)]) {
        if (!visited.has(key)) { visited.add(key); frontier.push(key); }
      }
    }
    for (let depth = 0; depth <= maxDepth && frontier.length; depth++) {
      const next = [];
      for (const node of frontier) {
        const importers = reverse.get(node);
        if (!importers) continue;
        for (const imp of importers) {
          if (testSet.has(imp)) {
            out.add(imp);
            continue;
          }
          if (depth < maxDepth) {
            for (const key of [imp, stemOf(imp)]) {
              if (!visited.has(key)) { visited.add(key); next.push(key); }
            }
          }
        }
      }
      frontier = next;
    }

    // Exact full-repo-relative path matches for CLI scripts invoked via subprocess in tests
    // (never bare basenames, so `worker/src/api/types.ts` produces zero false positives).
    const scriptPaths = [...changedScripts, ...changedModules.filter((f) => NON_JS_SCRIPT_DIRS.test(f))];
    if (scriptPaths.length) {
      for (const t of normTests) {
        const text = testTexts.get(t) ?? "";
        if (scriptPaths.some((sp) => text.includes(`"${sp}"`) || text.includes(`'${sp}'`))) out.add(t);
      }
    }
    return [...out].sort();
  }

  // Backward-compatible 3-arg mode: exact resolved runtime imports only (no basename matching).
  const changedStems = new Set(changedModules.map(stemOf));
  const changedExact = new Set(changedModules);
  for (const t of normTests) {
    const text = readTest(t);
    for (const spec of extractRuntimeImports(text)) {
      const resolved = resolveModuleSpec(t, spec, exists);
      if (!resolved) continue;
      if (changedExact.has(resolved) || changedStems.has(stemOf(resolved))) {
        out.add(t);
        break;
      }
    }
  }
  return [...out].sort();
}

const SWIFT_COMMON_TYPES = new Set([
  "Body", "State", "View", "Item", "Node", "Error", "CodingKeys", "Config", "Result",
  "Entry", "Options", "Action", "Event", "Model", "Store", "Context", "Value", "Header",
  "Footer", "Row", "Cell", "Data", "Info", "Meta", "Kind", "Mode", "Type", "Style",
]);

const SWIFT_DECL_RE = /\b(?:(?:public|internal|private|fileprivate|open|final)\s+)*(?:struct|class|enum|protocol|actor)\s+([A-Z]\w*)/g;
const SWIFT_TEST_CLASS_RE = /@Suite(?:\([^)]*\))?\s*(?:(?:public|internal|private|fileprivate|final|@MainActor)\s+)*(?:struct|class)\s+(\w+)|\b(?:final\s+)?class\s+(\w+)\s*:\s*XCTestCase\b/g;

/**
 * Finds Swift test classes in `target` (`PadSyncTests` or `PadSyncMacTests`) related to changed Swift files.
 */
export function relatedSwiftTests(files, target, repo = REPO) {
  const testRelDir = target === "PadSyncMacTests" ? "mac/PadSyncMacTests" : target === "PadSyncTests" ? "ios/PadSyncTests" : null;
  if (!testRelDir) return [];
  const testDir = path.join(repo, testRelDir);
  if (!existsSync(testDir)) return [];

  const matched = new Set();
  const symbols = new Set();
  for (const raw of files) {
    const f = normalizePosix(raw);
    if (!f.endsWith(".swift")) continue;
    if (f.startsWith(`${testRelDir}/`) && f.endsWith("Tests.swift")) {
      const full = path.join(repo, f);
      if (existsSync(full)) {
        const clean = stripComments(readFileSync(full, "utf8"));
        SWIFT_TEST_CLASS_RE.lastIndex = 0;
        let found = false;
        let m;
        while ((m = SWIFT_TEST_CLASS_RE.exec(clean))) {
          matched.add(m[1] || m[2]);
          found = true;
        }
        if (!found) matched.add(path.posix.basename(f, ".swift"));
      } else {
        matched.add(path.posix.basename(f, ".swift"));
      }
      continue;
    }
    const full = path.join(repo, f);
    if (!existsSync(full)) continue;
    const clean = stripComments(readFileSync(full, "utf8"));
    SWIFT_DECL_RE.lastIndex = 0;
    let m;
    while ((m = SWIFT_DECL_RE.exec(clean))) {
      const name = m[1];
      if (name.length >= 4 && !SWIFT_COMMON_TYPES.has(name)) symbols.add(name);
    }
  }

  if (!symbols.size) return [...matched].sort();
  const symbolPatterns = [...symbols].map((s) => new RegExp(`\\b${s}\\b`));
  const walkSwift = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? walkSwift(full) : e.name.endsWith("Tests.swift") ? [full] : [];
  });
  for (const full of walkSwift(testDir)) {
    const clean = stripComments(readFileSync(full, "utf8"));
    if (!symbolPatterns.some((re) => re.test(clean))) continue;
    SWIFT_TEST_CLASS_RE.lastIndex = 0;
    let found = false;
    let m;
    while ((m = SWIFT_TEST_CLASS_RE.exec(clean))) {
      matched.add(m[1] || m[2]);
      found = true;
    }
    if (!found) matched.add(path.basename(full, ".swift"));
  }
  return [...matched].sort();
}

// ---------------------------------------------------------------------------------------------

async function changedFiles(base) {
  const committed = (await git(["diff", "--name-only", `${base}...HEAD`])).out.split("\n");
  const working = (await git(["diff", "--name-only", "HEAD"])).out.split("\n");
  const untracked = (await git(["ls-files", "--others", "--exclude-standard"])).out.split("\n").filter((f) => !f.startsWith(".claude/"));
  return [...new Set([...committed, ...working, ...untracked])].filter(Boolean);
}

const freePort = () => new Promise((ok) => { const s = net.createServer(); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); }); });

/** A local Worker on a free port with a fresh room; { base, stop } or { error }. Used by screenshot-tour too. */
export async function startWorker(extraEnv = {}) {
  if (!existsSync(path.join(REPO, "worker/.dev.vars"))) return { error: "worker/.dev.vars is missing (test secrets; see scripts/two-device/README.md)" };
  const vitePort = await freePort();
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "padsync-verify-room-"));
  // Let the OS bind the proxy atomically. Only our child can signal readiness,
  // even if a different checkout is already answering /health nearby.
  const proc = spawn(process.execPath, [path.join(REPO, "scripts/two-device/serve.mjs")], {
    cwd: REPO, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, ...extraEnv, PORT: "0", PADSYNC_VITE_PORT: String(vitePort), PADSYNC_STATE_DIR: stateDir },
  });
  let out = "";
  proc.stdout.on("data", (c) => { out += c; });
  proc.stderr.on("data", (c) => { out += c; });
  const ready = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ error: "Worker startup timed out after 90 s" }), 90_000);
    const finish = (result) => { clearTimeout(timer); resolve(result); };
    proc.once("message", finish);
    proc.once("error", (error) => finish({ error: error.message }));
    proc.once("close", (code, signal) => finish({ error: `Worker exited during startup (${signal ?? code})` }));
  });
  const stopped = () => proc.exitCode !== null || proc.signalCode !== null;
  const stop = async () => {
    if (!stopped()) {
      proc.kill("SIGINT");
      if (!await until(stopped, 10_000, 100)) proc.kill("SIGKILL");
    }
    rmSync(stateDir, { recursive: true, force: true });
  };
  if (ready.error) { await stop(); return { error: `${ready.error}: ${out.slice(-600)}` }; }
  return { base: ready.base, stop };
}

/** Extracts suite.mjs scenario names for a `dev:*` check, or null if it isn't a suite scenario. */
function scenariosOf(p) {
  if (!p.check.startsWith("dev:")) return null;
  const suiteMatch = /^node scripts\/two-device\/suite\.mjs\s+(.+)$/.exec(p.cmd);
  if (suiteMatch) return suiteMatch[1].trim().split(/\s+/);
  const singleMatch = /^node scripts\/two-device\/([\w-]+)\.mjs$/.exec(p.cmd);
  if (singleMatch) return [singleMatch[1]];
  return null;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs(process.argv.slice(2), ["files", "only", "include", "skip"]);
  const list = (k) => String(a[k] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  let base = a.base;
  if (!base) {
    const mb = await git(["merge-base", "origin/main", "HEAD"]);
    base = mb.out || "HEAD";
  }
  const files = a.files ? list("files") : await changedFiles(base);
  const diff = a.files ? "" : `${(await git(["diff", "-U0", `${base}...HEAD`])).out}\n${(await git(["diff", "-U0", "HEAD"])).out}`;
  const { selected, optional, skipped, warnings } = select(files, addedByFile(diff), { quick: !a.full, platform: process.platform });
  const only = list("only");
  if (a.test && !(/^[\w/]+$/.test(a.test) && only.length === 1 && RULES.checks[only[0]]?.testTarget)) {
    emit({ ok: false, next: ["--test <Class>, <Class/testName>, or auto goes with --only ios-unit or --only mac-unit"] });
    process.exit(1);
  }
  for (const c of [...list("include"), ...only]) {
    if (!Object.hasOwn(RULES.checks, c) || (RULES.checks[c].mac && process.platform !== "darwin")) {
      emit({ ok: false, next: [`Unknown or unavailable check: ${c}`] });
      process.exit(1);
    }
    if (!selected.has(c)) selected.set(c, new Set([only.includes(c) ? "--only" : "--include"]));
  }
  if (only.length) for (const c of [...selected.keys()]) if (!only.includes(c)) selected.delete(c);
  if ([...selected.keys()].some((c) => RULES.checks[c].worker) && !selected.has("build")) {
    selected.set("build", new Set(["the local Worker serves the last build"]));
  }
  for (const c of list("skip")) if (selected.delete(c)) skipped.push({ check: c, reason: "--skip" });

  // Resolve `--test auto` against Swift declarations in changed files.
  let swiftAutoTests = null;
  if (a.test === "auto") {
    swiftAutoTests = relatedSwiftTests(files, RULES.checks[only[0]].testTarget, REPO);
    if (!swiftAutoTests.length) {
      selected.delete(only[0]);
      skipped.push({ check: only[0], reason: "no matching Swift test classes for changed files" });
    }
  }

  // Related tests for the default unit run (real static runtime import graph).
  let related = [];
  if (selected.has("unit-related")) {
    const testDir = path.join(REPO, "tests");
    const walkTests = (d) => {
      if (!existsSync(d)) return [];
      return readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "fixtures" ? [] : walkTests(path.join(d, e.name))) : e.name.endsWith(".test.ts") ? [path.relative(REPO, path.join(d, e.name))] : []));
    };
    const moduleFiles = [];
    for (const dir of MODULE_SCAN_DIRS) walkModules(path.join(REPO, dir), REPO, moduleFiles);
    const modCache = new Map();
    const readModule = (p) => {
      if (modCache.has(p)) return modCache.get(p);
      const full = path.join(REPO, p);
      const text = existsSync(full) ? readFileSync(full, "utf8") : null;
      modCache.set(p, text);
      return text;
    };
    related = relatedTests(files, walkTests(testDir), (t) => readFileSync(path.join(REPO, t), "utf8"), {
      readModule,
      exists: (p) => existsSync(path.join(REPO, p)),
      moduleFiles,
    });
    if (!related.length) { selected.delete("unit-related"); skipped.push({ check: "unit-related", reason: "no tests import the changed modules" }); }
  }

  // Quick lint runs cached eslint on changed JS/TS files only when config/lockfiles are untouched.
  let lintFiles = null;
  if (
    selected.has("lint") && !a.full && !only.includes("lint")
    && existsSync(path.join(REPO, "node_modules/.bin/eslint"))
    && !files.some((f) => /eslint\.config\.|package(-lock)?\.json/.test(f))
  ) {
    lintFiles = files.filter((f) => /\.(?:[cm]?tsx?|[cm]?jsx?)$/.test(f) && !/^(out|worker\/dist|ios\/build|mac\/build|node_modules)\//.test(f) && existsSync(path.join(REPO, f))).sort();
    if (!lintFiles.length) {
      selected.delete("lint");
      skipped.push({ check: "lint", reason: "no changed JS/TS files to lint" });
    }
  }

  // Fast single-pass subsystem hashing (<25 ms); fall back to git snapshot() lazily only when needed.
  const subsys = await subsystemHashes(REPO);
  let cachedSnap = null;
  let snapLoaded = false;
  const getSnapshot = async () => {
    if (!snapLoaded) { snapLoaded = true; cachedSnap = await snapshot(); }
    return cachedSnap;
  };

  const reused = new Map();
  const named = new Set([...list("include"), ...only]);
  const hasTestRunnerEnv = Object.keys(process.env).some((k) => k.startsWith("TEST_RUNNER_"));
  const subsysPicky = a.fresh || a.headed || process.env.HEADED || process.env.SHOTS || process.env.MAC_APP || hasTestRunnerEnv;
  const picky = subsysPicky || a.files;

  const command = (c) => {
    if (c === "lint" && lintFiles?.length) {
      return `./node_modules/.bin/eslint --cache --cache-location node_modules/.cache/eslint ${lintFiles.map((f) => JSON.stringify(f)).join(" ")}`;
    }
    let cmd = RULES.checks[c].cmd.replace("{relatedTests}", related.join(" "));
    const target = RULES.checks[c].testTarget;
    if (target && a.test) {
      const flags = a.test === "auto"
        ? (swiftAutoTests ?? []).map((cls) => `-only-testing:${target}/${cls}`).join(" ")
        : `-only-testing:${target}/${a.test}`;
      if (cmd.includes(`-only-testing:${target}`)) {
        cmd = cmd.replace(`-only-testing:${target}`, flags);
      } else if (flags) {
        cmd += ` ${flags}`;
      }
    }
    return cmd;
  };

  const serves = [...selected.keys()].some((c) => RULES.checks[c].worker);
  const subsysReusable = (c) => !subsysPicky && !named.has(c) && !(c === "build" && serves);
  const mergeReusable = (c) => !picky && !named.has(c) && !(c === "build" && serves);
  const lintHash = lintFiles?.length ? quickLintHash(lintFiles, REPO) : null;

  const checkSubsysPass = (state, c) => {
    const cmd = command(c);
    if (c === "lint" && lintHash) return subsystemPass(state, c, cmd, { subsysOverride: "lint-files", hashOverride: lintHash });
    if (c === "unit-related") return subsystemPass(state, c, cmd, { subsysOverride: "repo", hashOverride: state?.all });
    if (!CHECK_SUBSYSTEM[c]) return null;
    return subsystemPass(state, c, cmd);
  };
  const recordSubsysFor = (state, c) => {
    const cmd = command(c);
    if (c === "lint" && lintHash) return recordSubsystemPass(state, c, cmd, { subsysOverride: "lint-files", hashOverride: lintHash });
    if (c === "unit-related") return recordSubsystemPass(state, c, cmd, { subsysOverride: "repo", hashOverride: state?.all });
    if (!CHECK_SUBSYSTEM[c]) return;
    recordSubsystemPass(state, c, cmd);
  };

  // Web build artifact hash & fast restore keys (fast vs prod).
  const isRealWebRepo = existsSync(path.join(REPO, "vite.config.ts"));
  const buildMode = process.env.PADSYNC_FAST_BUILD === "0" ? "prod" : "fast";
  const webOutHash = subsys?.hashes?.["web-out"] ?? null;
  const webCacheKeys = webOutHash
    ? (buildMode === "prod" ? [`prod-${webOutHash}`] : [`fast-${webOutHash}`, `prod-${webOutHash}`])
    : [];
  const webPrimaryKey = webCacheKeys[0] ?? null;
  const outDir = path.join(REPO, "out");
  const outHashFile = path.join(outDir, ".build-hash");
  const iosAppPath = path.join(REPO, "ios/build/Build/Products/Debug-iphonesimulator/padSync.app");
  const macAppPath = path.join(REPO, "mac/build/Build/Products/Debug/padSync.app");
  const iosSimHash = subsys?.hashes?.["ios-sim"] ?? null;
  const macAppHash = subsys?.hashes?.["mac-app"] ?? null;
  const isRealIosRepo = existsSync(path.join(REPO, "ios/project.yml"));
  const isRealMacRepo = existsSync(path.join(REPO, "mac/project.yml"));

  let buildRestoredReason = null;
  if (selected.has("build") && isRealWebRepo && !subsysPicky && !named.has("build") && webOutHash) {
    const currentHash = existsSync(outHashFile) ? readFileSync(outHashFile, "utf8").trim() : "";
    if (existsSync(path.join(outDir, "index.html")) && webCacheKeys.includes(currentHash)) {
      buildRestoredReason = "out/ already up to date";
      reused.set("build", buildRestoredReason);
    } else {
      const hitKey = webCacheKeys.find((k) => hasArtifact("web-out", k));
      if (hitKey) {
        if (a.run) {
          if (await restoreArtifact("web-out", hitKey, outDir)) {
            buildRestoredReason = "restored out/ from cache";
            reused.set("build", buildRestoredReason);
          }
        } else {
          buildRestoredReason = "will restore out/ from cache";
          reused.set("build", buildRestoredReason);
        }
      }
    }
  }

  const selection = [...selected.keys()];
  for (const c of selection) {
    if (reused.has(c)) continue;
    if (subsysReusable(c)) {
      const fastHit = checkSubsysPass(subsys, c);
      if (fastHit) {
        reused.set(c, fastHit.why);
        continue;
      }
    }
    if (mergeReusable(c)) {
      const snap = await getSnapshot();
      const past = await earlierPass(snap, c, command(c), { recheck: RULES.checks[c].recheck, rerunAll: RULES.rerunAll });
      if (!past) continue;
      reused.set(c, past.why);
      // Two sides can merge cleanly and still not compile together. Only the simulator check would say so.
      const compile = RULES.checks[c].compile;
      if (compile && past.moved.some((f) => f.startsWith("ios/")) && !selected.has(compile)) {
        selected.set(compile, new Set([`main changed iOS files since ${c} passed`]));
      }
    }
  }

  const order = [...selected.keys()].sort((x, y) =>
    (RULES.checks[x].worker ? 1 : 0) - (RULES.checks[y].worker ? 1 : 0)
    || (x === "build" ? -1 : y === "build" ? 1 : 0)
    || RULES.checks[x].cost - RULES.checks[y].cost
    || x.localeCompare(y),
  );
  // build before every Worker check.
  if (order.includes("build")) { order.splice(order.indexOf("build"), 1); const i = order.findIndex((c) => RULES.checks[c].worker); order.splice(i < 0 ? order.length : i, 0, "build"); }
  const plan = order.map((c) => ({ check: c, cmd: command(c), why: [...selected.get(c)], minutes: reused.has(c) ? 0 : RULES.checks[c].cost, ...(reused.has(c) ? { reused: reused.get(c) } : {}), ...(RULES.checks[c].visible ? { visible: RULES.checks[c].visible } : {}), ...(RULES.checks[c].flaky ? { flaky: RULES.checks[c].flaky } : {}) }));

  // Naming a check was the choice; otherwise say what was left out, and that it's one of them at most.
  const choices = only.length ? [] : optional.filter((o) => !selected.has(o.check) && !list("skip").includes(o.check));
  const choose = choices.length ? [`Not run: ${choices.map((o) => o.check).join(", ")}. If this change alters behaviour that one of them tests, run that one (--run --only <check>). Otherwise leave them.`] : [];

  if (!a.run) {
    emit({ ok: true, base: base.slice(0, 12), files: files.length, plan, optional: choices, skipped, warnings, minutes: Number(plan.reduce((n, p) => n + p.minutes, 0).toFixed(2)), next: [plan.length ? "Run them: add --run" : "Nothing to check for these files.", ...choose] });
    process.exit(0);
  }

  // Stopped by a newer run, or by whoever started this one: leave the queue, stop the checks, clean up.
  const stopping = new AbortController();
  const stopped = () => stopping.signal.aborted;
  const active = new Set();
  let failed = false;
  const stop = (signal) => {
    if (stopped()) process.exit(1);
    console.error(`Stopped (${signal})`);
    failed = true;
    stopping.abort();
    for (const child of active) void stopTree(child.pid);
    setTimeout(() => process.exit(1), 30_000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  const runSnap = subsys ? { tree: subsys.all } : await getSnapshot();
  const registered = await startRun(runSnap, selection);
  process.on("exit", registered.done);
  if (registered.replaced.length) console.error(`Replaced this worktree's older run (pid ${registered.replaced.join(", ")})`);

  const results = new Array(plan.length);
  const indexByCheck = new Map(plan.map((p, i) => [p.check, i]));
  const keepGoing = !!a["keep-going"];
  const canRun = () => !stopped() && (!failed || keepGoing);
  let iosAppReady = false;
  let macAppReady = false;

  const settle = (p, result) => { results[indexByCheck.get(p.check)] = { check: p.check, ...result }; };
  const notRun = () => ({ ok: "skipped", detail: stopped() ? "this run was stopped" : "an earlier check failed" });

  const stripBuildForTestingPrefix = (cmd) => {
    const marker = " && scripts/apple-build.sh test-without-building ";
    const idx = cmd.indexOf(marker);
    return idx >= 0 ? cmd.slice(idx + 4) : cmd;
  };

  const runCheck = async (p, extraEnv = {}) => {
    if (!canRun()) return settle(p, notRun());
    const vitest = VITEST_CHECKS.has(p.check);
    const { worker, simulator, window, cmd } = RULES.checks[p.check];
    // Device checks have their batch's slot already, and Apple builds take one themselves.
    const lane = vitest ? "vitest" : worker || simulator || cmd.includes("apple-build.sh") ? null : "quick";
    let unlock;
    let child;
    try {
      if (process.platform === "darwin") {
        // Two Mac apps would cover each other's window, so a check that shows one has the screen to itself.
        if (window) unlock = await hostLock("mac-window", { signal: stopping.signal });
        else if (lane) unlock = await hostSlot(lane, { signal: stopping.signal });
      }
      // Look again now: another run may have passed it on this code while this one queued.
      const beforeSubsys = await subsystemHashes(REPO);
      if (subsysReusable(p.check)) {
        const fastHit = checkSubsysPass(beforeSubsys, p.check);
        if (fastHit) return settle(p, { ok: true, reused: true, ms: 0, detail: fastHit.why });
      }
      const beforeSnap = mergeReusable(p.check) ? await snapshot() : null;
      if (beforeSnap) {
        const past = await earlierPass(beforeSnap, p.check, p.cmd, { recheck: RULES.checks[p.check].recheck, rerunAll: RULES.rerunAll });
        if (past) return settle(p, { ok: true, reused: true, ms: 0, detail: past.why });
      }
      if (!a["json-only"]) console.error(`→ ${p.check}`);
      const env = { ...(a.headed ? { HEADED: "1" } : {}), ...extraEnv };
      if (p.check === "build" && isRealWebRepo && !env.PADSYNC_FAST_BUILD) {
        env.PADSYNC_FAST_BUILD = process.env.PADSYNC_FAST_BUILD ?? "1";
      }
      if (p.check === "mac-app" && !process.env.MAC_APP && macAppReady && existsSync(path.join(macAppPath, "Contents/Info.plist"))) {
        env.MAC_APP = macAppPath;
      }
      let cmdToRun = p.cmd;
      if (p.check === "ios-unit" && results.some((r) => r?.check === "ios-build" && r.ok === true && !r.reused)) {
        cmdToRun = stripBuildForTestingPrefix(cmdToRun);
      } else if (p.check === "mac-unit" && results.some((r) => r?.check === "mac-build" && r.ok === true && !r.reused)) {
        cmdToRun = stripBuildForTestingPrefix(cmdToRun);
      }
      const r = await run("sh", ["-c", cmdToRun], { env, timeout: 45 * 60_000, onSpawn: (c) => { child = c; active.add(c); } });
      if (stopped()) return settle(p, notRun());
      const tail = `${r.stdout}\n${r.stderr}`.trim().split("\n");
      const fails = tail.filter((l) => /^\s*(✗|FAIL|×)|\berror\b|failed|Error:/i.test(l)).slice(0, 8);
      const ok = r.code === 0;
      settle(p, { ok: ok || (p.flaky ? "skipped" : false), ms: r.ms, detail: ok ? tail.filter((l) => /passed|✓|Tests|checks?/i.test(l)).slice(-1)[0]?.slice(0, 200) ?? "passed" : (fails.join(" | ") || tail.slice(-6).join(" | ")).slice(0, 1200) });
      if (!ok && !p.flaky) failed = true;
      // Files edited while it ran could be on either side of the result: only a still tree counts.
      const afterSubsys = ok && !process.env.MAC_APP ? await subsystemHashes(REPO) : null;
      const stillTree = ok && !process.env.MAC_APP && (beforeSubsys && afterSubsys ? afterSubsys.all === beforeSubsys.all : false);
      if (stillTree) {
        recordSubsysFor(beforeSubsys, p.check);
        const snapForRecord = beforeSnap ?? await snapshot();
        if (snapForRecord) recordPass(snapForRecord, p.check, p.cmd);
        if (p.check === "build" && isRealWebRepo && existsSync(path.join(outDir, "index.html")) && webPrimaryKey) {
          try { writeFileSync(outHashFile, `${webPrimaryKey}\n`); } catch { /* best effort */ }
          await cacheArtifact("web-out", webPrimaryKey, outDir);
        } else if (p.check === "ios-build" && isRealIosRepo && existsSync(path.join(iosAppPath, "Info.plist"))) {
          iosAppReady = true;
          if (iosSimHash) await cacheArtifact("ios-sim", iosSimHash, iosAppPath);
        } else if ((p.check === "mac-build" || p.check === "mac-unit") && isRealMacRepo && existsSync(path.join(macAppPath, "Contents/Info.plist"))) {
          macAppReady = true;
          if (macAppHash) await cacheArtifact("mac-app", macAppHash, macAppPath);
        }
      }
    } catch (error) {
      if (!stopped()) throw error;
      settle(p, notRun());
    } finally {
      active.delete(child);
      unlock?.();
    }
  };

  const runPool = async (items, concurrency, fn) => {
    let next = 0;
    const tasks = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next++];
        await fn(item);
      }
    });
    await Promise.all(tasks);
  };

  const serial = process.env.PADSYNC_VERIFY_SERIAL === "1";
  const nodeLimit = serial ? 1 : 4;
  // What already passed is settled here, so a run with nothing left for a lane never queues for it.
  for (const p of plan) if (p.reused) settle(p, { ok: true, reused: true, ms: 0, detail: p.reused });
  const todo = plan.filter((p) => !p.reused);
  const local = todo.filter((p) => !RULES.checks[p.check].worker && !RULES.checks[p.check].simulator);
  const localNode = local.filter((p) => !APPLE_LOCAL_CHECKS.has(p.check));
  const localApple = local.filter((p) => APPLE_LOCAL_CHECKS.has(p.check));
  const native = todo.filter((p) => RULES.checks[p.check].simulator);
  const web = todo.filter((p) => RULES.checks[p.check].worker && !RULES.checks[p.check].simulator);
  const fail = (p, error) => {
    if (stopped()) return;
    settle(p, { ok: false, detail: String(error) });
    failed = true;
  };

  // Run fast Node checks and Apple builds in separate pools so Apple build slots never stall Node checks.
  if (serial) {
    await runPool(localNode, 1, (p) => runCheck(p));
    await runPool(localApple, 1, (p) => runCheck(p));
  } else {
    await Promise.all([
      runPool(localNode, nodeLimit, (p) => runCheck(p)),
      runPool(localApple, 1, (p) => runCheck(p)),
    ]);
  }
  const built = !indexByCheck.has("build") || results[indexByCheck.get("build")]?.ok === true;

  // If ios-build/mac-build were reused and native/mac-app checks need the .app, restore from APFS cache.
  if (native.length && !iosAppReady && isRealIosRepo && iosSimHash && !process.env.APP && reused.has("ios-build")) {
    if (await restoreArtifact("ios-sim", iosSimHash, iosAppPath)) iosAppReady = true;
  }
  if (web.some((p) => p.check === "mac-app") && !macAppReady && isRealMacRepo && macAppHash && !process.env.MAC_APP && reused.has("mac-build")) {
    if (await restoreArtifact("mac-app", macAppHash, macAppPath)) macAppReady = true;
  }

  // Keep the simulator lane if the run has it: giving it up here meant queueing a second time.
  async function browserBatch() {
    if (!web.length || !built || !canRun()) return;
    sim?.stopDevice();
    let unlock;
    let browser;
    const rooms = [];
    const openRoom = async () => {
      const room = await startWorker({ PADSYNC_WORKER_BUILT: "1" });
      if (room.error) throw new Error(room.error);
      rooms.push(room);
      return room;
    };
    try {
      unlock = sim ? null : await browserLane({ signal: stopping.signal, base: null });
      const first = await openRoom();
      const hasSuite = existsSync(path.join(REPO, "scripts/two-device/suite.mjs"));
      const mac = web.find((p) => p.check === "mac-app");
      const dev = web.filter((p) => p.check !== "mac-app");
      const suiteDev = hasSuite ? dev.filter((p) => scenariosOf(p) !== null) : [];
      const standaloneDev = hasSuite ? dev.filter((p) => scenariosOf(p) === null) : dev;

      // Batch 2+ dev:* checks in one parallel in-process suite.mjs invocation.
      if (suiteDev.length >= 2 && canRun()) {
        const scenarioMap = new Map(suiteDev.map((p) => [p.check, scenariosOf(p)]));
        const allScenarios = [...new Set(suiteDev.flatMap((p) => scenarioMap.get(p.check)))];
        if (!a["json-only"]) console.error(`→ suite (${suiteDev.map((p) => p.check).join(", ")})`);
        const suiteCmd = `node scripts/two-device/suite.mjs ${allScenarios.join(" ")}`;
        const beforeSuiteSubsys = await subsystemHashes(REPO);
        let child;
        const r = await run("sh", ["-c", suiteCmd], {
          env: {
            ...(a.headed ? { HEADED: "1" } : {}),
            BASE: first.base,
            PADSYNC_IN_BROWSER_LANE: "1",
            ...(serial ? { PADSYNC_E2E_CONCURRENCY: "1" } : {}),
          },
          timeout: 45 * 60_000,
          onSpawn: (c) => { child = c; active.add(c); },
        });
        active.delete(child);
        if (stopped()) {
          for (const p of suiteDev) settle(p, notRun());
        } else {
          const parsed = new Map();
          const summaryIdx = r.stdout.indexOf("\nSummary (");
          const summaryText = summaryIdx >= 0 ? r.stdout.slice(summaryIdx) : r.stdout;
          for (const m of summaryText.matchAll(/^\s*(✓|✗)\s+([\w-]+)\s+(\d+)\s*ms/gm)) {
            parsed.set(m[2], { ok: m[1] === "✓", ms: Number(m[3]) });
          }
          const afterSubsys = await subsystemHashes(REPO);
          const stillTree = !process.env.MAC_APP && beforeSuiteSubsys && afterSubsys && afterSubsys.all === beforeSuiteSubsys.all;
          const snapForRecord = stillTree ? await getSnapshot() : null;
          for (const p of suiteDev) {
            const names = scenarioMap.get(p.check);
            const outcomes = names.map((n) => parsed.get(n));
            const allOk = outcomes.every((o) => o?.ok === true) && (r.code === 0 || parsed.size > 0);
            const totalMs = outcomes.reduce((acc, o) => acc + (o?.ms ?? 0), 0) || r.ms;
            if (allOk) {
              settle(p, { ok: true, ms: totalMs, detail: `${names.length} scenario(s) passed in parallel suite` });
              if (snapForRecord) recordPass(snapForRecord, p.check, p.cmd);
            } else {
              const bad = names.filter((_, i) => !outcomes[i]?.ok);
              settle(p, { ok: p.flaky ? "skipped" : false, ms: totalMs, detail: `failed: ${bad.join(", ") || `exit ${r.code}`}` });
              if (!p.flaky) failed = true;
            }
          }
        }
      } else {
        standaloneDev.unshift(...suiteDev);
      }

      const needsSharedBrowser = standaloneDev.some((p) => p.check !== "nearby" && !/^node scripts\/two-device\/suite\.mjs\b/.test(p.cmd));
      if (needsSharedBrowser && canRun()) {
        const { browserServer } = await import("../../../../scripts/two-device/devices.mjs");
        browser = await browserServer({ headed: !!a.headed || !!process.env.HEADED });
      }
      for (const p of standaloneDev) {
        if (!canRun()) { settle(p, notRun()); continue; }
        const env = {
          BASE: first.base,
          PADSYNC_IN_BROWSER_LANE: "1",
          ...(p.check.startsWith("dev:") && !/^node scripts\/two-device\/suite\.mjs\b/.test(p.cmd) ? { PADSYNC_TEST_ROOM: makeRoomName(p.check) } : {}),
          ...(browser && p.check !== "nearby" && !/^node scripts\/two-device\/suite\.mjs\b/.test(p.cmd) ? { PADSYNC_BROWSER_WS: browser.wsEndpoint() } : {}),
        };
        await runCheck(p, env);
      }

      if (mac && canRun()) {
        // dev:* scenarios run in isolated test-* rooms, so the default "pclk" room stays clean for mac-app.
        // Only restart the Worker if nearby ran (since it uses the default room without PADSYNC_TEST_ROOM).
        const macRoom = standaloneDev.some((p) => p.check === "nearby")
          ? (await Promise.all(rooms.splice(0).map((r) => r.stop())), await openRoom())
          : first;
        await runCheck(mac, { BASE: macRoom.base, PADSYNC_IN_BROWSER_LANE: "1" });
      }
    } catch (error) {
      for (const p of web) if (!results[indexByCheck.get(p.check)]) fail(p, error);
    } finally {
      try {
        await Promise.all([browser?.close(), ...rooms.map((r) => r.stop())]);
      } finally {
        unlock?.();
      }
    }
  }

  // Wait before allocating a Worker, browser or Xcode process. All native checks,
  // including native-web and the upgrade pair, run serially on this one iPad.
  let sim;
  try {
    for (const p of native) {
      if (!canRun() || (RULES.checks[p.check].worker && !built)) continue;
      let room;
      try {
        sim ??= await acquireSimulator(undefined, { signal: stopping.signal });
        if (RULES.checks[p.check].worker) {
          room = await startWorker({ PADSYNC_WORKER_BUILT: "1" });
          if (room.error) throw new Error(room.error);
        }
        const prebuiltApp = !process.env.APP && iosAppReady && existsSync(path.join(iosAppPath, "Info.plist")) ? { APP: iosAppPath } : {};
        await runCheck(p, { ...simulatorEnv(sim), PADSYNC_WORKER_BUILT: "1", ...prebuiltApp, ...(room ? { BASE: room.base } : {}) });
      } catch (error) {
        fail(p, error);
      } finally {
        await room?.stop?.();
      }
    }
    await browserBatch();
  } finally {
    sim?.release();
  }
  for (const [idx, p] of plan.entries()) {
    if (!results[idx]) settle(p, notRun());
  }
  const finalResults = results.filter(Boolean);
  emit({
    ok: !failed,
    base: base.slice(0, 12),
    files: files.length,
    results: finalResults,
    optional: choices,
    skipped,
    warnings,
    steps: finalResults.map((r) => ({ name: r.check, ok: r.ok, detail: r.detail })),
    next: stopped() ? ["Stopped before it finished. If a newer verification of this worktree replaced it, use that one's result."] : failed ? [`Inspect the log, fix the cause, then rerun with --only ${finalResults.find((r) => r.ok === false)?.check}. Avoid unchanged retries.`] : [...choose, ...(warnings.length ? ["Address the warnings in your summary to the user"] : [])],
  });
}
