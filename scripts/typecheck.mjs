#!/usr/bin/env node
// Runs all 4 TypeScript project checks in parallel (with incremental buildinfo cached in node_modules/.cache).
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cacheDir = path.join(repo, "node_modules/.cache/tsbuildinfo");
mkdirSync(cacheDir, { recursive: true });
const tsc = path.join(repo, "node_modules/.bin/tsc");

const projects = [
  { name: "web", args: ["--noEmit", "--tsBuildInfoFile", path.join(cacheDir, "web.tsbuildinfo")] },
  { name: "bridge", args: ["--noEmit", "-p", "bridge", "--tsBuildInfoFile", path.join(cacheDir, "bridge.tsbuildinfo")] },
  { name: "worker", args: ["--noEmit", "-p", "worker", "--tsBuildInfoFile", path.join(cacheDir, "worker.tsbuildinfo")] },
  { name: "worker-tests", args: ["--noEmit", "-p", "tests/tsconfig.worker.json", "--tsBuildInfoFile", path.join(cacheDir, "worker-tests.tsbuildinfo")] },
];

const results = await Promise.all(
  projects.map(
    ({ name, args }) =>
      new Promise((resolve) => {
        const proc = spawn(tsc, args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        proc.stdout.on("data", (d) => { out += d; });
        proc.stderr.on("data", (d) => { out += d; });
        proc.on("close", (code) => resolve({ name, code: code ?? 1, out }));
      }),
  ),
);

let failed = false;
for (const r of results) {
  if (r.code !== 0) {
    failed = true;
    process.stderr.write(`\n[typecheck:${r.name}]\n${r.out}`);
  }
}
if (failed) process.exit(1);
