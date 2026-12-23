#!/usr/bin/env node
// Picks the checks a change needs (verify-rules.json) and runs them, cheapest first.
//
//   node .claude/skills/verify/scripts/verify.mjs                 # plan only: which checks and why
//   node .claude/skills/verify/scripts/verify.mjs --run           # the change's own quick checks (stops at the first failure)
//   node .claude/skills/verify/scripts/verify.mjs --run --only dev:ink                       # one device check, by name
//   node .claude/skills/verify/scripts/verify.mjs --run --only ios-unit --test InkTilesTests # one Swift test class
//   node .claude/skills/verify/scripts/verify.mjs --run --full    # everything the files map to: only when the owner asks
//   options: --base <ref> (default: merge-base with origin/main)   --files a,b (instead of git)
//            --only id,id   --skip id,id   --include id,id (force-add)   --keep-going   --headed
//            --fresh (run checks again even if they passed)
//
// Plain --run never uses a simulator, a second device or a Mac window: it lists those checks as optional.
//
// A check that passed on identical code in the last day isn't run again, in any worktree. When main moves
// under files the change doesn't touch, passes still count, except where main changed what the check reads
// (`recheck` in the rules). A new run stops an older one of the same worktree that it makes pointless.
//
// Two-device checks get their own local Worker (a fresh room on a free port, so they never touch a
// `serve:devices` another session is running), after a fresh `npm run build`.

import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { browserLane, hostLock, hostSlot } from "../../../../scripts/host-lock.mjs";
import { acquireSimulator, simulatorEnv } from "../../../../scripts/two-device/sim-pool.mjs";
import { emit, git, parseArgs, REPO, run, until } from "../../_lib/padsync.mjs";
import { earlierPass, recordPass, snapshot, startRun, stopTree } from "./history.mjs";

