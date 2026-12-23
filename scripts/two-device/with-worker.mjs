#!/usr/bin/env node
// Runs any command against a private local Worker with an empty room: BASE holds its address, and it
// stops when the command ends. For your own probes and screenshots; verify.mjs does this by itself.
//
//   node scripts/two-device/with-worker.mjs -- node /tmp/probe.mjs
//   node scripts/two-device/with-worker.mjs -- npm run check:devices -- ink
//
// It serves the last build in out/ and builds only when there is none: run `npm run build` after an edit.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { startWorker } from "../../.claude/skills/verify/scripts/verify.mjs";

const repo = path.resolve(import.meta.dirname, "../..");
const args = process.argv.slice(2);
const [cmd, ...rest] = args[0] === "--" ? args.slice(1) : args;
if (!cmd) {
  console.error("usage: with-worker.mjs -- <command> [args]");
  process.exit(2);
}
const page = path.join(repo, "out/index.html");
if (!existsSync(page) && spawnSync("npm", ["run", "build"], { cwd: repo, stdio: "inherit" }).status !== 0) process.exit(1);
const worker = await startWorker();
if (worker.error) {
  console.error(worker.error);
  process.exit(1);
}
console.error(`Worker at ${worker.base}, serving the build from ${statSync(page).mtime.toLocaleTimeString()}`);
const child = spawn(cmd, rest, { stdio: "inherit", env: { ...process.env, BASE: worker.base } });
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
const code = await new Promise((done) => {
  child.once("error", (e) => { console.error(e.message); done(127); });
  child.once("exit", (c, signal) => done(c ?? (signal ? 1 : 0)));
});
await worker.stop();
process.exit(code);
