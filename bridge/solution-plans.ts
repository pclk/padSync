// The Mac's cache of problems' hidden solution plans (src/lib/solution-plan.ts): a plan job carries
// `solution-plan.request.json` ({problemId, conceptId, hash}); one already worked for that problem
// and content hash comes from here at once, with no model run, and a new one is kept after its run.
// Files in ~/.cache/padsync/solution-plans, readable only by the user. Erasable TypeScript only.

import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { JobFile } from "./lib.ts";

export const PLAN_REQUEST_FILE = "solution-plan.request.json";
export const PLAN_OUT_FILE = "solution-plan.json";

export const defaultPlanCache = () => join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "padsync", "solution-plans");

/** The cache key of a plan job (sha256 of problem id and content hash), or null when it isn't one. */
export function planCacheKey(files: JobFile[] | undefined): string | null {
  const req = files?.find((f) => f.path === PLAN_REQUEST_FILE)?.text;
  if (!req) return null;
  try {
    const r = JSON.parse(req) as { problemId?: unknown; hash?: unknown };
    if (typeof r.problemId !== "string" || !r.problemId || r.problemId.length > 100) return null;
    if (typeof r.hash !== "string" || !/^[0-9a-f]{8,64}$/.test(r.hash)) return null;
    return createHash("sha256").update(`${r.problemId}\n${r.hash}`).digest("hex");
  } catch {
    return null;
  }
}

/** A plan's JSON is worth keeping: it parses and has key moves and a solution. */
export function validPlan(text: string): boolean {
  try {
    const p = JSON.parse(text) as { keyMoves?: unknown; canonicalSolution?: unknown };
    return Array.isArray(p.keyMoves) && p.keyMoves.length > 0 && typeof p.canonicalSolution === "string" && p.canonicalSolution.length > 0;
  } catch {
    return false;
  }
}

export async function readCachedPlan(key: string, root = defaultPlanCache()): Promise<string | null> {
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  const text = await readFile(join(root, `${key}.json`), "utf8").catch(() => null);
  return text && validPlan(text) ? text : null;
}

export async function writeCachedPlan(key: string, text: string, root = defaultPlanCache()): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/.test(key) || !validPlan(text) || text.length > 200_000) return false;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const tmp = join(root, `${key}.${process.pid}.tmp`);
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, join(root, `${key}.json`));
  return true;
}

/** The plan file among a finished job's returned files. */
export const planOutFile = (files: JobFile[]) => files.find((f) => f.path === PLAN_OUT_FILE || f.path.endsWith(`/${PLAN_OUT_FILE}`));
