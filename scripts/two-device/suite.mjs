// Runs the two-device browser E2E scenarios in-process in parallel against one shared Chromium
// instance and one local Worker, each scenario isolated in its own test-* Durable Object room.
import { AsyncLocalStorage } from "node:async_hooks";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { format } from "node:util";
import { chromium } from "playwright-core";
import { browserLane } from "../host-lock.mjs";
import { BASE as DEFAULT_BASE, chrome, createRoom, makeRoomName } from "./devices.mjs";

const here = path.dirname(new URL(import.meta.url).pathname);

export const ALL_SCENARIOS = [
  "ink",
  "cards-phone",
  "live",
  "check",
  "pipeline-workspace",
  "capture",
  "subagents",
  "resume",
  "cards",
  "handwriting",
  "a11y-workflow",
  "course-offline",
  "course-refresh",
  "problem-sheet",
  "citations",
  "cards-phone-deck",
  "study-questions",
];

const requested = process.argv.slice(2);
for (const name of requested) {
  if (!ALL_SCENARIOS.includes(name)) {
    throw new Error(`Unknown scenario: ${name}. Choose from ${ALL_SCENARIOS.join(", ")}`);
  }
}
const scenarios = requested.length ? requested : ALL_SCENARIOS;
const concurrency = Math.max(1, Number(process.env.PADSYNC_E2E_CONCURRENCY ?? 4) || 4);
const swConcurrency = Math.max(1, Number(process.env.PADSYNC_E2E_SW_CONCURRENCY ?? 2) || 2);

/** Simple async semaphore to bound concurrent operations (e.g. Service Worker installs). */
function semaphore(limit) {
  let active = 0;
  const queue = [];
  return async (fn) => {
    if (active >= limit) await new Promise((resolve) => queue.push(resolve));
    active++;
    try {
      return await fn();
    } finally {
      active--;
      queue.shift()?.();
    }
  };
}

/** Starts scripts/two-device/serve.mjs on an ephemeral port with a temp state dir. */
async function startLocalWorker() {
  const stateDir = mkdtempSync(path.join(os.tmpdir(), "padsync-e2e-worker-"));
  const child = spawn(process.execPath, [path.join(here, "serve.mjs")], {
    env: { ...process.env, PORT: "0", PADSYNC_STATE_DIR: stateDir },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => process.stdout.write(d));
  const msg = await new Promise((resolve, reject) => {
    child.once("message", resolve);
    child.once("exit", (code) => reject(new Error(`serve.mjs exited (${code}): ${stderr}`)));
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill("SIGTERM");
      await new Promise((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL"); resolve(); }, 5_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    rmSync(stateDir, { recursive: true, force: true });
  };
  return { base: msg.base, stop };
}

// Per-scenario log buffering so parallel outputs don't interleave.
const logStore = new AsyncLocalStorage();
const origLog = console.log;
const origErr = console.error;
console.log = (...args) => {
  const buf = logStore.getStore();
  if (buf) buf.push(["out", format(...args)]);
  else origLog(...args);
};
console.error = (...args) => {
  const buf = logStore.getStore();
  if (buf) buf.push(["err", format(...args)]);
  else origErr(...args);
};

const skipLane = process.env.PADSYNC_IN_BROWSER_LANE === "1";
const autoWorker = process.env.PADSYNC_AUTO_WORKER === "1";
const unlock = skipLane ? () => {} : await browserLane(autoWorker ? { base: null } : undefined);
let worker = null;
let browser = null;
const tSuite = Date.now();

try {
  let base = DEFAULT_BASE;
  if (autoWorker) {
    worker = await startLocalWorker();
    base = worker.base;
  }

  browser = await chromium.launch({ executablePath: chrome(), headless: !process.env.HEADED });
  const withOfflineSlot = semaphore(swConcurrency);

  const results = new Array(scenarios.length);
  let nextIdx = 0;

  async function workerLoop() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= scenarios.length) return;
      const name = scenarios[idx];
      const start = Date.now();
      const lines = [];
      let room = null;
      let err = null;
      await logStore.run(lines, async () => {
        try {
          const mod = await import(new URL(`./${name}.mjs`, import.meta.url).href);
          if (typeof mod.run !== "function") {
            throw new Error(`Scenario ${name}.mjs does not export run(room)`);
          }
          room = await createRoom(name, {
            base,
            browser,
            login: makeRoomName(name),
            fastSync: true,
            withOfflineSlot,
          });
          await mod.run(room);
        } catch (e) {
          err = e;
        } finally {
          await room?.close().catch(() => {});
        }
      });
      const ms = Date.now() - start;
      results[idx] = { name, ms, ok: !err, err };
      origLog(`\n${err ? "✗" : "✓"} ${name} (${ms} ms)`);
      for (const [kind, line] of lines) {
        if (kind === "err") origErr(`  ${line}`);
        else origLog(`  ${line}`);
      }
      if (err) origErr(`  ${err.stack ?? err.message ?? err}`);
    }
  }

  origLog(`Running ${scenarios.length} scenario(s) against ${base} (concurrency=${Math.min(concurrency, scenarios.length)}, sw=${swConcurrency})`);
  await Promise.all(Array.from({ length: Math.min(concurrency, scenarios.length) }, () => workerLoop()));

  const wallMs = Date.now() - tSuite;
  const failed = results.filter((r) => !r.ok);
  origLog(`\nSummary (${results.length} scenarios in ${(wallMs / 1000).toFixed(2)} s wall-clock):`);
  for (const r of results) {
    origLog(`  ${r.ok ? "✓" : "✗"} ${r.name.padEnd(20)} ${r.ms} ms`);
  }
  if (failed.length) {
    origErr(`\n${failed.length} failed: ${failed.map((f) => f.name).join(", ")}. Rerun with npm run check:devices -- ${failed.map((f) => f.name).join(" ")}`);
    process.exitCode = 1;
  }
} finally {
  console.log = origLog;
  console.error = origErr;
  try { await browser?.close(); } catch { /* ignore */ }
  try { await worker?.stop(); } catch { /* ignore */ }
  unlock();
}
