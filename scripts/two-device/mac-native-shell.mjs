// Compatibility entry point. The standard check now exercises both shells in one process.
import { startWorker } from "../../.claude/skills/verify/scripts/verify.mjs";

const worker = process.env.BASE ? null : await startWorker();
if (worker?.error) throw new Error(worker.error);
if (worker) process.env.BASE = worker.base;
try {
  await import("./mac-app.mjs");
} finally {
  await worker?.stop();
}
