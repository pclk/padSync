import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

const rootDir = fileURLToPath(new URL(".", import.meta.url));
const testsDir = path.join(rootDir, "tests");
const alias = { "@": fileURLToPath(new URL("./src", import.meta.url)) };
const maxWorkers = Number(process.env.VITEST_MAX_WORKERS) || Math.min(8, Math.max(4, Math.floor(os.availableParallelism() * 0.5)));

// Subprocess, signal, Playwright, and uv tests run in isolated forked workers.
const FORKS_TESTS = new Set([
  "agent-skills.test.ts",
  "bridge-e2e.test.ts",
  "bridge-extract.test.ts",
  "bridge-harness.test.ts",
  "bughunt-client-bridge-boundaries.test.ts",
  "live-voice.test.ts",
  "markdown-streaming.test.ts",
  "page-callout.test.ts",
  "sol-review.test.ts",
  "two-device-harness.test.ts",
  "verification-limits.test.ts",
  "visual-compiler.test.ts",
  "worker-api-bridge-e2e.test.ts",
]);

const ISOLATED_RE = /\bvi\.(mock|doMock|stubGlobal|stubEnv|resetModules|useFakeTimers)\s*\(|fake-indexeddb|child_process|react-dom\/server|playwright/;
const JSDOM_RE = /@vitest-environment\s+jsdom/;

const forks: string[] = [];
const jsdom: string[] = [];
const nodeIsolated: string[] = [];
const nodeShared: string[] = [];

for (const name of readdirSync(testsDir).filter((f) => f.endsWith(".test.ts")).sort()) {
  const rel = `tests/${name}`;
  if (FORKS_TESTS.has(name)) {
    forks.push(rel);
    continue;
  }
  const src = readFileSync(path.join(testsDir, name), "utf8");
  if (JSDOM_RE.test(src)) jsdom.push(rel);
  else if (ISOLATED_RE.test(src)) nodeIsolated.push(rel);
  else nodeShared.push(rel);
}

export default defineConfig({
  resolve: { alias },
  test: {
    maxWorkers,
    maxConcurrency: 20,
    fsModuleCache: true,
    testTimeout: 20_000,
    projects: [
      {
        resolve: { alias },
        test: {
          name: "node-shared",
          pool: "threads",
          isolate: false,
          environment: "node",
          include: nodeShared,
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "node-isolated",
          pool: "threads",
          isolate: true,
          environment: "node",
          setupFiles: ["tests/setup/router.ts"],
          include: nodeIsolated,
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "jsdom",
          pool: "threads",
          isolate: true,
          environment: "jsdom",
          setupFiles: ["tests/setup/router.ts"],
          include: jsdom,
          testTimeout: 20_000,
        },
      },
      {
        resolve: { alias },
        test: {
          name: "forks",
          pool: "forks",
          isolate: true,
          environment: "node",
          include: forks,
          testTimeout: 20_000,
        },
      },
    ],
  },
});
