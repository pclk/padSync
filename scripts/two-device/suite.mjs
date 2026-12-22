// Scenarios share a Worker, so run in order, with independent Node processes and contexts.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { deviceCheckLock } from "../host-lock.mjs";
import { browserServer } from "./devices.mjs";

const all = ["check", "live", "ink", "subagents", "cards", "cards-phone", "cards-phone-deck", "course-offline", "citations", "resume", "capture", "problem-sheet", "study-questions", "handwriting"];
const requested = process.argv.slice(2);
for (const name of requested) if (!all.includes(name)) throw new Error(`Unknown scenario: ${name}. Choose from ${all.join(", ")}`);
const unlock = await deviceCheckLock();
let browser;
try {
  browser = await browserServer();
  for (const name of requested.length ? requested : all) {
    const start = Date.now();
    console.log(`→ ${name}`);
    const child = spawn(process.execPath, [`scripts/two-device/${name}.mjs`], {
      stdio: "inherit", env: { ...process.env, PADSYNC_BROWSER_WS: browser.wsEndpoint() },
    });
    const [code, signal] = await once(child, "exit");
    console.log(`${name}: ${Date.now() - start} ms`);
    if (code !== 0) {
      console.error(`${name} failed (${signal ?? code}). Rerun with npm run check:devices -- ${name}`);
      process.exitCode = code ?? 1;
      break;
    }
  }
} finally {
  try { await browser?.close(); }
  finally { unlock(); }
}
