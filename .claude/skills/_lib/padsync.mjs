// Shared helpers for the padSync agent skills (.claude/skills/*/scripts). Each script does the steps
// that have one right answer and ends by printing ONE JSON line (emit) that the agent reads:
//   {"ok": bool, "steps": [...], "needsUser": [...], "next": [...], ...}
// Full command output goes to a log file under $TMPDIR/padsync-skill/, never to the agent's context.
//
// Pure functions (no I/O) are exported separately so tests/agent-skills.test.ts can check them.

import { execFile, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// PADSYNC_REPO points the scripts at another checkout (merge-threads runs verify in a temporary worktree).
export const REPO = process.env.PADSYNC_REPO ? path.resolve(process.env.PADSYNC_REPO) : path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
export const HOME = os.homedir();
export const STATE_DIR = path.join(HOME, ".padsync");
export const LOG_DIR = path.join(os.tmpdir(), "padsync-skill");

// ---------------------------------------------------------------------------------------------
// Configuration: every fact the scripts need, read from the repo once (never hard-coded twice).

/** Reads `KEY = value` lines from an .xcconfig (comments and includes skipped). */
export function parseXcconfig(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = /^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*(?:\/\/.*)?$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

const readIf = (p) => (existsSync(p) ? readFileSync(p, "utf8") : "");

export function config() {
  const iosBase = parseXcconfig(readIf(path.join(REPO, "ios/Config/Base.xcconfig")));
  const iosLocal = parseXcconfig(readIf(path.join(REPO, "ios/Config/Local.xcconfig")));
  const macBase = parseXcconfig(readIf(path.join(REPO, "mac/Config/Base.xcconfig")));
  const macLocal = parseXcconfig(readIf(path.join(REPO, "mac/Config/Local.xcconfig")));
  const host = macLocal.PADSYNC_HOST ?? macBase.PADSYNC_HOST ?? "p.siew.dev";
  return {
    repo: REPO,
    team: iosLocal.DEVELOPMENT_TEAM ?? null,
    iosBundleId: iosLocal.PADSYNC_BUNDLE_ID ?? iosBase.PADSYNC_BUNDLE_ID ?? "com.weiheng.padsync",
    macBundleId: macLocal.PADSYNC_MAC_BUNDLE_ID ?? macBase.PADSYNC_MAC_BUNDLE_ID ?? null,
    prodUrl: `https://${host.replace(/^https?:\/\//, "")}`,
    bridgeLabel: "sg.padsync.bridge",
    bridgeLog: path.join(HOME, "Library/Logs/padsync-bridge.log"),
    bridgePlist: path.join(HOME, "Library/LaunchAgents/sg.padsync.bridge.plist"),
    cfAccountId: "33424dd5cb8d12734dcabbf9e7476d2b",
    workerName: "padsync-sync",
  };
}

// ---------------------------------------------------------------------------------------------
// Running commands.

let runId = null;
/** The log file for this script run (one per process). */
export function logFile(name = path.basename(process.argv[1] ?? "skill", ".mjs")) {
  if (!runId) runId = `${name}-${new Date().toISOString().replace(/[:.]/g, "-")}`;
  mkdirSync(LOG_DIR, { recursive: true });
  return path.join(LOG_DIR, `${runId}.log`);
}

export const cap = (s, n = 4000) => (s.length <= n ? s : `…(${s.length - n} chars cut; full log in ${logFile()})\n${s.slice(-n)}`);

/**
 * Runs a command without a shell. Resolves {code, stdout, stderr, ms}; never rejects.
 * Output is appended to the run's log; `stdout`/`stderr` are returned whole (callers cap them).
 * `onSpawn` gets the child, for callers that may have to stop it.
 */
export function run(cmd, args = [], { cwd = REPO, timeout = 10 * 60_000, env, input, quiet = false, onSpawn } = {}) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    onSpawn?.(child);
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeout);
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    if (input !== undefined) child.stdin.end(input);
    const done = (code) => {
      clearTimeout(timer);
      const ms = Date.now() - t0;
      if (!quiet) {
        try {
          appendFileSync(logFile(), `\n$ ${cmd} ${args.join(" ")}  (cwd ${cwd}, exit ${code}, ${ms} ms)\n${stdout}${stderr ? `\n[stderr]\n${stderr}` : ""}\n`);
        } catch { /* logging is best effort */ }
      }
      resolve({ code, stdout, stderr, ms });
    };
    child.on("error", (e) => { stderr += String(e.message); done(127); });
    child.on("close", (code, signal) => done(code ?? (signal ? 124 : 1)));
  });
}

