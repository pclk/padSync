#!/usr/bin/env node
// Merges the work of T3 threads (their branches and worktrees) into main, in a temporary worktree so
// the shared checkout (where other sessions may be working) is never touched.
//
//   node .claude/skills/merge-threads/scripts/merge-threads.mjs plan  <threadId|branch> …   # what each holds, what's uncommitted
//   node .claude/skills/merge-threads/scripts/merge-threads.mjs merge <threadId|branch> … [--into main] [--verify]
//   node .claude/skills/merge-threads/scripts/merge-threads.mjs continue <worktree> [--verify]   # after resolving a conflict
//   node .claude/skills/merge-threads/scripts/merge-threads.mjs finish <worktree>                # fast-forward main, remove the temp worktree
//   node .claude/skills/merge-threads/scripts/merge-threads.mjs branches [--cleanup --yes]       # every branch: merged or not; delete the merged ones
//
// Thread ids (full or a prefix of 8+) are looked up in T3's local state (read-only). Never pushes:
// shipping is the ship skill's job. To land the thread you are in, use the land skill instead.

import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { emit, git, HOME, parseArgs, REPO, run } from "../../_lib/padsync.mjs";
import { setupWorktree } from "../../_lib/worktree.mjs";
import { catchUp } from "../../land/scripts/land-lib.mjs";

const T3_DB = path.join(HOME, ".t3/userdata/statev2.sqlite");

/** Thread id (or prefix) → { threadId, title, branch, worktreePath } from T3's state, read-only. */
async function lookupThread(id) {
  if (!existsSync(T3_DB)) return null;
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(T3_DB, { readOnly: true });
  try {
    const row = db.prepare("select thread_id, title, payload_json from orchestration_v2_projection_threads where (thread_id = ? or thread_id like ?) and deleted_at is null order by updated_at desc limit 1").get(id, `%${id}%`);
    if (!row) return null;
    const p = JSON.parse(row.payload_json);
    return { threadId: row.thread_id.split(":").pop(), title: row.title, branch: p.branch ?? null, worktreePath: p.worktreePath ?? null };
  } finally {
    db.close();
  }
}

