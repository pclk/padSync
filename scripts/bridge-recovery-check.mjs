#!/usr/bin/env node
// FT-011 with the real Mac bridge and an authorized model CLI: traceable questions through the
// Worker while a person stops and starts the bridge and puts the Mac to sleep. Each step says what
// to do and waits for Enter. Answers are read back as two separate clients ("Mac" and "iPad"
// requests) and must be identical.
//
//   PADSYNC_URL=https://… PADSYNC_SESSION=… node scripts/bridge-recovery-check.mjs [--agent claude|codex] [--report out.json]
//
// The terminal-result retry (PS-070) and the agent-process cleanup on cancel are also covered
// without a person by tests/worker-api-bridge-e2e.test.ts; lecture clip seeking by Lectern's own
// tests plus the device checklist in docs/accessibility-review-checklist.md.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import readline from "node:readline/promises";

const args = process.argv.slice(2);
const flag = (n, d) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : d);
const base = process.env.PADSYNC_URL?.replace(/\/+$/, "");
const session = process.env.PADSYNC_SESSION;
if (!base || !session) {
  console.error("Set PADSYNC_URL and PADSYNC_SESSION (the padsync_session cookie value of the signed-in account).");
  process.exit(1);
}
const agent = flag("agent", "claude");
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const say = async (text) => { await rl.question(`\n→ ${text}\n  Press Enter when done. `); };
const results = [];
const check = (ok, what, detail = "") => {
  results.push({ ok, what, detail, at: new Date().toISOString() });
  console.log(`${ok ? "✓" : "✗"} ${what}${detail ? ` (${detail})` : ""}`);
};
const api = async (method, path, body) => {
  const res = await fetch(`${base}${path}`, { method, headers: { cookie: `padsync_session=${session}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};
// A 1×1 PNG: the attachment the agent must see.
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const trace = () => `trace-${Date.now().toString(36)}`;
const ask = async (tag, question) => (await api("POST", "/api/jobs", { notebookId: `ft011-${tag}`, sectionId: "s1", agent, question: `[${tag}] ${question}`, context: `FT-011 check ${tag}`, image: PNG })).body.job?.id;
const job = async (id) => (await api("GET", `/api/jobs/${id}`)).body.job ?? {};
const until = async (fn, ok, ms) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (ok(v)) return v; if (Date.now() > end) return v; await new Promise((r) => setTimeout(r, 2000)); } };
const twoClients = async (id) => {
  const [mac, ipad] = [await job(id), await job(id)];
  return { same: mac.output === ipad.output && JSON.stringify(mac.resultFiles ?? []) === JSON.stringify(ipad.resultFiles ?? []), mac, ipad };
};

try {
  console.log(`Worker ${base}, agent ${agent}. First: node bridge/padsync-bridge.ts doctor`);
  try { console.log(execFileSync(process.execPath, ["bridge/padsync-bridge.ts", "doctor"], { encoding: "utf8" })); } catch (e) { console.log(String(e.stdout ?? e)); }

  // 1. Disconnected bridge.
  await say("Stop the bridge (Ctrl-C it, or `launchctl unload` the agent).");
  const t1 = trace();
  const id1 = await ask(t1, "Reply with the words 'bridge was away' and describe the attached image in five words.");
  await new Promise((r) => setTimeout(r, 8000));
  check((await job(id1)).status === "queued", "with the bridge stopped, the question stays queued", t1);
  await say("Start the bridge again (node bridge/padsync-bridge.ts run).");
  const j1 = await until(() => job(id1), (j) => ["done", "error", "cancelled"].includes(j.status), 10 * 60_000);
  const c1 = await twoClients(id1);
  check(j1.status === "done" && c1.same, "the bridge comes back, answers it, and both clients see the same answer and files", `${j1.status}, ${String(j1.output ?? "").slice(0, 80)}`);

  // 2. Real sleep and wake.
  const t2 = trace();
  const id2 = await ask(t2, "Think step by step for a while, then reply 'after the nap'.");
  await say("Put this Mac to sleep now (`pmset sleepnow`, or close the lid) for 30–60 s, then wake it.");
  const j2 = await until(() => job(id2), (j) => ["done", "error", "cancelled"].includes(j.status), 15 * 60_000);
  const c2 = await twoClients(id2);
  check(j2.status === "done" && c2.same && !/after the nap.*after the nap/s.test(j2.output ?? ""), "after sleep and wake the job completes once, with no stale or doubled text", `${j2.status}`);

  // 3. Cancel mid-run.
  const t3 = trace();
  const id3 = await ask(t3, "Write a numbered list of 200 short facts about prime numbers, one per line.");
  await until(() => job(id3), (j) => j.status === "running" && (j.output ?? "").length > 0, 5 * 60_000);
  await api("POST", `/api/jobs/${id3}/cancel`);
  await new Promise((r) => setTimeout(r, 15_000));
  const j3 = await job(id3);
  check(j3.status === "cancelled", "a cancel mid-run stays cancelled (a late finish doesn't overwrite it)", j3.status);
  let leftover = "";
  try { leftover = execFileSync("pgrep", ["-fl", agent === "codex" ? "codex exec" : "claude -p"], { encoding: "utf8" }).trim(); } catch { /* none */ }
  check(!leftover, `no ${agent} process is left running`, leftover.split("\n").slice(0, 3).join("; "));
} finally {
  rl.close();
  const report = flag("report", null);
  if (report) writeFileSync(report, JSON.stringify({ base, agent, results }, null, 1));
  if (results.some((r) => !r.ok)) process.exitCode = 1;
}
