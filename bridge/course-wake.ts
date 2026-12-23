// The Mac owns the signed-in cookie and job queue. Only wake that app, never
// interpret a path, command, URL or account supplied by a web page.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

export function wakeDue(state: { pending?: boolean; days?: unknown }, now: Date) {
  if (state.pending === true) return true;
  const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()].join("-");
  const time = now.toTimeString().slice(0, 5);
  return (
    Array.isArray(state.days) &&
    state.days.some(
      (d) => typeof d?.time === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(d.time) && d.time <= time && d.last !== today,
    )
  );
}

export function watchCourseWake(log: (message: string) => void) {
  const path = join(homedir(), "Library/Application Support/padSync/course-wake.json");
  let retry = 0;
  async function check(requested = false) {
    if (Date.now() < retry) return;
    const raw = await readFile(path, "utf8").catch(() => null);
    const state = raw ? JSON.parse(raw) : {};
    if (!requested && !wakeDue(state, new Date())) return;
    if (Number.isSafeInteger(state.pid) && state.pid > 0) {
      try {
        process.kill(state.pid, 0);
        return;
      } catch {
        /* app has quit */
      }
    }
    retry = Date.now() + 300000;
    const r = spawnSync("/usr/bin/open", ["-gj", "/Applications/padSync.app", "--args", "-courseWake"], { timeout: 15000 });
    if (r.status !== 0) log("Could not wake padSync for scheduled processing");
  }
  const tick = () => void check().catch((e) => log("Schedule check failed: " + e.message));
  tick();
  setInterval(tick, 60000).unref();
  return () => void check(true).catch(e => log("Course request wake failed: " + e.message));
}
