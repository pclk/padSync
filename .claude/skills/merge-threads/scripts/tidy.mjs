#!/usr/bin/env node
// Frees disk space held by finished threads: each worktree that built an app keeps ios/build and
// mac/build (1–5 GB each), and nothing removes them when the thread is settled.
//
//   node .claude/skills/merge-threads/scripts/tidy.mjs          # what could go, and how much it frees
//   node .claude/skills/merge-threads/scripts/tidy.mjs --yes    # delete those build folders (ask the user first)
//
// Only build output goes: code, commits and uncommitted files stay, and the next build there starts cold.
// A worktree counts as finished when every T3 thread that uses it is settled or archived and no process is
// running in it. The main checkout is never touched.

import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { emit, git, HOME, parseArgs, REPO, run } from "../../_lib/padsync.mjs";
import { mainCheckout } from "../../_lib/worktree.mjs";

const T3_DB = path.join(HOME, ".t3/userdata/statev2.sqlite");
const BUILDS = ["ios/build", "mac/build"];

/**
 * Worktrees whose builds can go. `threads` are T3's rows { worktreePath, finished }; one with no thread
 * at all is left alone, since nobody has said it's finished. Pure (tested).
 * @param {string[]} worktrees
 * @param {{ worktreePath: string | null, finished: boolean }[]} threads
 * @param {{ main: string, here: string, busy?: string[] }} where
 */
export function finishedWorktrees(worktrees, threads, { main, here, busy = [] }) {
  return worktrees.filter((w) => {
    if (w === main || w === here || busy.some((cwd) => cwd === w || cwd.startsWith(`${w}/`))) return false;
    const mine = threads.filter((t) => t.worktreePath === w);
    return mine.length > 0 && mine.every((t) => t.finished);
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const a = parseArgs();
  if (!existsSync(T3_DB)) { emit({ ok: false, next: [`T3's state isn't at ${T3_DB}`] }); process.exit(1); }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(T3_DB, { readOnly: true });
  const threads = db.prepare("select payload_json from orchestration_v2_projection_threads").all().map((r) => JSON.parse(r.payload_json))
    .map((p) => ({ worktreePath: p.worktreePath ?? null, finished: !!(p.deletedAt || p.archivedAt || (p.settledAt && p.settledOverride !== "active")) }));
  db.close();
  const worktrees = [...(await git(["worktree", "list", "--porcelain"])).out.matchAll(/^worktree (.+)$/gm)].map((m) => m[1]);
  // The working directory of every process: a build or an agent may still be running in one.
  const busy = (await run("lsof", ["-a", "-d", "cwd", "-Fn"], { quiet: true })).stdout.split("\n").filter((l) => l.startsWith("n/")).map((l) => l.slice(1));
  const rows = [];
  for (const w of finishedWorktrees(worktrees, threads, { main: await mainCheckout(), here: REPO, busy })) {
    const dirs = BUILDS.map((b) => path.join(w, b)).filter((d) => existsSync(d));
    if (!dirs.length) continue;
    const du = await run("du", ["-sk", ...dirs], { quiet: true });
    rows.push({ worktree: w, dirs, gb: Math.round(du.stdout.split("\n").reduce((n, l) => n + (Number.parseInt(l, 10) || 0), 0) / 1024 / 1024 * 10) / 10 });
  }
  rows.sort((x, y) => y.gb - x.gb);
  const total = Math.round(rows.reduce((n, r) => n + r.gb, 0));
  if (a.yes) for (const r of rows) for (const d of r.dirs) rmSync(d, { recursive: true, force: true });
  const free = (await run("df", ["-g", HOME], { quiet: true })).stdout.trim().split("\n").pop().split(/\s+/)[3];
  emit({
    steps: [
      ...rows.slice(0, 5).map((r) => ({ name: path.basename(r.worktree), ok: a.yes ? true : "skipped", detail: `${r.gb} GB${a.yes ? " deleted" : ""}` })),
      ...(rows.length > 5 ? [{ name: `${rows.length - 5} more`, ok: a.yes ? true : "skipped", detail: `${Math.round(rows.slice(5).reduce((n, r) => n + r.gb, 0))} GB${a.yes ? " deleted" : ""}` }] : []),
    ],
    worktrees: rows.length, gb: total, freeGb: Number(free),
    next: !a.yes && rows.length ? [`Ask the user first. With their OK: node .claude/skills/merge-threads/scripts/tidy.mjs --yes (frees up to ${total} GB)`] : [],
  });
}