export const RULES = JSON.parse(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../verify-rules.json"), "utf8"));

// ---------------------------------------------------------------------------------------------
// Selection (pure, tested).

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

/** Test files related to changed files: changed tests, plus tests whose text names a changed module. */
export function relatedTests(files, testFiles, readTest) {
  const out = new Set(files.filter((f) => /^tests\/.*\.test\.ts$/.test(f)));
  const stems = files.filter((f) => /\.(ts|tsx|mjs)$/.test(f) && !f.startsWith("tests/")).map((f) => f.replace(/\.(ts|tsx|mjs)$/, "").replace(/^src\//, "@/"));
  if (!stems.length) return [...out];
  for (const t of testFiles) {
    const text = readTest(t);
    if (stems.some((s) => text.includes(`"${s}"`) || text.includes(`'${s}'`) || text.includes(`/${path.basename(s)}"`) || text.includes(`/${path.basename(s)}.ts"`) || text.includes(`/${path.basename(s)}.mjs"`))) out.add(t);
  }
  return [...out];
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
    emit({ ok: false, next: ["--test <Class> or <Class/testName> goes with --only ios-unit or --only mac-unit"] });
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

  // Related tests for the default unit run.
  let related = [];
  if (selected.has("unit-related")) {
    const testDir = path.join(REPO, "tests");
    const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "fixtures" ? [] : walk(path.join(d, e.name))) : e.name.endsWith(".test.ts") ? [path.relative(REPO, path.join(d, e.name))] : []));
    related = relatedTests(files, walk(testDir), (t) => readFileSync(path.join(REPO, t), "utf8"));
    if (!related.length) { selected.delete("unit-related"); skipped.push({ check: "unit-related", reason: "no tests import the changed modules" }); }
  }

  // Passes that still count. A check asked for by name runs, and so does everything when the run is for
  // pictures or windows. The build runs before a Worker check, because the Worker serves this checkout's own.
  const reused = new Map();
  const picky = a.fresh || a.headed || a.files || process.env.HEADED || process.env.SHOTS || process.env.MAC_APP || Object.keys(process.env).some((k) => k.startsWith("TEST_RUNNER_"));
  const named = new Set([...list("include"), ...only]);
  const command = (c) => RULES.checks[c].cmd.replace("{relatedTests}", related.join(" ")) + (a.test ? ` -only-testing:${RULES.checks[c].testTarget}/${a.test}` : "");
  const serves = [...selected.keys()].some((c) => RULES.checks[c].worker);
  const reusable = (c) => !picky && !named.has(c) && !(c === "build" && serves);
  const pastPass = (snap, c) => earlierPass(snap, c, command(c), { recheck: RULES.checks[c].recheck, rerunAll: RULES.rerunAll });
  const selection = [...selected.keys()];
  const start = await snapshot();
  for (const c of selection.filter(reusable)) {
    const past = await pastPass(start, c);
    if (!past) continue;
    reused.set(c, past.why);
    // Two sides can merge cleanly and still not compile together. Only the simulator check would say so.
    const compile = RULES.checks[c].compile;
    if (compile && past.moved.some((f) => f.startsWith("ios/")) && !selected.has(compile)) selected.set(compile, new Set([`main changed iOS files since ${c} passed`]));
  }

  const order = [...selected.keys()].sort((x, y) => (RULES.checks[x].worker ? 1 : 0) - (RULES.checks[y].worker ? 1 : 0) || RULES.checks[x].cost - RULES.checks[y].cost || (x === "build" ? -1 : 0));
  // build before every Worker check.
  if (order.includes("build")) { order.splice(order.indexOf("build"), 1); const i = order.findIndex((c) => RULES.checks[c].worker); order.splice(i < 0 ? order.length : i, 0, "build"); }
  const plan = order.map((c) => ({ check: c, cmd: command(c), why: [...selected.get(c)], minutes: reused.has(c) ? 0 : RULES.checks[c].cost, ...(reused.has(c) ? { reused: reused.get(c) } : {}), ...(RULES.checks[c].visible ? { visible: RULES.checks[c].visible } : {}), ...(RULES.checks[c].flaky ? { flaky: RULES.checks[c].flaky } : {}) }));

  // Naming a check was the choice; otherwise say what was left out, and that it's one of them at most.
  const choices = only.length ? [] : optional.filter((o) => !selected.has(o.check) && !list("skip").includes(o.check));
  const choose = choices.length ? [`Not run: ${choices.map((o) => o.check).join(", ")}. If this change alters behaviour that one of them tests, run that one (--run --only <check>). Otherwise leave them.`] : [];

  if (!a.run) {
    emit({ ok: true, base: base.slice(0, 12), files: files.length, plan, optional: choices, skipped, warnings, minutes: plan.reduce((n, p) => n + p.minutes, 0), next: [plan.length ? "Run them: add --run" : "Nothing to check for these files.", ...choose] });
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
  const registered = await startRun(start, selection);
  process.on("exit", registered.done);
  if (registered.replaced.length) console.error(`Replaced this worktree's older run (pid ${registered.replaced.join(", ")})`);

  const results = new Array(plan.length);
  const indexByCheck = new Map(plan.map((p, i) => [p.check, i]));
  const keepGoing = !!a["keep-going"];
  const canRun = () => !stopped() && (!failed || keepGoing);

  const settle = (p, result) => { results[indexByCheck.get(p.check)] = { check: p.check, ...result }; };
  const notRun = () => ({ ok: "skipped", detail: stopped() ? "this run was stopped" : "an earlier check failed" });

  const runCheck = async (p, extraEnv = {}) => {
    if (!canRun()) return settle(p, notRun());
    const vitest = ["unit", "unit-related", "pencil", "golden"].includes(p.check);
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
      const before = await snapshot();
      const past = reusable(p.check) ? await pastPass(before, p.check) : null;
      if (past) return settle(p, { ok: true, reused: true, ms: 0, detail: past.why });
      if (!a["json-only"]) console.error(`→ ${p.check}`);
      const env = { ...(a.headed ? { HEADED: "1" } : {}), ...extraEnv };
      if (p.check === "mac-app" && !process.env.MAC_APP && results.some((r) => r?.check === "mac-unit" && r.ok === true && !r.reused)) {
        env.MAC_APP = path.join(REPO, "mac/build/Build/Products/Debug/padSync.app");
      }
      const r = await run("sh", ["-c", p.cmd], { env, timeout: 45 * 60_000, onSpawn: (c) => { child = c; active.add(c); } });
      if (stopped()) return settle(p, notRun());
      const tail = `${r.stdout}\n${r.stderr}`.trim().split("\n");
      const fails = tail.filter((l) => /^\s*(✗|FAIL|×)|\berror\b|failed|Error:/i.test(l)).slice(0, 8);
      const ok = r.code === 0;
      settle(p, { ok: ok || (p.flaky ? "skipped" : false), ms: r.ms, detail: ok ? tail.filter((l) => /passed|✓|Tests|checks?/i.test(l)).slice(-1)[0]?.slice(0, 200) ?? "passed" : (fails.join(" | ") || tail.slice(-6).join(" | ")).slice(0, 1200) });
      if (!ok && !p.flaky) failed = true;
      // Files edited while it ran could be on either side of the result: only a still tree counts.
      if (ok && before && !process.env.MAC_APP && (await snapshot())?.tree === before.tree) recordPass(before, p.check, p.cmd);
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
  // What already passed is settled here, so a run with nothing left for a lane never queues for it.
  for (const p of plan) if (p.reused) settle(p, { ok: true, reused: true, ms: 0, detail: p.reused });
  const todo = plan.filter((p) => !p.reused);
  const local = todo.filter((p) => !RULES.checks[p.check].worker && !RULES.checks[p.check].simulator);
  const native = todo.filter((p) => RULES.checks[p.check].simulator);
  const web = todo.filter((p) => RULES.checks[p.check].worker && !RULES.checks[p.check].simulator);
  const fail = (p, error) => {
    if (stopped()) return;
    settle(p, { ok: false, detail: String(error) });
    failed = true;
  };

  // Finish the local pool (including the web build) before starting more processes.
  await runPool(local, serial ? 1 : 4, (p) => runCheck(p));
  const built = !indexByCheck.has("build") || results[indexByCheck.get("build")]?.ok === true;

  // Keep the simulator lane if the run has it: giving it up here meant queueing a second time.
  async function browserBatch() {
    if (!web.length || !built || !canRun()) return;
    sim?.stopDevice();
    let unlock;
    let browser;
    const rooms = [];
    let bundleBuilt = false;
    const openRoom = async () => {
      const room = await startWorker(bundleBuilt ? { PADSYNC_WORKER_BUILT: "1" } : {});
      if (room.error) throw new Error(room.error);
      rooms.push(room);
      bundleBuilt = true;
      return room;
    };
    try {
      unlock = sim ? null : await browserLane({ signal: stopping.signal, base: null });
      const first = await openRoom();
      const { browserServer } = await import("../../../../scripts/two-device/devices.mjs");
      browser = await browserServer({ headed: !!a.headed || !!process.env.HEADED });
      const checkIn = (p, room) => runCheck(p, { BASE: room.base, PADSYNC_BROWSER_WS: browser.wsEndpoint() });
      const dev = web.filter((p) => p.check !== "mac-app");
      const mac = web.find((p) => p.check === "mac-app");
      if (dev.length > 1 && !serial) {
        // If the extra room fails, continue with the healthy first room.
        await openRoom().catch((error) => console.error(error.message));
      }
      let next = 0;
      await Promise.all(rooms.map(async (room) => {
        while (next < dev.length) await checkIn(dev[next++], room);
      }));
      if (mac && canRun()) {
        // The Mac startup benchmark needs a fresh room with no course fixtures.
        if (dev.length) await Promise.all(rooms.splice(0).map((r) => r.stop()));
        await checkIn(mac, dev.length ? await openRoom() : first);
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
          room = await startWorker();
          if (room.error) throw new Error(room.error);
        }
        await runCheck(p, { ...simulatorEnv(sim), ...(room ? { BASE: room.base } : {}) });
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
