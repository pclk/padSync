// Keep a single warm device and prebuilt app across the scenarios in a standalone npm check.
// `harness`, `recovery`, and `artifacts` share one warm harness (Worker + installed iPad app +
// Chromium) and reset cleanly between scenarios; `upgrade` builds the new app once and shares it
// across both commits.
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { buildApp, checker, harness } from "./native-harness.mjs";
import { acquireSimulator, simulatorEnv } from "./sim-pool.mjs";

const suites = {
  harness: [["ft001-native-mac-harness"], ["ft002-concurrent-lasso-undo"], ["ft003-offline-rollback-lifecycle"], ["ft004-fault-injection"]],
  recovery: [["ft014-history-restore"], ["ft037-layers"]],
  artifacts: [["artifacts"], ["sheet-links"]],
  upgrade: [["upgrade"], ["upgrade", "--from", "5316d8bc^"]],
};
const suiteName = process.argv[2];
// Use this checkout's queue around an older harness or a custom benchmark.
// Keep the original working directory so its app and fixtures stay local.
const custom = suiteName === "--";
const suite = custom ? [process.argv.slice(3)] : suites[suiteName];
if (custom && !suite[0].length) throw new Error("Expected a command after --");
if (!suite) throw new Error("Unknown simulator suite");

const sim = await acquireSimulator();
const warmSuite = !custom && (suiteName === "harness" || suiteName === "recovery" || suiteName === "artifacts");
if (warmSuite) {
  let h;
  try {
    const app = process.env.APP ?? buildApp(sim.udid);
    process.env.APP = app;
    h = await harness({ sim });
    for (let i = 0; i < suite.length; i++) {
      const [scenario] = suite[i];
      if (i > 0) await h.resetForNextScenario();
      console.log(`\n=== ${scenario} ===`);
      const mod = await import(`./${scenario}.mjs`);
      const { check, failures } = checker();
      await mod.run(h, { check });
      if (failures.length) {
        console.error(`${scenario} failed (${failures.length} check(s))`);
        process.exitCode = 1;
        break;
      }
    }
  } finally {
    await h?.close();
    sim.release();
  }
} else {
  try {
    let sharedApp = process.env.APP;
    if (!custom && suiteName === "upgrade" && !sharedApp) {
      sharedApp = buildApp(sim.udid);
    }
    for (const [scenario, ...args] of suite) {
      const command = custom ? scenario : process.execPath;
      const argv = custom ? args : [path.join(import.meta.dirname, scenario + ".mjs"), ...args];
      const env = { ...process.env, ...simulatorEnv(sim), ...(sharedApp ? { APP: sharedApp } : {}) };
      if (custom) Object.assign(env, { PADSYNC_IOS_SIMULATOR: sim.udid, PADSYNC_VERIFY_SERIAL: "1" });
      const child = spawn(command, argv, {
        stdio: "inherit", env,
      });
      const [code, signal] = await once(child, "exit");
      if (code !== 0) {
        console.error(`${scenario} failed (${signal ?? code})`);
        process.exitCode = code ?? 1;
        break;
      }
    }
  } finally {
    sim.release();
  }
}
