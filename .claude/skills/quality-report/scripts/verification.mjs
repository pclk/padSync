import { execFileSync } from "node:child_process";

export function onMain(before, revision, tested) {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const landed = git("rev-parse", "--verify", revision + "^{commit}");
  if (landed === before || before === tested) throw Error("Expected a change since the original finding");
  git("merge-base", "--is-ancestor", before, landed);
  git("merge-base", "--is-ancestor", landed, tested);
  git("merge-base", "--is-ancestor", tested, "origin/main");
  return landed;
}
