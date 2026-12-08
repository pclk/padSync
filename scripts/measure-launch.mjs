#!/usr/bin/env node
// Launch time to the library on a device (plan 13.2: under 1 s on the iPad Pro M4).
//
//   node scripts/measure-launch.mjs --device <udid> [--app <padSync.app>] [--runs 10] [--out file.json]
//
// --app installs that build first (a Release build to measure what ships: `xcodebuild -configuration
// Release`, see ios/README.md); without it the app already on the device is launched. Each run stops
// the app, launches it with -measureLaunch and pulls Documents/launch.json, which the app writes once
// the first frame after the library's first read of the store is drawn (ios/PadSync/Shell/LaunchTimer.swift).
// The first run after an install is reported apart: it is the cold one.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const flag = (name, d) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : d; };
const device = flag("device");
if (!device) throw new Error("--device <udid> is required");
const runs = Number(flag("runs", "10"));
const app = flag("app");
const bundle = "com.weiheng.padsync";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const xcrun = (...a) => execFileSync("xcrun", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

if (app) xcrun("devicectl", "device", "install", "app", "--device", device, app);

async function once() {
  const pull = mkdtempSync(path.join(os.tmpdir(), "launch-"));
  try {
    xcrun("devicectl", "device", "process", "launch", "--terminate-existing", "--device", device, bundle, "--", "-measureLaunch");
    const t0 = Date.now();
    for (;;) {
      await wait(1500);
      try {
        xcrun("devicectl", "device", "copy", "from", "--device", device, "--domain-type", "appDataContainer", "--domain-identifier", bundle, "--source", "Documents/launch.json", "--destination", path.join(pull, "launch.json"));
        const file = path.join(pull, "launch.json");
        if (existsSync(file)) {
          const r = JSON.parse(readFileSync(file, "utf8"));
          // A report from before this launch is the last run's; the app removes it at start.
          if (r.at >= t0 - 5000) return r;
        }
      } catch { /* not yet */ }
      if (Date.now() - t0 > 60_000) throw new Error("no launch report within a minute");
    }
  } finally {
    rmSync(pull, { recursive: true, force: true });
  }
}

const results = [];
for (let i = 0; i < runs; i++) {
  const r = await once();
  results.push(r);
  console.log(`run ${i + 1}: library ${r.libraryMs} ms (app model at ${r.appInitMs} ms), ${r.notebooks} notebooks, ${r.configuration}`);
  await wait(3000);
}
const warm = (app ? results.slice(1) : results).map((r) => r.libraryMs).sort((a, b) => a - b);
const median = warm[Math.floor(warm.length / 2)];
const summary = { device, runs, configuration: results[0]?.configuration, first: results[0]?.libraryMs, median, max: warm.at(-1), min: warm[0], notebooks: results[0]?.notebooks, results };
console.log(`${app ? `first after install ${summary.first} ms; ` : ""}median ${median} ms, range ${warm[0]}–${warm.at(-1)} ms over ${warm.length} launches`);
if (flag("out")) writeFileSync(flag("out"), JSON.stringify(summary, null, 2));
