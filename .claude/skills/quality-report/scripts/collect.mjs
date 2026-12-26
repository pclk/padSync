import { spawn } from "node:child_process";
import { existsSync, renameSync, closeSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const read = (file) => JSON.parse(readFileSync(file, "utf8"));
export const verify = (check) => ["node", ".claude/skills/verify/scripts/verify.mjs", "--run", "--only", check];
export const probe = (...args) => ["node", "scripts/two-device/with-worker.mjs", "--", "node", ...args];
export async function command(dir, name, [bin, ...args], env = {}) {
  const log = join(dir, name + ".log");
  const fd = openSync(log, "w", 0o600);
  try {
    const code = await new Promise((done, fail) => {
      const child = spawn(bin, args, { stdio: ["ignore", fd, fd], env: { ...process.env, ...env } });
      child.once("error", fail);
      child.once("exit", (c, s) => done(s ?? c));
    });
    if (code !== 0) throw Error(name + " exited " + code + " · " + log);
    if (args[0]?.startsWith(".claude/skills/")) {
      const last = readFileSync(log, "utf8").trim().split("\n").at(-1);
      if (last.startsWith("{") && JSON.parse(last).ok === false) throw Error(name + " failed · " + log);
    }
    return log;
  } finally {
    closeSync(fd);
  }
}

// Only retry known local setup failures, once, with a fresh private room/port.
// Never retry provider calls, assertions, generic navigation timeouts or builds.
export function transientSetup(log) {
  return (
    !/AssertionError|expect\(|\bHTTP 5\d\d\b/i.test(log) &&
    /EADDRINUSE|ECONNREFUSED (?:localhost|127\.0\.0\.1|\[?::1\]?):\d+|chrome-error:\/\/chromewebdata\/|Failed to boot the Simulator|CoreSimulatorService connection became invalid/i.test(
      log,
    )
  );
}
export async function recoverSetup(dir, label, recoveries, attempt, reset = () => {}) {
  try {
    await attempt(label);
  } catch (error) {
    const file = join(dir, label + ".log");
    if (!existsSync(file) || !transientSetup(readFileSync(file, "utf8"))) throw error;
    const initial = label + "-setup.log";
    renameSync(file, join(dir, initial));
    reset();
    const recovery = { label, initial, recovered: false };
    recoveries.push(recovery);
    await attempt(label);
    recovery.recovered = true;
  }
}
