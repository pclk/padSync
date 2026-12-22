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
const suite = suites[process.argv[2]];
if (!suite) throw new Error("Unknown simulator suite");
const sim = await acquireSimulator();
try {
  for (const [scenario, ...args] of suite) {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, scenario + ".mjs"), ...args], {
      stdio: "inherit", env: { ...process.env, ...simulatorEnv(sim) },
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
