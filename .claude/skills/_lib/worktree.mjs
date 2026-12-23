// Makes a fresh worktree ready to build, test and ship. A new one has no node_modules, no local test
// secrets and no signing team, so each thread used to find that out from a failed build and fix it by
// hand. Used by scripts/setup-worktree.mjs, land.mjs and the ship scripts. Safe to run again.

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import { git, REPO, run } from "./padsync.mjs";

/** Local settings git ignores: test secrets for the private Worker, and the Apple signing team. */
export const LOCAL_FILES = ["worker/.dev.vars", "ios/Config/Local.xcconfig", "mac/Config/Local.xcconfig"];

/** The checkout every worktree was made from (git lists it first). */
export async function mainCheckout(repo = REPO) {
  return /^worktree (.+)$/m.exec((await git(["-C", repo, "worktree", "list", "--porcelain"])).out)?.[1] ?? repo;
}

/** Copies the local settings a checkout lacks from the main one. Never overwrites. Returns what it copied. */
export function copyLocalFiles(from, to) {
  if (path.resolve(from) === path.resolve(to)) return [];
  return LOCAL_FILES.filter((f) => {
    const target = path.join(to, f);
    if (existsSync(target) || !existsSync(path.join(from, f))) return false;
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(path.join(from, f), target);
    return true;
  });
}

/** Whether installed packages (npm's node_modules/.package-lock.json) are the ones a lockfile asks for. Pure (tested). */
export function depsMatch(lock, installed) {
  const want = lock?.packages;
  const have = installed?.packages;
  if (!want || !have) return false;
  for (const [name, w] of Object.entries(want)) {
    if (!name) continue;
    const h = have[name];
    // Packages for other platforms are optional, and npm leaves them out.
    if (h ? h.version !== w.version || h.integrity !== w.integrity : !w.optional && !w.devOptional) return false;
  }
  return Object.keys(have).every((name) => name in want);
}

const json = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch { return null; } };
const installedIn = (dir) => json(path.join(dir, "node_modules/.package-lock.json"));

async function installDeps(dir, spare) {
  const t0 = Date.now();
  const name = `packages ${path.relative(REPO, dir) || "root"}`;
  const lock = json(path.join(dir, "package-lock.json"));
  if (depsMatch(lock, installedIn(dir))) return { name, ok: "skipped", detail: "current" };
  const target = path.join(dir, "node_modules");
  const took = () => `${((Date.now() - t0) / 1000).toFixed(1)} s`;
  // An APFS clone shares its disk blocks with the original, so it costs almost no space.
  if (process.platform === "darwin" && path.resolve(spare) !== path.resolve(dir) && depsMatch(lock, installedIn(spare))) {
    const part = `${target}.new-${process.pid}`;
    const c = await run("cp", ["-cR", path.join(spare, "node_modules"), part], { timeout: 120_000 });
    if (c.code === 0 && depsMatch(lock, json(path.join(part, ".package-lock.json")))) {
      rmSync(target, { recursive: true, force: true });
      renameSync(part, target);
      return { name, ok: true, detail: `cloned from the main checkout in ${took()}` };
    }
    rmSync(part, { recursive: true, force: true });
  }
  const r = await run("npm", ["ci", "--no-audit", "--no-fund"], { cwd: dir, timeout: 10 * 60_000 });
  return { name, ok: r.code === 0, detail: r.code === 0 ? `npm ci in ${took()}` : `npm ci failed: ${r.stderr.split("\n").filter(Boolean).slice(0, 5).join(" | ").slice(0, 500)}` };
}

/** Copies the local settings and, unless `deps` is false, brings both sets of packages up to date. */
export async function setupWorktree({ deps = true, repo = REPO } = {}) {
  const main = await mainCheckout(repo);
  const copied = copyLocalFiles(main, repo);
  const steps = copied.length ? [{ name: "local settings", ok: true, detail: `copied ${copied.join(", ")}` }] : [];
  if (deps) steps.push(...await Promise.all(["", "worker"].map((d) => installDeps(path.join(repo, d), path.join(main, d)))));
  return { ok: steps.every((s) => s.ok !== false), steps, main };
}
