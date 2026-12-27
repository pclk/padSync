#!/usr/bin/env node
// Takes this checkout's finished work to main and ships it: commit, merge origin/main, check what both
// sides changed, push, bring the shared checkout up to date, then deploy and install what changed.
//
//   node .claude/skills/land/scripts/land.mjs --commit "<message>" [--add new1,new2]
//   node .claude/skills/land/scripts/land.mjs                      # already committed, or a conflict was just resolved
//   options: --ship auto|none|mac,ipad   what to ship after the push (default auto: what the landed files need)
//            --leave-untracked           land although there are new files that aren't committed
//            --force-bridge              passed on to ship.mjs
//            --dry-run                   what would land, merge and ship; changes nothing
//
// Last line is JSON: { ok, sha, landed, targets, conflicts?, steps, needsUser, next }.

import path from "node:path";
import { cap, emit, git, parseArgs, REPO, run } from "../../_lib/padsync.mjs";
import { mainCheckout, setupWorktree } from "../../_lib/worktree.mjs";
import { targetsFor } from "../../ship/scripts/ship-lib.mjs";
import { catchUp, landHead, mergeState, splitStatus } from "./land-lib.mjs";

const SKILLS = path.resolve(import.meta.dirname, "../..");
const LAND = "node .claude/skills/land/scripts/land.mjs";
const a = parseArgs(process.argv.slice(2), ["add"]);
const steps = [];
const stop = (r) => { emit({ ok: false, ...r, steps: [...steps, ...(r.steps ?? [])] }); process.exit(1); };
const lastJson = (r) => { try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return null; } };

if (a.commit === true || a.add === true || a.ship === true) {
  console.error(`usage: ${LAND} [--commit "<message>"] [--add a,b] [--ship auto|none|<targets>] [--leave-untracked] [--force-bridge] [--dry-run]`);
  process.exit(2);
}

