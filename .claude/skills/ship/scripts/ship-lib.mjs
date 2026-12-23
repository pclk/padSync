// Pure decisions for ship.mjs (tested in tests/agent-skills.test.ts and tests/land.test.ts).
import { readFileSync } from "node:fs";
import path from "node:path";

const RULES = JSON.parse(readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), "../../verify/verify-rules.json"), "utf8"));
/** iOS files that are compiled into the Mac app too, as the verify rules list them. */
const MAC_SHARES = RULES.rules.filter((r) => r.paths?.startsWith("^ios/") && r.checks.includes("mac-build")).map((r) => new RegExp(r.paths));

/** Does a push of these files run deploy.yml? Mirrors its `paths:` filter (last match wins). */
export function deployWillRun(files) {
  return files.some((f) => {
    if (f.startsWith("docs/developer/")) return true;
    if (/^(ios|mac|docs)\//.test(f) || f.endsWith(".md")) return false;
    return true;
  });
}

/** Which targets a set of changed files needs. */
export function targetsFor(files) {
  const t = new Set();
  if (deployWillRun(files)) t.add("worker");
  if (files.some((f) => f.startsWith("bridge/"))) t.add("bridge");
  if (files.some((f) => f.startsWith("ios/") && !f.endsWith(".md"))) { t.add("ipad"); t.add("iphone"); }
  if (files.some((f) => !f.endsWith(".md") && (f.startsWith("mac/") || MAC_SHARES.some((re) => re.test(f))))) t.add("mac");
  return [...t];
}

/**
 * The commit a target last got. An app installed by name (`device:iPhone 18 Pro Max`) or by install.mjs is only in
 * the install records, so the newer of the two counts: otherwise `auto` rebuilds an app that is already current.
 * @param {string} target
 * @param {Record<string, { sha?: string, at?: string }>} shipped ~/.padsync/ship.json
 * @param {Record<string, { kind?: string, sha?: string, at?: string }>} installs ~/.padsync/installs.json
 * @returns {string | null}
 */
export function lastShipped(target, shipped, installs) {
  const records = [shipped[target], ...Object.values(installs).filter((i) => i.kind === target)].filter((r) => r?.sha);
  const newest = records.sort((x, y) => (y.at ?? "").localeCompare(x.at ?? ""))[0];
  return newest?.sha.replace(/\+dirty$/, "") ?? null;
}

/** Things only you can do after this ship, from what changed. */
export function remindersFor(files, diffText = "") {
  const r = [];
  if (files.includes("src/lib/sync-policy.ts") && /DEFAULT_SYNC_CONFIG|SYNC_PRESETS|DEFAULT_DEBOUNCE_MS/.test(diffText))
    r.push("Sync defaults changed: saved timings override them, so press Settings → Performance → a preset (or Default) → Save on each device.");
  if (files.some((f) => /^worker\/src\/(auth|api\/auth)/.test(f)) || /SESSION_SECRET/.test(diffText))
    r.push("Sign-in code changed: if sessions were invalidated, sign in again on each device.");
  if (files.some((f) => f.startsWith("bridge/")) && /accounts|models/.test(diffText))
    r.push("The bridge reports accounts and models at start: reopen the chat's model picker after the restart.");
  return r;
}
