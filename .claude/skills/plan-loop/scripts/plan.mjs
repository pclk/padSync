#!/usr/bin/env node
// Works through a plan document (docs/*-plan.md) one step at a time, the way
// docs/developer/12-testing-and-operations.md ("How work is planned") describes.
//
//   node .claude/skills/plan-loop/scripts/plan.mjs status  <plan.md>            steps, state, next
//   node .claude/skills/plan-loop/scripts/plan.mjs claim   <plan.md> [--step 3.2] [--steal]
//   node .claude/skills/plan-loop/scripts/plan.mjs release <plan.md>
//   node .claude/skills/plan-loop/scripts/plan.mjs gate    <plan.md> <step> [--cmd "npm test" ...] [--tick]
//   node .claude/skills/plan-loop/scripts/plan.mjs handoff <plan.md>
//
// Understands the repo's three plan shapes:
//   - "### 3.1 Title" sections, ticked in "- [x] 3.1 …" checklists (course-generation-plan.md)
//   - "3.1 **Title.**" paragraphs, with state in a companion "<name>-progress.md" table (native-app-plan.md)
//   - "**3. Title.**" phase paragraphs (mac-app-plan.md)
// A step is "pending" when its notes say a device, a person or a live model must still check it:
// those go to the owner's list, never back into the loop.

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { emit, git, parseArgs, REPO, run } from "../../_lib/padsync.mjs";
import { parsePlan, summarize } from "./plan-lib.mjs";

// ---------------------------------------------------------------------------------------------
// Parsing (pure, tested).

// ---------------------------------------------------------------------------------------------
// Files, locks.

const progressFor = (plan) => {
  const p = plan.replace(/-plan\.md$/, "-progress.md");
  return p !== plan && existsSync(p) ? p : null;
};

async function lockDir() {
  const r = await git(["rev-parse", "--git-common-dir"]);
  const d = path.resolve(REPO, r.out || ".git", "plan-locks");
  mkdirSync(d, { recursive: true });
  return d;
}
const lockPath = async (plan) => path.join(await lockDir(), `${path.basename(plan, ".md")}.json`);
const STALE_MS = 6 * 3_600_000;
const me = () => process.env.T3CODE_THREAD_ID ?? process.env.CLAUDE_CODE_SESSION_ID ?? `pid-${process.ppid}`;

export function lockState(lock, now = Date.now(), self = me()) {
  if (!lock) return "free";
  if (lock.owner === self) return "mine";
  return now - Date.parse(lock.heartbeat ?? lock.at) > STALE_MS ? "stale" : "held";
}

async function readLock(plan) {
  try { return JSON.parse(readFileSync(await lockPath(plan), "utf8")); } catch { return null; }
}

async function writeLock(plan, step) {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const prev = await readLock(plan);
  const lock = { owner: me(), branch, step: step ?? prev?.step ?? null, at: prev?.owner === me() ? prev.at : new Date().toISOString(), heartbeat: new Date().toISOString(), cwd: process.cwd() };
  writeFileSync(await lockPath(plan), JSON.stringify(lock, null, 1));
  return lock;
}

// ---------------------------------------------------------------------------------------------
// Commands.

const a = parseArgs();
const [cmd, planArg, stepArg] = a._;
if (!cmd || !planArg) {
  console.error("usage: plan.mjs status|claim|release|gate|handoff <plan.md> [step] [--cmd …] [--tick] [--steal]");
  process.exit(2);
}
const plan = path.resolve(REPO, planArg);
if (!existsSync(plan)) { emit({ ok: false, steps: [{ name: "plan", ok: false, detail: `${planArg} not found` }] }); process.exit(1); }
const progress = progressFor(plan);
const load = () => parsePlan(readFileSync(plan, "utf8"), progress ? readFileSync(progress, "utf8") : "");

