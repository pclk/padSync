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

export async function hostLock(name) {
  mkdirSync(stateDir, { recursive: true });
  const fd = openSync(path.join(stateDir, name + ".lock"), "a", 0o600);
  const waiting = setTimeout(() => console.error(`Waiting for another padSync ${name} run…`), 2000);
  try {
    const child = spawn("/usr/bin/python3", ["-IS", "-c", "import fcntl; fcntl.flock(3, fcntl.LOCK_EX)"], {
      stdio: ["ignore", "ignore", "inherit", fd],
    });
    const [code, signal] = await once(child, "exit");
    if (code !== 0) throw new Error(`Cannot lock ${name} (${signal ?? code})`);
    return () => closeSync(fd);
  } catch (error) {
    closeSync(fd);
    throw error;
  } finally {
    clearTimeout(waiting);
  }
}

// Native checks run a Worker and Chromium too. Share one slot with web suites,
// taking both existing locks in this order for compatibility with older runners.
export async function deviceCheckLock() {
  const { SIMULATOR_ID, PADSYNC_SIMULATOR_LEASE } = process.env;
  if (SIMULATOR_ID && SIMULATOR_ID === PADSYNC_SIMULATOR_LEASE) return () => {};
  if (process.platform !== "darwin") return () => {};
  const releaseSim = await hostLock("simulator");
  try {
    const releaseBrowser = await hostLock("browser-checks");
    return () => { releaseBrowser(); releaseSim(); };
  } catch (error) {
    releaseSim();
    throw error;
  }
}
