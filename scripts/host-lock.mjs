// Worktrees (including temporary merge checkouts) share the same per-user lock.
// On macOS lockf in descriptor mode spins at one full core under contention.
// Ask the developer tools' Python for a blocking BSD flock on the inherited fd.
// The lock belongs to the shared open file description, so it outlives Python.
// Closing our descriptor, even on a crash, releases it. Never unlink a queued lock.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const stateDir = path.join(os.homedir(), ".padsync");

// Aborting `signal` leaves the queue at once.
export async function hostLock(name, { signal } = {}) {
  mkdirSync(stateDir, { recursive: true });
  const fd = openSync(path.join(stateDir, name + ".lock"), "a", 0o600);
  const waiting = setTimeout(() => console.error(`Waiting for another padSync ${name} run…`), 2000);
  try {
    const child = spawn("/usr/bin/python3", ["-IS", "-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX)"], {
      stdio: ["ignore", "ignore", "inherit", fd], signal,
    });
    const [code, killed] = await once(child, "exit");
    if (code !== 0) throw new Error(`Cannot lock ${name} (${killed ?? code})`);
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  } finally {
    clearTimeout(waiting);
  }
}

// Two lanes, so a 20-second browser check never waits behind a ten-minute iPad
// run: one batch on the simulator and one in browsers at a time. A batch with
// both keeps the simulator lane for its browser checks. Take only one lane.
// Older runners hold both locks, simulator first, and still exclude both lanes.
function lane(name, options) {
  const { SIMULATOR_ID, PADSYNC_SIMULATOR_LEASE } = process.env;
  if (SIMULATOR_ID && SIMULATOR_ID === PADSYNC_SIMULATOR_LEASE) return () => {};
  if (process.platform !== "darwin") return () => {};
  return hostLock(name, options);
}
export const simulatorLane = async (options) => lane("simulator", options);
export const browserLane = async (options) => lane("browser-checks", options);