/** What one input refers to: a thread (with its branch/worktree) or a plain branch. */
async function resolve(input, into) {
  const isBranch = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${input}`])).code === 0;
  const t = !isBranch && /^[0-9a-f-]{8,}$/i.test(input) ? await lookupThread(input) : null;
  const branch = isBranch ? input : t?.branch ?? null;
  const worktree = t?.worktreePath ?? (branch ? (await git(["worktree", "list", "--porcelain"])).out.split("\n\n").map((b) => ({ p: /^worktree (.+)$/m.exec(b)?.[1], b: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] })).find((w) => w.b === branch)?.p ?? null : null);
  const r = { input, title: t?.title ?? null, threadId: t?.threadId ?? null, branch, worktree };
  if (!branch) {
    r.problem = t ? "this thread worked in the project root (no branch of its own): its commits are already on whatever branch that checkout was on" : "neither a branch nor a known thread id";
    return r;
  }
  r.ahead = (await git(["log", "--oneline", `${into}..${branch}`])).out.split("\n").filter(Boolean);
  // Commits whose changes are already in main under another hash (squash or cherry-pick) show as "-".
  r.unmergedPatches = (await git(["cherry", into, branch])).out.split("\n").filter((l) => l.startsWith("+")).length;
  if (worktree && existsSync(worktree)) r.uncommitted = (await git(["-C", worktree, "status", "--porcelain"])).out.split("\n").filter(Boolean);
  return r;
}

const INTO = () => String(parseArgs().into ?? "main");

async function checkedOutAt(branch) {
  const blocks = (await git(["worktree", "list", "--porcelain"])).out.split("\n\n");
  return blocks.map((b) => ({ p: /^worktree (.+)$/m.exec(b)?.[1], b: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] })).find((w) => w.b === branch)?.p ?? null;
}

async function verifyIn(wt, base) {
  const s = await setupWorktree({ repo: wt });
  if (!s.ok) return s;
  const r = await run(process.execPath, [path.join(REPO, ".claude/skills/verify/scripts/verify.mjs"), "--run", "--base", base, "--json-only"], { cwd: wt, env: { PADSYNC_REPO: wt }, timeout: 60 * 60_000 });
  try { return JSON.parse(r.stdout.trim().split("\n").pop()); } catch { return { ok: false, steps: [{ name: "verify", ok: false, detail: r.stderr.slice(-500) }] }; }
}

async function mergeAll(wt, queue, state) {
  const steps = [];
  for (const item of queue) {
    const msg = `Merge ${item.branch}${item.title ? `: ${item.title}` : ""}`;
    const m = await git(["-C", wt, "merge", "--no-ff", "-m", msg, item.branch], { timeout: 300_000 });
    if (m.code !== 0) {
      const conflicts = (await git(["-C", wt, "diff", "--name-only", "--diff-filter=U"])).out.split("\n").filter(Boolean);
      state.pending = queue.slice(queue.indexOf(item) + 1).map((x) => x.input);
      state.conflict = { branch: item.branch, files: conflicts };
      writeFileSync(path.join(wt, ".git-merge-threads.json"), JSON.stringify(state, null, 1));
      steps.push({ name: `merge ${item.branch}`, ok: false, detail: conflicts.length ? `conflicts in ${conflicts.length} files: ${conflicts.slice(0, 10).join(", ")}` : m.stderr.slice(0, 300) });
      return { steps, stopped: true, conflicts };
    }
    steps.push({ name: `merge ${item.branch}`, ok: true, detail: `${item.ahead?.length ?? "?"} commits` });
  }
  state.pending = [];
  state.conflict = null;
  writeFileSync(path.join(wt, ".git-merge-threads.json"), JSON.stringify(state, null, 1));
  return { steps, stopped: false };
}

const a = parseArgs();
const [cmd, ...rest] = a._;
const into = INTO();

// A stale local main makes every branch look unmerged: bring it up to origin when it is strictly behind.
// If a checkout has it open (the shared one always does), merge onto origin's instead; finish moves both.
const syncSteps = [];
let base = into;
if (["plan", "merge", "branches"].includes(cmd)) {
  await git(["fetch", "origin", into, "--quiet"], { timeout: 60_000 });
  const local = (await git(["rev-parse", into])).out;
  const rr = await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${into}`]);
  const remote = rr.code === 0 ? rr.out : "";
  if (remote && local !== remote) {
    const behind = (await git(["merge-base", "--is-ancestor", local, remote])).code === 0;
    if (behind && !(await checkedOutAt(into))) {
      const u = await git(["update-ref", `refs/heads/${into}`, remote, local]);
      syncSteps.push({ name: `${into} → origin/${into}`, ok: u.code === 0, detail: `fast-forwarded ${local.slice(0, 8)} → ${remote.slice(0, 8)}` });
    } else if (behind) base = `origin/${into}`;
    else syncSteps.push({ name: `${into} vs origin/${into}`, ok: "skipped", detail: `local ${into} has commits origin lacks (${local.slice(0, 8)} vs ${remote.slice(0, 8)}): merging onto local ${into}` });
  }
}
const _emit = emit;
const emitAll = (r) => _emit({ ...r, steps: [...syncSteps, ...(r.steps ?? [])] });