const main = await mainCheckout();
// Other sessions edit files in the main checkout, so there only the files named with --add are ours.
const shared = path.resolve(main) === path.resolve(REPO);
const added = String(a.add ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const chosen = (files) => (a.ship === undefined || a.ship === "auto" ? targetsFor(files) : a.ship === "none" ? [] : String(a.ship).split(",").map((s) => s.trim()).filter(Boolean));

if (a["dry-run"]) {
  await git(["fetch", "--quiet", "origin", "main"]);
  const status = splitStatus((await git(["status", "--porcelain"])).stdout);
  const committed = (await git(["diff", "--name-only", "origin/main...HEAD"])).out.split("\n").filter(Boolean);
  const files = [...new Set([...committed, ...(shared ? [] : [...status.tracked, ...(a["leave-untracked"] ? [] : status.untracked)]), ...added])];
  const t = await git(["merge-tree", "--write-tree", "--name-only", "--no-messages", "origin/main", "HEAD"]);
  emit({ dryRun: true, files, uncommitted: status, conflicts: t.code === 1 ? t.out.split("\n").slice(1).filter(Boolean) : [], targets: chosen(files) });
  process.exit(0);
}

// 1. Commit.
const open = await mergeState(REPO);
if (open.conflicts.length) {
  stop({ conflicts: open.conflicts, steps: [{ name: "merge origin/main", ok: false, detail: `still conflicted: ${open.conflicts.join(", ")}` }], next: [`Resolve them keeping both sides' intent, git add them, then: ${LAND}`] });
}
if (open.merging) {
  const c = await git(["commit", "--no-edit"]);
  if (c.code !== 0) stop({ steps: [{ name: "commit the merge", ok: false, detail: cap(c.stderr || c.stdout, 300) }] });
  steps.push({ name: "commit the merge", ok: true });
}
if (a.commit) {
  if (shared && !added.length) stop({ next: [`This is the shared checkout, where other sessions have edits too: name your files with --add a,b`] });
  const stage = [...(shared ? [] : [["add", "-u"]]), ...(added.length ? [["add", "--", ...added]] : [])];
  for (const s of stage) {
    const r = await git(s);
    if (r.code !== 0) stop({ steps: [{ name: `git ${s.join(" ")}`, ok: false, detail: cap(r.stderr, 300) }] });
  }
  if ((await git(["diff", "--cached", "--quiet"])).code !== 0) {
    const c = await git(["commit", "-m", String(a.commit), ...(shared ? ["--", ...added] : [])]);
    steps.push({ name: "commit", ok: c.code === 0, detail: c.code === 0 ? (await git(["log", "-1", "--format=%h %s"])).out : cap(c.stderr || c.stdout, 300) });
    if (c.code !== 0) stop({});
  } else steps.push({ name: "commit", ok: "skipped", detail: "nothing to commit" });
}
const left = splitStatus((await git(["status", "--porcelain"])).stdout);
const leftNew = a["leave-untracked"] ? [] : left.untracked;
if (left.tracked.length || leftNew.length) {
  const detail = `not committed: ${[...left.tracked, ...leftNew].slice(0, 20).join(", ")}`;
  if (shared) steps.push({ name: "other edits", ok: "skipped", detail: `${detail} (left alone)` });
  else {
    stop({
      steps: [{ name: "everything committed", ok: false, detail }],
      next: [`${LAND} --commit "<message>"${leftNew.length ? ` --add ${leftNew.join(",")}` : ""}`, ...(leftNew.length ? ["…or --leave-untracked if those files aren't part of this work"] : [])],
    });
  }
}

// 2. Merge, check, push.
async function check(names) {
  const s = await setupWorktree({ repo: REPO });
  if (!s.ok) return { ok: false, detail: s.steps.filter((x) => x.ok === false).map((x) => `${x.name}: ${x.detail}`).join(" | ") };
  const took = [];
  for (const name of names) {
    const r = name === "typecheck"
      ? await run("npm", ["run", "typecheck"], { timeout: 10 * 60_000 })
      : await run(process.execPath, [path.join(SKILLS, "verify/scripts/verify.mjs"), "--run", "--only", name, "--json-only"], { timeout: 60 * 60_000 });
    if (r.code !== 0) {
      const failed = lastJson(r)?.steps?.filter((x) => x.ok === false).map((x) => x.detail).join(" | ");
      return { ok: false, detail: `${name}: ${cap(failed || `${r.stdout}\n${r.stderr}`.trim(), 2500)}` };
    }
    took.push(`${name} ${Math.round(r.ms / 1000)} s`);
  }
  return { ok: true, detail: took.join(", ") };
}
// Save the exact release plan before the network call. Recovery checks reachability
// on main, so a lost push race or an interrupted push cannot authorize a release.
const checkpoint = async () => {
  if (shared || !process.env.T3CODE_THREAD_ID) return;
  const { releaseJournal } = await import("../../quality-report/scripts/recovery.mjs");
  return releaseJournal(REPO, process.env.T3CODE_THREAD_ID);
};
const journal = await checkpoint();
const landed = await landHead({
  repo: REPO, check, keepConflicts: !shared,
  beforePush: (sha, files) => journal?.prepare(sha, chosen(files)),
});
steps.push(...landed.steps);
if (!landed.ok) {
  const next = landed.conflicts?.length
    ? [shared ? "Undone, because others work in this checkout. Land from a worktree instead." : `Resolve ${landed.conflicts.length} files here keeping both sides' intent (git log -p HEAD..origin/main -- <file> shows theirs), git add them, rerun the tests for those files only, then: ${LAND}`]
    : landed.broken ? [`Fix the merged code, then: ${LAND} --commit "<message>"`] : [];
  emit({ ok: false, steps, conflicts: landed.conflicts, next });
  process.exit(1);
}
if (!shared && !landed.already) steps.push(await catchUp(main, landed.sha));

// 3. Ship.
const targets = chosen(landed.files);
let shipped = null;
if (targets.length) {
  const args = ["--targets", targets.join(","), "--config", "Release", ...(landed.already ? [] : ["--since", landed.from]), ...(a["force-bridge"] ? ["--force-bridge"] : [])];
  const r = await run(process.execPath, [path.join(SKILLS, "ship/scripts/ship.mjs"), ...args, "--json-only"], { timeout: 100 * 60_000 });
  shipped = lastJson(r) ?? { ok: false, steps: [{ name: "ship", ok: false, detail: cap(r.stderr || r.stdout, 600) }] };
  if (!shipped.ok) shipped.next = [...(shipped.next ?? []), `Landed; only shipping failed. Again: node .claude/skills/ship/scripts/ship.mjs ${args.join(" ")}`];
} else steps.push({ name: "ship", ok: "skipped", detail: a.ship === "none" ? "--ship none" : "nothing that runs changed" });
if (!landed.already) journal?.finish(landed.sha, shipped);

emit({
  ok: shipped?.ok ?? true, sha: landed.sha.slice(0, 8), landed: landed.files.length, targets: shipped?.targets ?? {},
  steps: [...steps, ...(shipped?.steps ?? [])], needsUser: shipped?.needsUser ?? [], next: shipped?.next ?? [],
});
