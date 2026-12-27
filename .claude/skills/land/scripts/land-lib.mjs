// The parts of land.mjs that need no network or Xcode: what to check after a merge, and the
// merge-and-push loop itself (tested in tests/land.test.ts against a temporary repository).

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { cap, git } from "../../_lib/padsync.mjs";

const RULES = JSON.parse(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../../verify/verify-rules.json"), "utf8"));

const lines = (s) => s.split("\n").filter(Boolean);
const LOCKFILES = /^(worker\/)?package-lock\.json$/;

/**
 * What a clean merge needs checked. Each side was tested on its own, so only code that both sides
 * changed can break: TypeScript → the typecheck, an app's Swift → that app's build. Pure (tested).
 */
export function checksAfterMerge(ours, theirs, rules = RULES) {
  const both = (test) => ours.some(test) && theirs.some(test);
  const ruled = (check) => {
    const res = rules.rules.filter((r) => r.paths && !r.diff && r.checks.includes(check)).map((r) => new RegExp(r.paths));
    return (f) => res.some((re) => re.test(f));
  };
  return [
    ...(both((f) => /\.m?tsx?$/.test(f)) ? ["typecheck"] : []),
    ...["ios-build", "mac-build"].filter((c) => both(ruled(c))),
  ];
}

/** Uncommitted work, split into tracked changes and new files. `status` is `git status --porcelain`. Pure (tested). */
export function splitStatus(status) {
  const all = lines(status);
  return { tracked: all.filter((l) => !l.startsWith("??")).map((l) => l.slice(3)), untracked: all.filter((l) => l.startsWith("??")).map((l) => l.slice(3)) };
}

/** Whether a failed push only lost a race with another thread's push. Pure (tested). */
export const pushLostRace = (stderr) => /\[(remote )?rejected\]|fetch first|non-fast-forward|cannot lock ref/.test(stderr);

/** Conflicted files, and whether a merge is still open, in one checkout. */
export async function mergeState(repo) {
  const g = (...args) => git(["-C", repo, ...args]);
  const conflicts = lines((await g("diff", "--name-only", "--diff-filter=U")).out);
  const gitDir = path.resolve(repo, (await g("rev-parse", "--git-dir")).out);
  return { conflicts, merging: existsSync(path.join(gitDir, "MERGE_HEAD")) };
}

/**
 * Merges the remote branch into this checkout, checks what both sides changed, and pushes HEAD to it.
 * Starts over when another thread pushes first. Never forces.
 * `check(names, { theirs })` resolves { ok, detail }. `keepConflicts: false` undoes a conflicted merge (a shared checkout).
 * `from` is the remote before the push, `files` what landed.
 * @returns {Promise<{ ok: boolean, steps: any[], from?: string, sha?: string, files?: string[], already?: boolean, broken?: boolean, conflicts?: string[] }>}
 */
export async function landHead({ repo, check, into = "main", remote = "origin", tries = 6, keepConflicts = true, beforePush = (_sha, _files) => undefined }) {
  const g = (...args) => git(["-C", repo, ...args], { timeout: 300_000 });
  const ref = `${remote}/${into}`;
  const steps = [];
  const fail = (name, detail, more = {}) => ({ ok: false, steps: [...steps, { name, ok: false, detail }], ...more });
  const branch = (await g("rev-parse", "--abbrev-ref", "HEAD")).out;

  for (let i = 0; i < tries; i++) {
    const f = await g("fetch", "--quiet", remote, into);
    if (f.code !== 0) return fail("fetch", cap(f.stderr, 300));
    const from = (await g("rev-parse", ref)).out;
    const head = (await g("rev-parse", "HEAD")).out;
    if ((await g("merge-base", "--is-ancestor", head, from)).code === 0) {
      steps.push({ name: "land", ok: "skipped", detail: `${head.slice(0, 8)} is already in ${ref}` });
      return { ok: true, steps, from, sha: head, files: [], already: true };
    }
    if ((await g("merge-base", "--is-ancestor", from, head)).code !== 0) {
      const fork = (await g("merge-base", head, from)).out;
      const changed = async (to) => lines((await g("diff", "--name-only", fork, to)).out);
      const [ours, theirs] = await Promise.all([changed(head), changed(from)]);
      const m = await g("merge", "--no-edit", "-m", `Merge ${into} into ${branch === "HEAD" ? head.slice(0, 8) : branch}`, from);
      if (m.code !== 0) {
        const { conflicts, merging } = await mergeState(repo);
        if (merging && !keepConflicts) await g("merge", "--abort");
        return fail(`merge ${ref}`, conflicts.length ? `conflicts in ${conflicts.join(", ")}` : cap(m.stderr || m.stdout, 400), { conflicts });
      }
      steps.push({ name: `merge ${ref}`, ok: true, detail: `${theirs.length} files from other threads, no conflicts` });
      const names = checksAfterMerge(ours, theirs);
      if (names.length || theirs.some((x) => LOCKFILES.test(x))) {
        const c = await check(names, { theirs });
        if (!c.ok) return fail(`check the merged code (${names.join(", ") || "packages"})`, c.detail, { broken: true });
        if (names.length) steps.push({ name: `check the merged code (${names.join(", ")})`, ok: true, detail: c.detail });
      }
    }
    const sha = (await g("rev-parse", "HEAD")).out;
    const files = lines((await g("diff", "--name-only", `${from}...${sha}`)).out);
    beforePush(sha, files);
    const p = await g("push", remote, `${sha}:refs/heads/${into}`);
    if (p.code !== 0) {
      if (!pushLostRace(p.stderr)) return fail("push", cap(p.stderr, 400));
      steps.push({ name: "push", ok: "skipped", detail: "another thread pushed first; merging again" });
      continue;
    }
    await g("fetch", "--quiet", remote, into);
    if ((await g("merge-base", "--is-ancestor", sha, ref)).code !== 0) return fail("push", `${ref} doesn't contain ${sha.slice(0, 8)} after the push`);
    steps.push({ name: "push", ok: true, detail: `${ref} ${from.slice(0, 8)} → ${sha.slice(0, 8)}, ${files.length} files` });
    return { ok: true, steps, from, sha, files };
  }
  return fail("push", `other threads pushed first ${tries} times in a row; run it again`);
}

/** Moves the shared checkout's branch up to a landed commit, without disturbing edits in it. */
export async function catchUp(checkout, sha, into = "main") {
  const name = "shared checkout";
  const on = (await git(["-C", checkout, "rev-parse", "--abbrev-ref", "HEAD"])).out;
  if (on !== into) return { name, ok: "skipped", detail: `${checkout} is on ${on}` };
  const m = await git(["-C", checkout, "merge", "--ff-only", sha], { timeout: 120_000 });
  return m.code === 0
    ? { name, ok: true, detail: `${into} in ${checkout} has ${sha.slice(0, 8)}` }
    : { name, ok: "skipped", detail: `${checkout} stays behind: ${cap(m.stderr.trim(), 300)}` };
}