if (cmd === "plan" || cmd === "merge") {
  const items = [];
  for (const x of rest) items.push(await resolve(x, base));
  const usable = items.filter((i) => i.branch && !i.problem);
  const blocked = items.filter((i) => i.uncommitted?.length);
  if (cmd === "plan" || blocked.length || !usable.length) {
    emitAll({
      ok: !blocked.length && usable.length > 0,
      into,
      items: items.map((i) => ({ input: i.input, title: i.title, branch: i.branch, worktree: i.worktree, commitsAhead: i.ahead?.length ?? 0, newPatches: i.unmergedPatches, uncommitted: i.uncommitted?.length ?? 0, problem: i.problem })),
      needsUser: [
        ...blocked.map((i) => `${i.branch} has ${i.uncommitted.length} uncommitted files in ${i.worktree}. Commit them there first (or ask the thread to), then merge.`),
        ...items.filter((i) => i.problem).map((i) => `${i.input}: ${i.problem}.`),
      ],
      next: cmd === "plan" && usable.length && !blocked.length ? [`node .claude/skills/merge-threads/scripts/merge-threads.mjs merge ${rest.join(" ")}`] : [],
    });
    process.exit(0);
  }
  const wt = mkdtempSync(path.join(os.tmpdir(), "padsync-merge-"));
  const add = await git(["worktree", "add", "--detach", wt, base]);
  if (add.code !== 0) { emitAll({ ok: false, steps: [{ name: "temp worktree", ok: false, detail: add.stderr }] }); process.exit(1); }
  const queue = usable.filter((i) => i.ahead.length);
  const state = { into, base: (await git(["rev-parse", base])).out, merged: queue.map((q) => q.branch), items: queue };
  const res = await mergeAll(wt, queue, state);
  const steps = [{ name: "temp worktree", ok: true, detail: wt }, ...res.steps, ...usable.filter((i) => !i.ahead.length).map((i) => ({ name: `merge ${i.branch}`, ok: "skipped", detail: "already in main" }))];
  if (res.stopped) {
    emitAll({ ok: false, worktree: wt, conflicts: res.conflicts, steps, next: [`Resolve the conflicts in ${wt} keeping both sides' intent (git -C ${wt} diff), git -C ${wt} add <files> && git -C ${wt} commit --no-edit, then: node .claude/skills/merge-threads/scripts/merge-threads.mjs continue ${wt} --verify`] });
    process.exit(1);
  }
  const v = a.verify ? await verifyIn(wt, state.base) : null;
  if (v) steps.push({ name: "quick checks in the merged tree", ok: v.ok, detail: (v.steps ?? []).filter((s) => s.ok === false).map((s) => `${s.name}: ${s.detail}`).join(" | ") || "passed" });
  emitAll({ ok: !v || v.ok, worktree: wt, steps, next: [!v || v.ok ? `node .claude/skills/merge-threads/scripts/merge-threads.mjs finish ${wt}` : `Fix in ${wt}, commit, then continue ${wt} --verify`] });
} else if (cmd === "continue") {
  const wt = path.resolve(rest[0] ?? "");
  const stateFile = path.join(wt, ".git-merge-threads.json");
  if (!existsSync(stateFile)) { emitAll({ ok: false, needsUser: [`${wt} isn't a merge-threads worktree`] }); process.exit(1); }
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  if ((await git(["-C", wt, "diff", "--name-only", "--diff-filter=U"])).out) { emitAll({ ok: false, needsUser: ["Conflicts are still unresolved in " + wt] }); process.exit(1); }
  if (existsSync(path.join((await git(["-C", wt, "rev-parse", "--git-dir"])).out, "MERGE_HEAD"))) { emitAll({ ok: false, needsUser: [`Commit the resolution first: git -C ${wt} commit --no-edit`] }); process.exit(1); }
  const queue = state.items.filter((i) => state.pending.includes(i.input));
  const res = await mergeAll(wt, queue, state);
  if (res.stopped) { emitAll({ ok: false, worktree: wt, conflicts: res.conflicts, steps: res.steps, next: [`Resolve in ${wt}, commit, then continue again`] }); process.exit(1); }
  const v = a.verify ? await verifyIn(wt, state.base) : null;
  if (v) res.steps.push({ name: "quick checks in the merged tree", ok: v.ok, detail: (v.steps ?? []).filter((s) => s.ok === false).map((s) => `${s.name}: ${s.detail}`).join(" | ") || "passed" });
  emitAll({ ok: !v || v.ok, worktree: wt, steps: res.steps, next: [`node .claude/skills/merge-threads/scripts/merge-threads.mjs finish ${wt}`] });
} else if (cmd === "finish") {
  const wt = path.resolve(rest[0] ?? "");
  const stateFile = path.join(wt, ".git-merge-threads.json");
  if (!existsSync(stateFile)) { emitAll({ ok: false, needsUser: [`${wt} isn't a merge-threads worktree`] }); process.exit(1); }
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  if (state.pending?.length || state.conflict) { emitAll({ ok: false, needsUser: ["Merges are still pending; run continue first"] }); process.exit(1); }
  const head = (await git(["-C", wt, "rev-parse", "HEAD"])).out;
  const now = (await git(["rev-parse", state.into])).out;
  // Only a fast-forward: if main moved meanwhile, merge it into the temp worktree first.
  if ((await git(["merge-base", "--is-ancestor", now, head])).code !== 0) {
    emitAll({ ok: false, needsUser: [`${state.into} moved since the merge started (${now.slice(0, 8)}). Run: git -C ${wt} merge ${state.into}, resolve, then finish again.`] });
    process.exit(1);
  }
  // Where a checkout has main open, moving the ref alone would show its files as changed: fast-forward it there.
  const open = await checkedOutAt(state.into);
  const moved = open ? await catchUp(open, head, state.into) : null;
  const upd = moved ? { code: moved.ok === true ? 0 : 1 } : await git(["update-ref", `refs/heads/${state.into}`, head, now]);
  const rm = upd.code === 0 ? await git(["worktree", "remove", "--force", wt]) : { code: 1 };
  emitAll({ ok: upd.code === 0, steps: [{ name: `fast-forward ${state.into}`, ok: upd.code === 0, detail: moved && upd.code !== 0 ? moved.detail : `${now.slice(0, 8)} → ${head.slice(0, 8)}` }, { name: "remove temp worktree", ok: upd.code === 0 ? rm.code === 0 : "skipped", detail: upd.code === 0 ? "" : `kept at ${wt}` }], merged: state.merged, next: upd.code === 0 ? [`When the user asked to deploy: node ${path.join(open ?? REPO, ".claude/skills/ship/scripts/ship.mjs")} --targets auto   (pushes ${state.into}); then: merge-threads.mjs branches --cleanup`] : [] });
} else if (cmd === "branches") {
  const branches = (await git(["for-each-ref", "--format=%(refname:short)", "refs/heads"])).out.split("\n").filter((b) => b && b !== into);
  const wts = (await git(["worktree", "list", "--porcelain"])).out.split("\n\n").map((b) => ({ p: /^worktree (.+)$/m.exec(b)?.[1], b: /^branch refs\/heads\/(.+)$/m.exec(b)?.[1] }));
  const currentBranch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).out;
  const rows = new Array(branches.length);
  let nextIdx = 0;
  const concurrency = Math.min(8, branches.length);
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (nextIdx < branches.length) {
      const idx = nextIdx++;
      const b = branches[idx];
      const wt = wts.find((w) => w.b === b)?.p ?? null;
      const [patchesRes, dirtyRes] = await Promise.all([
        git(["cherry", into, b]),
        wt && existsSync(wt) ? git(["-C", wt, "status", "--porcelain"]) : Promise.resolve({ out: "" }),
      ]);
      const unmerged = patchesRes.out.split("\n").filter((l) => l.startsWith("+")).length;
      const dirty = dirtyRes.out ? dirtyRes.out.split("\n").filter(Boolean).length : 0;
      const current = currentBranch === b;
      rows[idx] = { branch: b, unmergedCommits: unmerged, worktree: wt, uncommitted: dirty, current, safeToDelete: unmerged === 0 && dirty === 0 && !current && !(wt === REPO) };
    }
  }));
  const steps = [];
  if (a.cleanup && a.yes) {
    for (const r of rows.filter((x) => x.safeToDelete)) {
      if (r.worktree) await git(["worktree", "remove", r.worktree]);
      const d = await git(["branch", "-D", r.branch]);
      steps.push({ name: `delete ${r.branch}`, ok: d.code === 0, detail: r.worktree ? `and its worktree ${r.worktree}` : "" });
    }
  }
  emitAll({
    ok: true,
    into,
    merged: rows.filter((r) => r.safeToDelete).map((r) => r.branch),
    unmerged: rows.filter((r) => r.unmergedCommits > 0).map((r) => ({ branch: r.branch, commits: r.unmergedCommits, worktree: r.worktree })),
    dirty: rows.filter((r) => r.uncommitted > 0).map((r) => ({ branch: r.branch, uncommitted: r.uncommitted, worktree: r.worktree })),
    steps,
    next: a.cleanup && !a.yes ? ["Show the user the `merged` list; with their OK rerun with --cleanup --yes (deletes only branches whose every change is already in main and whose worktree is clean)"] : [],
  });
} else {
  console.error("usage: merge-threads.mjs plan|merge|continue|finish|branches …");
  process.exit(2);
}
