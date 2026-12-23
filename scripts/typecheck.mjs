#!/usr/bin/env node
// Runs all 4 TypeScript project checks in parallel (with incremental buildinfo cached in
// node_modules/.cache and seeded across worktrees via ~/.padsync/cache/tsbuildinfo).
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, renameSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const repo = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const cacheDir = path.join(repo, "node_modules/.cache/tsbuildinfo");
const sharedDir = path.join(os.homedir(), ".padsync/cache/tsbuildinfo");
mkdirSync(cacheDir, { recursive: true });
const tsc = path.join(repo, "node_modules/.bin/tsc");

const projects = [
  { name: "web", args: ["--noEmit", "--tsBuildInfoFile", path.join(cacheDir, "web.tsbuildinfo")] },
  { name: "bridge", args: ["--noEmit", "-p", "bridge", "--tsBuildInfoFile", path.join(cacheDir, "bridge.tsbuildinfo")] },
  { name: "worker", args: ["--noEmit", "-p", "worker", "--tsBuildInfoFile", path.join(cacheDir, "worker.tsbuildinfo")] },
  { name: "worker-tests", args: ["--noEmit", "-p", "tests/tsconfig.worker.json", "--tsBuildInfoFile", path.join(cacheDir, "worker-tests.tsbuildinfo")] },
];

// All four .tsbuildinfo files use relative paths only, so seeding a fresh worktree is safe.
for (const { name } of projects) {
  const local = path.join(cacheDir, `${name}.tsbuildinfo`);
  const shared = path.join(sharedDir, `${name}.tsbuildinfo`);
  if (!existsSync(local) && existsSync(shared)) {
    try { copyFileSync(shared, local); } catch { /* fall back to cold check */ }
  }
}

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

try {
  mkdirSync(sharedDir, { recursive: true });
  for (const { name } of projects) {
    const local = path.join(cacheDir, `${name}.tsbuildinfo`);
    if (!existsSync(local)) continue;
    const tmp = path.join(sharedDir, `${name}.tsbuildinfo.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
    copyFileSync(local, tmp);
    renameSync(tmp, path.join(sharedDir, `${name}.tsbuildinfo`));
  }
} catch {
  // Non-fatal if HOME cache isn't writable.
}