if (cmd === "status") {
  const parsed = load();
  const sum = summarize(parsed);
  const lock = await readLock(plan);
  emit({
    ok: true,
    plan: path.relative(REPO, plan),
    progressFile: progress && path.relative(REPO, progress),
    ...sum,
    nextStep: sum.next,
    next: sum.next ? [`Step ${sum.next.id}: ${sum.next.title} (line ${sum.next.line})`] : [sum.ownerList.length ? "Only owner checks remain: run handoff" : "Complete: run handoff"],
    lock: lock && { ...lock, state: lockState(lock) },
    steps: a.all ? parsed.steps.map((s) => ({ name: `${s.id} ${s.title}`, ok: s.status === "done" ? true : s.status === "open" ? false : "skipped", detail: s.status })) : [],
  });
} else if (cmd === "claim") {
  const lock = await readLock(plan);
  const state = lockState(lock);
  if (state === "held" && !a.steal) {
    emit({ ok: false, lock, needsUser: [`Another session (${lock.owner} on ${lock.branch}, step ${lock.step ?? "?"}, last active ${lock.heartbeat}) is working this plan. Don't work it in parallel; ask the user, or claim with --steal if they say that session is gone.`] });
  } else {
    const sum = summarize(load());
    const l = await writeLock(plan, a.step ?? sum.next?.id);
    emit({ ok: true, lock: l, previous: state === "stale" ? lock : undefined, next: sum.next ? [`Step ${sum.next.id}: ${sum.next.title} (line ${sum.next.line})`] : ["Nothing open: run handoff."] });
  }
} else if (cmd === "release") {
  const lock = await readLock(plan);
  if (lock && lockState(lock) === "mine") rmSync(await lockPath(plan));
  emit({ ok: true, released: !!lock && lockState(lock) === "mine" });
} else if (cmd === "gate") {
  if (!stepArg) { console.error("gate needs a step id"); process.exit(2); }
  const parsed = load();
  const step = parsed.steps.find((s) => s.id === stepArg);
  if (!step) { emit({ ok: false, steps: [{ name: "find step", ok: false, detail: `no step ${stepArg}` }] }); process.exit(1); }
  const extra = process.argv.flatMap((x, i, all) => (x === "--cmd" ? [all[i + 1]] : []));
  const cmds = extra.length ? extra : step.gate;
  if (!cmds.length) { emit({ ok: false, steps: [{ name: "gate", ok: false, detail: `step ${stepArg} names no commands; pass --cmd "…" (one per check)` }] }); process.exit(1); }
  await writeLock(plan, stepArg);
  const results = [];
  for (const c of cmds) {
    const r = await run("sh", ["-c", c], { timeout: 60 * 60_000 });
    const lines = `${r.stdout}\n${r.stderr}`.trim().split("\n");
    const summary = lines.filter((l) => /(\d+ (passed|failed|tests?|checks?)|Tests?:|✓|✗|FAIL|error|passed|failed)/i.test(l)).slice(-4).join(" / ").slice(0, 300) || lines.slice(-2).join(" / ").slice(0, 300);
    results.push({ cmd: c, code: r.code, ms: r.ms, summary });
  }
  const passed = results.every((r) => r.code === 0);
  const changed = (await git(["diff", "--stat", "HEAD"])).out.split("\n").slice(-1)[0] ?? "";
  const files = (await git(["diff", "--name-only", "HEAD"])).out.split("\n").filter(Boolean);
  const date = new Date().toISOString().slice(0, 10);
  const evidence = [
    `- **${stepArg} gate, ${date}** (${passed ? "passed" : "FAILED"}; ${changed || "no uncommitted changes"}):`,
    ...results.map((r) => `  - \`${r.cmd}\` → exit ${r.code} in ${Math.round(r.ms / 1000)} s${r.summary ? `: ${r.summary.replace(/`/g, "'")}` : ""}`),
    ...(files.length ? [`  - Files: ${files.slice(0, 20).map((f) => `\`${f}\``).join(", ")}${files.length > 20 ? ` and ${files.length - 20} more` : ""}`] : []),
  ].join("\n");
  // Evidence goes in the progress file if there is one, else in an "Evidence log" at the plan's end.
  const target = progress ?? plan;
  let text = readFileSync(target, "utf8");
  if (!/^## Evidence log$/m.test(text)) text = `${text.trimEnd()}\n\n## Evidence log\n\nAppended by \`.claude/skills/plan-loop/scripts/plan.mjs gate\`: the exact commands and their results.\n`;
  text = `${text.trimEnd()}\n\n${evidence}\n`;
  writeFileSync(target, text);
  // Tick the checklist box only when asked and every command passed.
  let ticked = false;
  if (a.tick && passed && step.checkLine) {
    const pl = readFileSync(plan, "utf8").split("\n");
    if (/- \[ \]/.test(pl[step.checkLine - 1])) { pl[step.checkLine - 1] = pl[step.checkLine - 1].replace("- [ ]", "- [x]"); writeFileSync(plan, pl.join("\n")); ticked = true; }
  }
  emit({
    ok: passed,
    step: stepArg,
    results,
    evidenceIn: path.relative(REPO, target),
    ticked,
    steps: results.map((r) => ({ name: r.cmd, ok: r.code === 0, detail: r.summary })),
    next: passed
      ? [step.checkLine && !ticked ? `Tick ${stepArg} (rerun with --tick) and add what changed in its notes` : `Update ${stepArg}'s state and notes${progress ? ` in ${path.basename(progress)}` : ""}`, "Commit the step (code + plan + evidence) before starting the next one"]
      : ["Fix the failing check; don't tick the step or move on"],
  });
} else if (cmd === "handoff") {
  const parsed = load();
  const sum = summarize(parsed);
  const unpushed = (await git(["log", "--oneline", "@{u}..HEAD"])).out;
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const dirty = (await git(["status", "--porcelain"])).out;
  const md = [
    `**${path.basename(plan)}: ${sum.done} of ${sum.total - sum.superseded} steps done${sum.pending ? `, ${sum.pending} waiting on you or a device` : ""}${sum.open ? `, ${sum.open} still open` : ""}.**`,
    "",
    sum.next ? `**Next:** ${sum.next.id} ${sum.next.title}.` : "**Everything that doesn't need you is done.**",
    "",
    `**Branch:** \`${branch}\`${unpushed ? `, ${unpushed.split("\n").length} commits not pushed` : ", nothing unpushed"}${dirty ? `, ${dirty.split("\n").length} uncommitted files` : ""}.`,
    ...(sum.ownerList.length ? ["", "**Needs you:**", ...sum.ownerList.map((o) => `- ${o.id} ${o.title}: ${o.notes.join(" ") || "a device or person check"}`)] : []),
  ].join("\n");
  emit({ ok: true, ...sum, markdown: md });
} else {
  console.error(`unknown command ${cmd}`);
  process.exit(2);
}
