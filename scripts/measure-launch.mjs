#!/usr/bin/env node
// Launch time to the library on a device (plan 13.2: under 1 s on the iPad Pro M4).
//
//   node scripts/measure-launch.mjs --device <udid> [--app <padSync.app>] [--runs 10] [--out file.json]
//
// --app installs that build first (a Release build to measure what ships: `xcodebuild -configuration
// Release`, see ios/README.md); without it the app already on the device is launched. Each run stops
// the app, launches it with -measureLaunch and pulls Documents/launch.json, which the app writes once
// the first frame after the library's first read of the store is drawn, and on the iPad the reopened
// notebook's first page (ios/PadSync/Shell/LaunchTimer.swift).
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
    let library = null;
    for (;;) {
      await wait(1500);
      try {
        xcrun("devicectl", "device", "copy", "from", "--device", device, "--domain-type", "appDataContainer", "--domain-identifier", bundle, "--source", "Documents/launch.json", "--destination", path.join(pull, "launch.json"));
        const file = path.join(pull, "launch.json");
        if (existsSync(file)) {
          const r = JSON.parse(readFileSync(file, "utf8"));
          // A report from before this launch is the last run's; the app removes it at start. The
          // iPad then reopens its last notebook: wait a few seconds for that milestone too.
          if (r.at >= t0 - 5000) {
            library ??= Date.now();
            if (r.notebookMs != null || Date.now() - library > 6000) return r;
          }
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
  console.log(`run ${i + 1}: library ${r.libraryMs} ms${r.notebookMs != null ? `, reopened notebook ${r.notebookMs} ms` : ""} (app model at ${r.appInitMs} ms), ${r.notebooks} notebooks, ${r.configuration}`);
  await wait(3000);
}
const warmRuns = app ? results.slice(1) : results;
const stats = (key) => {
  const v = warmRuns.map((r) => r[key]).filter((x) => x != null).sort((a, b) => a - b);
  return v.length ? { median: v[Math.floor(v.length / 2)], min: v[0], max: v.at(-1), n: v.length } : null;
};
const summary = { device, runs, configuration: results[0]?.configuration, notebooks: results[0]?.notebooks, firstAfterInstall: app ? results[0] : null, library: stats("libraryMs"), notebook: stats("notebookMs"), results };
for (const [name, s] of [["library", summary.library], ["reopened notebook", summary.notebook]]) {
  if (s) console.log(`${name}: median ${s.median} ms, range ${s.min}–${s.max} ms over ${s.n} launches`);
}
if (app) console.log(`first after install: library ${results[0].libraryMs} ms${results[0].notebookMs != null ? `, notebook ${results[0].notebookMs} ms` : ""}`);
if (flag("out")) writeFileSync(flag("out"), JSON.stringify(summary, null, 2));