/** Like run(), but through `sh -c` (for pipes and redirects). */
export const sh = (script, opts) => run("sh", ["-c", script], opts);

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `check` (async, truthy = done) every `every` ms until `ms` passes. Returns the value or null. */
export async function until(check, ms, every = 1000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() >= end) return null;
    await wait(every);
  }
}

// ---------------------------------------------------------------------------------------------
// Arguments and output.

/** `--a b --flag --list x,y pos` → { a: "b", flag: true, list: "x,y", _: ["pos"] } */
export function parseArgs(argv = process.argv.slice(2), lists = []) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, inline] = a.slice(2).split(/=(.*)/s);
      const value = inline ?? (argv[i + 1] !== undefined && !argv[i + 1].startsWith("--") ? argv[++i] : true);
      out[k] = lists.includes(k) && Object.hasOwn(out, k) ? `${out[k]},${value}` : value;
    } else out._.push(a);
  }
  return out;
}

/** Prints the result as the last line (and a short human summary above it unless --json-only). */
export function emit(result) {
  const r = { ok: true, steps: [], needsUser: [], next: [], ...result };
  if (r.log === undefined && runId) r.log = logFile();
  if (!process.argv.includes("--json-only")) {
    for (const s of r.steps) console.log(`${s.ok === false ? "✗" : s.ok === "skipped" ? "–" : "✓"} ${s.name}${s.detail ? `: ${s.detail}` : ""}`);
    for (const n of r.needsUser) console.log(`! needs you: ${n}`);
  }
  console.log(JSON.stringify(r));
  if (!r.ok) process.exitCode = 1;
  return r;
}

// ---------------------------------------------------------------------------------------------
// Devices (xcrun devicectl). Physical iPads and iPhones, plus simulators.

/** devicectl's JSON → the fields the skills use. Pure (tested). */
export function parseDevices(json) {
  const list = json?.result?.devices ?? [];
  return list.map((d) => {
    const hw = d.hardwareProperties ?? {};
    const dp = d.deviceProperties ?? {};
    const cp = d.connectionProperties ?? {};
    const physical = hw.reality === "physical";
    const transport = cp.transportType ?? "";
    return {
      name: dp.name ?? hw.marketingName ?? "?",
      model: hw.marketingName ?? "?",
      udid: hw.udid ?? d.identifier,
      identifier: d.identifier,
      kind: (hw.deviceType ?? "").toLowerCase() === "ipad" ? "ipad" : (hw.deviceType ?? "").toLowerCase() === "iphone" ? "iphone" : "other",
      physical,
      // "wired" is USB; "localNetwork" is Wi-Fi; "sameMachine" is a simulator.
      connection: transport === "wired" ? "usb" : transport === "localNetwork" ? "wifi" : physical ? (transport || "unknown") : "simulator",
      paired: cp.pairingState === "paired",
      tunnel: cp.tunnelState ?? null,
      booted: dp.bootState === "booted",
      developerMode: dp.developerModeStatus ?? null,
      os: dp.osVersionNumber ?? null,
      storageBytes: hw.internalStorageCapacity ?? null,
    };
  });
}

