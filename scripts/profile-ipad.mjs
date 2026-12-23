#!/usr/bin/env node
// On-device workload profiling (FT-007): runs the Debug app's WorkloadProfiler
// (ios/PadSync/Debug/WorkloadProfiler.swift) and collects its reports.
//
//   node scripts/profile-ipad.mjs run [--simulator <udid> | --device <udid>] [--workloads all|a,b] [--seconds 120] [--app <PadSync.app>] [--out dir] [--trace] [--app-args "-flag ..."]
//   node scripts/profile-ipad.mjs compare <baseline dir> <candidate dir> [--tolerance 0.1]
//
// --simulator (default: an iPad simulator) installs a fresh Debug build there. --device installs
// it on an attached iPad (signed with your team: `xcodebuild -allowProvisioningUpdates`, see
// ios/README.md); that replaces the padSync app on it, though its notebooks stay (the workloads use
// stores of their own). --trace also records an Instruments Time Profiler trace (device only).
// Each workload's report: frame intervals (p50/p95/p99, hitches), peak memory, thermal states,
// battery, duration, charging state, and whether all its output was produced.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { acquireSimulator } from "./two-device/sim-pool.mjs";
import { comparability, compareWorkload, table } from "./profile-lib.mjs";

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name, d) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : d; };
const has = (name) => rest.includes(`--${name}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const xcrun = (...a) => execFileSync("xcrun", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

async function run(target) {
  const workloads = flag("workloads", "all");
  const seconds = flag("seconds", "120");
  const out = flag("out", path.join("profiles", new Date().toISOString().replace(/[:.]/g, "-")));
  const device = flag("device");
  const harness = await import("./two-device/native-harness.mjs");
  const app = flag("app") ?? (device ? null : harness.buildApp(target));
  if (!app) throw new Error("--device needs --app: a signed Debug build for that iPad (see ios/README.md)");
  const bundle = execFileSync("plutil", ["-extract", "CFBundleIdentifier", "raw", path.join(app, "Info.plist")], { encoding: "utf8" }).trim();
  const args = ["-profileWorkload", workloads, "-profileSeconds", seconds, ...(flag("app-args") ? flag("app-args").split(" ") : [])];
  const budgetMs = (Number(seconds) + 300) * 1000 * (workloads === "all" ? 5 : workloads.split(",").length);
  mkdirSync(out, { recursive: true });
  if (!device) {
    try { xcrun("simctl", "boot", target); } catch { /* booted */ }
    xcrun("simctl", "bootstatus", target, "-b");
    try { xcrun("simctl", "uninstall", target, bundle); } catch { /* not installed */ }
    xcrun("simctl", "install", target, app);
    xcrun("simctl", "launch", "--terminate-running-process", target, bundle, ...args);
    const container = xcrun("simctl", "get_app_container", target, bundle, "data").trim();
    const dir = path.join(container, "Documents", "profiles");
    const t0 = Date.now();
    while (!existsSync(path.join(dir, "done.json"))) {
      if (Date.now() - t0 > budgetMs) throw new Error("the profiler didn't finish");
      await wait(2000);
    }
    cpSync(dir, out, { recursive: true });
    try { xcrun("simctl", "terminate", target, bundle); } catch { /* gone */ }
  } else {
    xcrun("devicectl", "device", "install", "app", "--device", device, app);
    const trace = has("trace") ? path.join(out, "time-profiler.trace") : null;
    if (trace) {
      execFileSync("xcrun", ["xctrace", "record", "--template", "Time Profiler", "--device", device, "--time-limit", `${Math.round(budgetMs / 1000)}s`, "--output", trace, "--launch", "--", bundle, ...args], { stdio: "inherit" });
    } else {
      xcrun("devicectl", "device", "process", "launch", "--terminate-existing", "--device", device, bundle, "--", ...args);
    }
    const t0 = Date.now();
    // The app clears the last run's reports a moment after launch; don't collect those meanwhile.
    await wait(20_000);
    const pull = mkdtempSync(path.join(os.tmpdir(), "profile-pull-"));
    for (;;) {
      try {
        xcrun("devicectl", "device", "copy", "from", "--device", device, "--domain-type", "appDataContainer", "--domain-identifier", bundle, "--source", "Documents/profiles", "--destination", pull);
        const found = readdirSync(pull, { recursive: true }).find((f) => String(f).endsWith("done.json"));
        if (found) { cpSync(path.dirname(path.join(pull, String(found))), out, { recursive: true }); break; }
      } catch { /* not yet */ }
      if (Date.now() - t0 > budgetMs) throw new Error("the profiler didn't finish on the device");
      await wait(5000);
    }
    rmSync(pull, { recursive: true, force: true });
  }
  for (const f of readdirSync(out).filter((f) => f.endsWith(".json") && f !== "done.json")) {
    const r = JSON.parse(readFileSync(path.join(out, f), "utf8"));
    console.log(`${r.completeness?.ok ? "✓" : "✗"} ${r.workload}: ${r.durationS} s, frames p50 ${r.frames.p50Ms} / p95 ${r.frames.p95Ms} ms, ${r.frames.hitches} hitches, peak ${r.memory.peakMiB} MiB, ${JSON.stringify(r.completeness)}${r.warning ? ` (${r.warning})` : ""}`);
  }
  console.log(`reports in ${out}`);
}

function compare() {
  const [a, b] = rest.filter((x) => !x.startsWith("--") && x !== flag("tolerance"));
  const tolerance = Number(flag("tolerance", "0.1"));
  let failed = 0;
  for (const f of readdirSync(a).filter((f) => f.endsWith(".json") && f !== "done.json")) {
    if (!existsSync(path.join(b, f))) { console.log(`✗ ${f}: missing from the candidate`); failed++; continue; }
    const base = JSON.parse(readFileSync(path.join(a, f), "utf8")), cand = JSON.parse(readFileSync(path.join(b, f), "utf8"));
    const c = comparability(base, cand);
    if (!c.comparable) { console.log(`✗ ${base.workload}: not comparable (${c.problems.join("; ")})`); failed++; continue; }
    const rows = compareWorkload(base, cand, { tolerance });
    console.log(table(base.workload, rows));
    if (!c.thermalComparable) console.log(`  (thermal and battery not comparable: ${c.thermalProblems.join("; ")})`);
    failed += rows.filter((r) => !r.ok).length;
  }
  if (failed) { console.log(`\n${failed} regressions`); process.exitCode = 1; }
}

if (cmd === "run") {
  const device = flag("device");
  const sim = device ? null : await acquireSimulator(flag("simulator"), { alone: true });
  try { await run(device ?? sim.udid); }
  finally { sim?.release(); }
} else if (cmd === "compare") compare();
else { console.log("usage: profile-ipad.mjs run|compare (see the file's header)"); process.exitCode = 1; }
