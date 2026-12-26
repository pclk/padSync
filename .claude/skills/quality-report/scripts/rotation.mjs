import { execFileSync } from "node:child_process";

// Only inspect the delta since the last completed run, or the latest commit on first use.
export function changedFiles(history, revision) {
  const base = history[0]?.revision;
  const args = base ? ["diff", "--name-only", base, revision] : ["show", "--format=", "--name-only", revision];
  return execFileSync("git", args, { encoding: "utf8" }).trim().split("\n").filter(Boolean);
}

// A completed focus sits out until the whole rotation has had a turn. Stable tie breaks by calendar day.
export function rotate(options, day, prior = [], score = () => 0) {
  const pool = options.filter((o) => !prior.includes(o.key));
  const offset = Math.floor(Date.parse(day + "T00:00:00Z") / 86400000) % options.length;
  const ordered = [...options.slice(offset), ...options.slice(0, offset)];
  const available = pool.length ? ordered.filter((o) => pool.includes(o)) : ordered;
  const pick = available.sort((a, b) => score(b) - score(a))[0];
  return { ...pick, rotation: [...(pool.length ? prior : []), pick.key] };
}
