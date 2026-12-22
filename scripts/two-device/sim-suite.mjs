// Keep a single warm device across the scenarios in a standalone npm check.
// Each scenario still gets its own process, fresh app install and private room.
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { acquireSimulator, simulatorEnv } from "./sim-pool.mjs";

const suites = {
  harness: [["ft001-native-mac-harness"], ["ft002-concurrent-lasso-undo"], ["ft003-offline-rollback-lifecycle"], ["ft004-fault-injection"]],
  recovery: [["ft014-history-restore"], ["ft037-layers"]],
  upgrade: [["upgrade"], ["upgrade", "--from", "5316d8bc^"]],
};
// Use this checkout's queue around an older harness or a custom benchmark.
// Keep the original working directory so its app and fixtures stay local.
const custom = process.argv[2] === "--";
const suite = custom ? [process.argv.slice(3)] : suites[process.argv[2]];
if (custom && !suite[0].length) throw new Error("Expected a command after --");
if (!suite) throw new Error("Unknown simulator suite");
const sim = await acquireSimulator();
try {
  for (const [scenario, ...args] of suite) {
    const command = custom ? scenario : process.execPath;
    const argv = custom ? args : [path.join(import.meta.dirname, scenario + ".mjs"), ...args];
    const env = { ...process.env, ...simulatorEnv(sim) };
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
