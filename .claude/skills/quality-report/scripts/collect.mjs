import { spawn } from "node:child_process";
import { closeSync, openSync, readFileSync } from "node:fs";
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
