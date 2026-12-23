#!/usr/bin/env node
// Ships padSync: the Worker (push to main → deploy.yml), the Mac bridge (restart), the native app on
// the iPad / iPhone (build + install), and the Mac app (Release build into /Applications).
//
//   node .claude/skills/ship/scripts/ship.mjs --targets worker,bridge,ipad,iphone,mac
//   node .claude/skills/ship/scripts/ship.mjs --targets auto          # what changed since each was last shipped
//   options: --commit "<message>"  commit tracked changes first (else they stop a worker ship); --add a,b also stages those paths
//            --no-wait             push and report the deploy run without waiting for it
//            --force-bridge        restart the bridge even if an agent job is running
//            --config Release      native build configuration (default Debug)
//            --since <commit>      these commits are already on origin/main, which was at <commit> before them (land.mjs)
//            --dry-run             print the plan (targets, reasons, deploy expected) and stop
//
// Last line is JSON: { ok, targets: {name: {ok, ms, detail}}, steps, needsUser, next }.

import { readFileSync } from "node:fs";
import path from "node:path";
import { cap, config, emit, git, gitState, parseArgs, readState, REPO, run, until, writeState } from "../../_lib/padsync.mjs";
import { copyLocalFiles, mainCheckout } from "../../_lib/worktree.mjs";
import { installTo } from "./install.mjs";
import { deployWillRun, remindersFor, targetsFor } from "./ship-lib.mjs";

// ---------------------------------------------------------------------------------------------
// Pure decisions (tested in tests/agent-skills.test.ts).

// ---------------------------------------------------------------------------------------------

const cfg = config();
const a = parseArgs();
const steps = [];
const needsUser = [];
const next = [];
const targets = {};
const shipped = readState("ship.json", {});

const st = await gitState();
const since = typeof a.since === "string" ? a.since : null;
/** What this ship starts from: everything after it is new to production. */
const shipBase = since ?? "origin/main";
let wanted = String(a.targets ?? "").split(",").map((s) => s.trim()).filter(Boolean);
if (!wanted.length) {
  console.error("usage: ship.mjs --targets worker,bridge,ipad,iphone,mac|auto [--commit msg] [--no-wait] [--force-bridge] [--config Release] [--dry-run]");
  process.exit(2);
}

// auto: each target's files since it was last shipped (or since origin/main for the worker).
const changedSince = async (base) => {
  if (!base) return [];
  const r = await git(["diff", "--name-only", `${base}...HEAD`]);
  return r.code === 0 ? r.out.split("\n").filter(Boolean) : [];
};
if (wanted.includes("auto")) {
  const reasons = {};
  const auto = new Set();
  const worker = await changedSince(shipBase);
  if (deployWillRun(worker) && (since || st.aheadOfMain > 0)) { auto.add("worker"); reasons.worker = `${st.aheadOfMain} commits ahead of origin/main`; }
  for (const t of ["bridge", "ipad", "iphone", "mac"]) {
    const lastInstall = Object.values(readState("installs.json", {})).filter((i) => i.kind === t).sort((x, y) => y.at.localeCompare(x.at))[0];
    const base = shipped[t]?.sha ?? lastInstall?.sha?.replace(/\+dirty$/, "");
    const files = base ? await changedSince(base) : null;
    if (files === null) { reasons[t] = "never shipped through this script; not included (name it to ship it)"; continue; }
    if (targetsFor(files).includes(t)) { auto.add(t); reasons[t] = `${files.filter((f) => targetsFor([f]).includes(t)).length} files changed since ${base.slice(0, 8)}`; }
  }
  wanted = [...auto];
  steps.push({ name: "auto targets", ok: true, detail: wanted.join(", ") || "nothing to ship", reasons });
}