export async function devices() {
  const out = path.join(os.tmpdir(), `padsync-devicectl-${process.pid}.json`);
  const r = await run("xcrun", ["devicectl", "list", "devices", "--json-output", out], { timeout: 60_000 });
  if (r.code !== 0 || !existsSync(out)) return { ok: false, error: cap(r.stderr || r.stdout, 600), devices: [] };
  return { ok: true, devices: parseDevices(JSON.parse(readFileSync(out, "utf8"))) };
}

/**
 * Picks a physical device by "ipad", "iphone", a name or a UDID. Prefers one that can be reached, then USB over Wi-Fi, then the
 * one named in ~/.padsync/devices.json as the default for that kind. Pure (tested).
 */
export function pickDevice(list, want, defaults = {}) {
  const w = String(want).toLowerCase();
  const physical = list.filter((d) => d.physical);
  const exact = physical.filter((d) => d.name.toLowerCase() === w || d.udid?.toLowerCase() === w || d.identifier?.toLowerCase() === w || d.model.toLowerCase() === w);
  if (exact.length) return exact[0];
  if (w !== "ipad" && w !== "iphone") {
    const partial = physical.filter((d) => d.name.toLowerCase().includes(w) || d.model.toLowerCase().includes(w));
    return partial[0] ?? null;
  }
  const ofKind = physical.filter((d) => d.kind === w);
  const preferred = defaults[w];
  const rank = (d) => (d.tunnel === "unavailable" ? 4 : 0) + (d.connection === "usb" ? 0 : 2) + (preferred && (d.model === preferred || d.name === preferred || d.udid === preferred) ? 0 : 1);
  return [...ofKind].sort((a, b) => rank(a) - rank(b))[0] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Small persistent state for the skills (~/.padsync), e.g. install times and parsed reports.

export function readState(name, fallback) {
  try {
    return JSON.parse(readFileSync(path.join(STATE_DIR, name), "utf8"));
  } catch {
    return fallback;
  }
}

export function writeState(name, value) {
  const p = path.join(STATE_DIR, name);
  mkdirSync(path.dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(value, null, 1));
  return p;
}

// ---------------------------------------------------------------------------------------------
// Git.

export async function git(args, opts) {
  const r = await run("git", args, { quiet: true, ...opts });
  return { ...r, out: r.stdout.trim() };
}

export async function gitState() {
  const [branch, status, head, ahead] = await Promise.all([
    git(["rev-parse", "--abbrev-ref", "HEAD"]),
    git(["status", "--porcelain"]),
    git(["rev-parse", "HEAD"]),
    git(["rev-list", "--left-right", "--count", "origin/main...HEAD"]),
  ]);
  const [behind, aheadN] = ahead.out.split(/\s+/).map(Number);
  return { branch: branch.out, dirty: status.out ? status.out.split("\n") : [], sha: head.out, behindMain: behind || 0, aheadOfMain: aheadN || 0 };
}

export { execFile };

// ---------------------------------------------------------------------------------------------
// Simulators.

// Screenshot and ink tools can target an older checkout via PADSYNC_REPO.
// Take the lease here, before even an old harness can create a private clone.
export async function openNativeHarness() {
  const { acquireSimulator, simulatorEnv } = await import("../../../scripts/two-device/sim-pool.mjs");
  const nh = await import(path.join(REPO, "scripts/two-device/native-harness.mjs"));
  const sim = await acquireSimulator();
  const env = simulatorEnv(sim);
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, env);
    const h = await nh.harness();
    return {
      h,
      async startPhone() {
        h.ipad.terminate();
        const udid = sim.switchToPhone();
        const app = h.app ?? process.env.APP ?? path.join(REPO, "ios/build/harness-dd/Build/Products/Debug-iphonesimulator/padSync.app");
        const phone = await nh.launchNative({ udid, app, base: h.ipadBase, session: h.session });
        return { udid, phone };
      },
      async close() {
        try { await h.close(); }
        finally { sim.release(); }
      },
    };
  } catch (error) {
    sim.release();
    throw error;
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}