const allChanged = await changedSince(shipBase);
const diffText = allChanged.length ? (await git(["diff", `${shipBase}...HEAD`, "--", ...allChanged.filter((f) => /sync-policy|auth|bridge\//.test(f))])).out : "";
needsUser.push(...remindersFor(allChanged, diffText));

if (a["dry-run"]) {
  emit({ ok: true, dryRun: true, git: st, targets: wanted, deployExpected: wanted.includes("worker") ? deployWillRun(allChanged) : false, steps, needsUser });
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------
// Preflight: the tree.

// Untracked files don't change what is pushed; only tracked changes make the tree "dirty" here.
// Other sessions may share this checkout, so --commit stages tracked changes (and --add paths) only.
const untracked = st.dirty.filter((l) => l.startsWith("??"));
const tracked = st.dirty.filter((l) => !l.startsWith("??"));
if (untracked.length) steps.push({ name: "untracked files", ok: "skipped", detail: `not shipped or committed: ${untracked.map((l) => l.slice(3)).slice(0, 10).join(", ")}` });
if (tracked.length || a.add) {
  if (a.commit) {
    await git(["add", "-u"]);
    if (a.add) await git(["add", "--", ...String(a.add).split(",")]);
    const c = await git(["commit", "-m", String(a.commit)]);
    steps.push({ name: "commit", ok: c.code === 0, detail: c.code === 0 ? (await git(["log", "-1", "--format=%h %s"])).out : cap(c.stderr, 300) });
    if (c.code !== 0) { emit({ ok: false, steps, needsUser, targets }); process.exit(1); }
  } else if (wanted.includes("worker")) {
    emit({ ok: false, steps: [...steps, { name: "clean tree", ok: false, detail: `${tracked.length} uncommitted: ${tracked.slice(0, 12).join(", ")}` }], needsUser: ["Commit first (or pass --commit \"message\"): the Worker deploys what is pushed, not the working tree."], targets });
    process.exit(1);
  } else {
    steps.push({ name: "clean tree", ok: "skipped", detail: `${tracked.length} uncommitted files will be in the local builds` });
  }
}
const sha = (await git(["rev-parse", "HEAD"])).out;
const record = (t, ok, ms, detail) => {
  targets[t] = { ok, ms, detail };
  if (ok === true) { shipped[t] = { sha, at: new Date().toISOString() }; writeState("ship.json", shipped); }
};

// ---------------------------------------------------------------------------------------------
// Worker: push main, follow deploy.yml, confirm the site serves this commit.

async function shipWorker() {
  const t0 = Date.now();
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).out;
  await git(["fetch", "--quiet", "origin", "main"], { timeout: 60_000 });
  const landed = (await git(["merge-base", "--is-ancestor", sha, "origin/main"])).code === 0;
  if (!landed && branch !== "main") {
    record("worker", false, 0, `on ${branch}: deploy runs from pushes to main`);
    next.push("Land this branch and ship it in one step: node .claude/skills/land/scripts/land.mjs");
    return;
  }
  const files = await changedSince(shipBase);
  const push = landed ? { code: 0 } : await git(["push", "origin", "main"], { timeout: 120_000 });
  if (push.code !== 0) {
    record("worker", false, Date.now() - t0, `push failed: ${cap(push.stderr, 400)}`);
    if (/rejected|fetch first|non-fast-forward/.test(push.stderr)) next.push("Another thread pushed first. Merge and push in one step: node .claude/skills/land/scripts/land.mjs");
    return;
  }
  if (landed && files.length) steps.push({ name: "push", ok: "skipped", detail: `already on origin/main, ${files.length} files` });
  else steps.push({ name: "push", ok: true, detail: files.length ? `${files.length} files` : "nothing new on main" });
  if (files.length && !deployWillRun(files)) {
    record("worker", "skipped", Date.now() - t0, "only iOS/Mac/docs changed: deploy.yml doesn't run");
    return;
  }
  // Find the run for this commit.
  const runInfo = await until(async () => {
    const r = await run("gh", ["run", "list", "--workflow", "deploy.yml", "--commit", sha, "--json", "databaseId,status,conclusion,url", "--limit", "1"], { quiet: true });
    const j = r.code === 0 ? JSON.parse(r.stdout || "[]") : [];
    return j[0] ?? null;
  }, files.length ? 120_000 : 5_000, 5_000);
  if (!runInfo) {
    record("worker", files.length ? false : "skipped", Date.now() - t0, files.length ? "no deploy run appeared for this commit within 2 minutes" : "already deployed (no new commits)");
    if (!files.length) await checkVersion(t0, true);
    return;
  }
  next.push(`Deploy run: ${runInfo.url}`);
  if (a["no-wait"]) { record("worker", "skipped", Date.now() - t0, `deploy running: ${runInfo.url}`); return; }
  const final = await until(async () => {
    const r = await run("gh", ["run", "view", String(runInfo.databaseId), "--json", "status,conclusion,jobs"], { quiet: true });
    const j = r.code === 0 ? JSON.parse(r.stdout) : null;
    return j && j.status === "completed" ? j : null;
  }, 40 * 60_000, 15_000);
  if (!final) { record("worker", false, Date.now() - t0, `deploy still running after 40 min: ${runInfo.url}`); return; }
  // GitHub drops a waiting deploy when a newer push queues behind it; the newer one carries this commit.
  if (final.conclusion === "cancelled") { await checkVersion(t0, false); return; }
  if (final.conclusion !== "success") {
    const failed = (final.jobs ?? []).filter((j) => j.conclusion && j.conclusion !== "success" && j.conclusion !== "skipped").map((j) => `${j.name}: ${(j.steps ?? []).filter((s) => s.conclusion === "failure").map((s) => s.name).join(", ")}`);
    const log = await run("gh", ["run", "view", String(runInfo.databaseId), "--log-failed"], { quiet: true, timeout: 120_000 });
    record("worker", false, Date.now() - t0, `deploy ${final.conclusion}: ${failed.join("; ")}`);
    steps.push({ name: "deploy log (failed steps, tail)", ok: false, detail: cap(log.stdout.split("\n").slice(-60).join("\n"), 3000) });
    return;
  }
  await checkVersion(t0, false);
}

/** Polls the site's /version.json (written by deploy.yml) until it names this commit or a later one. */
async function checkVersion(t0, quick) {
  let last = null;
  const got = await until(async () => {
    try {
      const r = await fetch(`${cfg.prodUrl}/version.json?t=${Date.now()}`, { signal: AbortSignal.timeout(8000), headers: { "cache-control": "no-cache" } });
      if (!r.ok) { last = `HTTP ${r.status}`; return null; }
      const j = await r.json();
      last = j.sha;
      if (j.sha === sha) return j;
      await git(["fetch", "--quiet", "origin", "main"], { timeout: 60_000 });
      return (await git(["merge-base", "--is-ancestor", sha, String(j.sha)])).code === 0 ? j : null;
    } catch (e) {
      last = e.message;
      return null;
    }
  }, quick ? 1 : 5 * 60_000, 10_000);
  if (got) record("worker", true, Date.now() - t0, `${cfg.prodUrl} serves ${got.sha.slice(0, 8)}${got.sha === sha ? "" : `, which includes ${sha.slice(0, 8)}`}`);
  else if (last === "HTTP 404") record("worker", true, Date.now() - t0, "deployed (the site has no /version.json yet: it's written by deploy.yml from the next deploy on)");
  else record("worker", quick ? "skipped" : false, Date.now() - t0, `the site serves ${String(last).slice(0, 12)}, not ${sha.slice(0, 8)}${quick ? "" : " after 5 min (cache? a newer deploy?)"}`);
}

// ---------------------------------------------------------------------------------------------
// Bridge: restart the launch agent, wait for realtime.

async function bridgeBusy() {
  const status = await run(process.execPath, [path.join(REPO, "bridge/padsync-bridge.ts"), "status", "--json"], { quiet: true, timeout: 30_000 });
  let s = null;
  try { s = JSON.parse(status.stdout); } catch { /* not JSON */ }
  if (!s?.pid) return { status: s, busy: [] };
  const ps = await run("ps", ["-A", "-o", "pid=,ppid=,command="], { quiet: true });
  const rows = ps.stdout.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean).map((m) => ({ pid: +m[1], ppid: +m[2], cmd: m[3] }));
  const kids = new Set([s.pid]);
  let grew = true;
  while (grew) { grew = false; for (const r of rows) if (kids.has(r.ppid) && !kids.has(r.pid)) { kids.add(r.pid); grew = true; } }
  // Tunnels and helpers run all the time; an agent CLI or the pipeline is a job. Not a job: the
  // speech worker (transcribe.py, up for the bridge's life) and the warm live-voice workers (claude
  // with stream-json input, codex app-server), which idle between turns and restart on their own.
  const idle = /cloudflared|bridge\/transcribe\.py|parakeet-mlx|--input-format stream-json|codex app-server/;
  // …and their own helpers (the speech worker's multiprocessing resource tracker).
  const idlePids = new Set(rows.filter((r) => kids.has(r.pid) && idle.test(r.cmd)).map((r) => r.pid));
  for (let more = true; more;) { more = false; for (const r of rows) if (idlePids.has(r.ppid) && !idlePids.has(r.pid)) { idlePids.add(r.pid); more = true; } }
  const busy = rows.filter((r) => kids.has(r.pid) && r.pid !== s.pid && !idlePids.has(r.pid) && /\b(claude|codex|agy|antigravity|gemini|python3?|yt-dlp|ffmpeg|whisper)\b/.test(r.cmd));
  return { status: s, busy };
}

async function shipBridge() {
  const t0 = Date.now();
  const before = await bridgeBusy();
  if (!before.status?.installed) {
    record("bridge", false, 0, "the launch agent isn't installed");
    needsUser.push("Install the bridge once: node bridge/padsync-bridge.ts install");
    return;
  }
  // The launch agent runs the main checkout's files, so a restart only helps once this commit is there.
  if ((await git(["-C", home, "merge-base", "--is-ancestor", sha, "HEAD"])).code !== 0) {
    record("bridge", false, 0, `the bridge runs from ${home}, which doesn't have ${sha.slice(0, 8)}`);
    next.push(`git -C ${home} merge --ff-only ${sha.slice(0, 12)}   (if that's refused, someone's uncommitted edit there is in the way), then ship the bridge again`);
    return;
  }
  if (before.busy.length && !a["force-bridge"]) {
    record("bridge", false, 0, `busy: ${before.busy.map((b) => b.cmd.slice(0, 60)).join("; ")}`);
    needsUser.push("The bridge is running an AI job; restarting kills it. Wait for it to finish, or ship again with --force-bridge.");
    return;
  }
  const logStart = (() => { try { return readFileSync(cfg.bridgeLog, "utf8").length; } catch { return 0; } })();
  const uid = process.getuid();
  const k = await run("launchctl", ["kickstart", "-k", `gui/${uid}/${cfg.bridgeLabel}`], { timeout: 30_000 });
  if (k.code !== 0) { record("bridge", false, Date.now() - t0, `launchctl: ${cap(k.stderr, 300)}`); return; }
  const live = await until(() => {
    try {
      const tail = readFileSync(cfg.bridgeLog, "utf8").slice(logStart);
      if (/realtime: live/.test(tail)) return "live";
      if (/error:|auth.*(fail|refused)/i.test(tail)) return `log: ${tail.split("\n").filter((l) => /error|fail/i.test(l)).slice(-2).join(" | ")}`;
    } catch { /* log not there yet */ }
    return null;
  }, 45_000, 1500);
  const after = (await bridgeBusy()).status;
  const ok = live === "live" && after?.running && after?.auth?.ok !== false;
  record("bridge", ok ? true : false, Date.now() - t0, ok ? `pid ${after.pid}, realtime live, ${after.accounts?.length ?? 0} accounts` : `${live ?? "no 'realtime: live' in 45 s"}; running=${after?.running}; auth=${JSON.stringify(after?.auth)}`);
  if (!ok) next.push(`tail -50 ${cfg.bridgeLog}`);
}

// ---------------------------------------------------------------------------------------------
// Mac app: Release build into /Applications, relaunched.

async function shipMac() {
  const t0 = Date.now();
  const macDir = path.join(REPO, "mac");
  const gen = await run("xcodegen", [], { cwd: macDir, timeout: 120_000 });
  if (gen.code !== 0) { record("mac", false, Date.now() - t0, `xcodegen: ${cap(gen.stderr, 300)}`); return; }
  const b = await run(path.join(REPO, "scripts/apple-build.sh"), ["-project", "PadSyncMac.xcodeproj", "-scheme", "PadSyncMac", "-configuration", "Release", "-derivedDataPath", "build", "-destination", "platform=macOS", "build"], { cwd: macDir, timeout: 30 * 60_000 });
  if (b.code !== 0) {
    const errs = [...new Set(`${b.stdout}\n${b.stderr}`.split("\n").filter((l) => /\berror: /.test(l)).map((l) => l.trim()))].slice(0, 6);
    record("mac", false, Date.now() - t0, `build failed: ${errs.join(" | ") || "see log"}`);
    return;
  }
  const built = path.join(macDir, "build/Build/Products/Release/padSync.app");
  await workerDone;
  const install = await run("swift", [path.join(import.meta.dirname, "install-mac.swift"), built, "/Applications/padSync.app"], { timeout: 210_000 });
  if (install.code !== 0) { record("mac", false, Date.now() - t0, `install: ${cap(install.stderr, 500)}`); return; }
  record("mac", true, Date.now() - t0, "built Release, installed in /Applications, relaunched");
}

// ---------------------------------------------------------------------------------------------

const home = await mainCheckout();
const isApp = (t) => t === "mac" || t === "ipad" || t === "iphone" || t.startsWith("device:");
if (wanted.some(isApp)) {
  // A new worktree lacks the signing team, which git ignores.
  const copied = copyLocalFiles(home, REPO);
  if (copied.length) steps.push({ name: "local settings", ok: true, detail: `copied ${copied.join(", ")} from ${home}` });
}

// Apps build while the Worker deploys, but nothing is installed or restarted until it has finished:
// the Worker must accept a new kind of data before any client sends it.
const workerDone = wanted.includes("worker") ? shipWorker() : Promise.resolve();

async function shipDevice(t) {
  const want = t.startsWith("device:") ? t.slice(7) : t;
  const t0 = Date.now();
  const r = await installTo(want, { configuration: a.config ?? "Debug", beforeInstall: () => workerDone });
  for (const s of r.steps) steps.push({ ...s, name: `${t}: ${s.name}` });
  needsUser.push(...r.needsUser);
  record(t, r.ok, Date.now() - t0, r.ok ? `${r.device.model} "${r.device.name}"` : (r.failure?.type ?? "failed"));
}

const apps = async () => { for (const t of wanted.filter(isApp)) await (t === "mac" ? shipMac() : shipDevice(t)); };
const bridge = async () => { await workerDone; if (wanted.includes("bridge")) await shipBridge(); };
await Promise.all([workerDone, apps(), bridge()]);
for (const t of wanted) {
  if (!isApp(t) && t !== "worker" && t !== "bridge") record(t, false, 0, "unknown target (worker, bridge, ipad, iphone, mac, device:<name>, auto)");
}

for (const [t, r] of Object.entries(targets)) steps.push({ name: `ship ${t}`, ok: r.ok, detail: r.detail });
const ok = Object.values(targets).every((r) => r.ok !== false);
emit({ ok, sha: sha.slice(0, 8), targets, steps, needsUser: [...new Set(needsUser)], next });
