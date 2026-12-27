// The scripts that get a worktree ready and land its work on main (.claude/skills/land, _lib/worktree.mjs).
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pickDevice } from "../.claude/skills/_lib/padsync.mjs";
import { copyLocalFiles, depsMatch } from "../.claude/skills/_lib/worktree.mjs";
import { catchUp, checksAfterMerge, landHead, mergeState, pushLostRace, splitStatus } from "../.claude/skills/land/scripts/land-lib.mjs";
import { finishedWorktrees } from "../.claude/skills/merge-threads/scripts/tidy.mjs";
import { resolveRoster } from "../.claude/skills/panel/scripts/panel-lib.mjs";
import { targetsFor } from "../.claude/skills/ship/scripts/ship-lib.mjs";

const repo = join(import.meta.dirname, "..");

describe("skills for every agent", () => {
  it("Codex and Antigravity read the same skills as Claude Code", () => {
    const link = join(repo, ".agents/skills");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(realpathSync(link)).toBe(realpathSync(join(repo, ".claude/skills")));
  });

  it("every skill has a name that matches its folder, and AGENTS.md lists it", () => {
    const agents = readFileSync(join(repo, "AGENTS.md"), "utf8");
    for (const name of readdirSync(join(repo, ".claude/skills")).filter((n) => !n.startsWith("_") && !n.startsWith("."))) {
      const text = readFileSync(join(repo, ".claude/skills", name, "SKILL.md"), "utf8");
      expect(text).toMatch(new RegExp(`^---\\nname: ${name}\\ndescription: .+\\n---\\n`));
      expect(agents).toContain(`| \`${name}\` |`);
    }
  });

  it("knows the reviewers' newer models, and extra high", () => {
    const ids = (t: string) => resolveRoster(t).reviewers.map((r: { id: string; options: Record<string, string> }) => `${r.id}:${Object.values(r.options)[0]}`);
    expect(ids("astra, 6.2 astra extra high, opus 5.6, opus 5.5 work, helium")).toEqual(["astra-6.3:high", "astra-6.2:xhigh", "opus-5.6-personal:medium", "opus-work:medium", "helium:medium"]);
  });
});

describe("setting up a worktree", () => {
  const lock = { packages: { "": { version: "1" }, "node_modules/a": { version: "1.0.0", integrity: "x" }, "node_modules/linux-only": { version: "2.0.0", integrity: "y", optional: true } } };
  it("reuses installed packages only when they are what the lockfile asks for", () => {
    const a = { version: "1.0.0", integrity: "x" };
    expect(depsMatch(lock, { packages: { "node_modules/a": a } })).toBe(true);
    expect(depsMatch(lock, { packages: { "node_modules/a": { ...a, version: "1.0.1" } } })).toBe(false);
    expect(depsMatch(lock, { packages: {} })).toBe(false);
    expect(depsMatch(lock, { packages: { "node_modules/a": a, "node_modules/old": a } })).toBe(false);
    expect(depsMatch(lock, null)).toBe(false);
  });

  it("copies the local settings that are missing and keeps the ones that are there", () => {
    const dir = mkdtempSync(join(tmpdir(), "padsync-setup-"));
    try {
      const [from, to] = [join(dir, "main"), join(dir, "wt")];
      for (const d of [from, to]) mkdirSync(join(d, "worker"), { recursive: true });
      mkdirSync(join(from, "ios/Config"), { recursive: true });
      writeFileSync(join(from, "worker/.dev.vars"), "theirs");
      writeFileSync(join(from, "ios/Config/Local.xcconfig"), "DEVELOPMENT_TEAM = T");
      writeFileSync(join(to, "worker/.dev.vars"), "mine");
      expect(copyLocalFiles(from, to)).toEqual(["ios/Config/Local.xcconfig"]);
      expect(readFileSync(join(to, "worker/.dev.vars"), "utf8")).toBe("mine");
      expect(copyLocalFiles(from, to)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("landing decisions", () => {
  it("checks only what both sides changed", () => {
    expect(checksAfterMerge(["src/a.ts"], ["src/b.tsx"])).toEqual(["typecheck"]);
    expect(checksAfterMerge(["src/a.ts"], ["ios/PadSync/App.swift"])).toEqual([]);
    expect(checksAfterMerge(["ios/PadSync/App.swift"], ["ios/PadSync/B.swift"])).toEqual(["ios-build"]);
    expect(checksAfterMerge(["mac/PadSyncMac/A.swift"], ["ios/Packages/Core/B.swift"])).toEqual(["mac-build"]);
    expect(checksAfterMerge(["AGENTS.md"], ["AGENTS.md"])).toEqual([]);
  });

  it("ships the Mac app when Swift it shares with iOS changed", () => {
    expect(targetsFor(["ios/Packages/Core/Sources/Core/A.swift"]).sort()).toEqual(["ipad", "iphone", "mac"]);
  });

  it("separates new files from edits, and a lost race from a refused push", () => {
    expect(splitStatus(" M a.ts\n?? new.ts\nA  c.ts\n")).toEqual({ tracked: ["a.ts", "c.ts"], untracked: ["new.ts"] });
    expect(pushLostRace("! [rejected] HEAD -> main (fetch first)")).toBe(true);
    expect(pushLostRace("fatal: could not read from remote repository")).toBe(false);
  });

  it("prefers a phone that can be reached", () => {
    const phone = (udid: string, tunnel: string) => ({ name: udid, model: udid, udid, identifier: udid, kind: "iphone", physical: true, connection: "wifi", tunnel });
    expect(pickDevice([phone("old", "unavailable"), phone("new", "disconnected")], "iphone")?.udid).toBe("new");
    expect(pickDevice([phone("old", "unavailable"), phone("new", "disconnected")], "old")?.udid).toBe("old");
  });

  it("tidies only worktrees whose threads are all finished and idle", () => {
    const t = (worktreePath: string, finished: boolean) => ({ worktreePath, finished });
    const all = ["/main", "/here", "/done", "/live", "/mixed", "/busy", "/unknown"];
    const threads = [t("/main", true), t("/here", true), t("/done", true), t("/live", false), t("/mixed", true), t("/mixed", false), t("/busy", true)];
    expect(finishedWorktrees(all, threads, { main: "/main", here: "/here", busy: ["/busy/ios"] })).toEqual(["/done"]);
  });
});

describe("landing on a real remote", () => {
  let dir: string;
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (cwd: string, file: string, text: string) => {
    mkdirSync(join(cwd, file, ".."), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", "--", file);
    git(cwd, "commit", "-m", `edit ${file}`);
  };
  const at = (name: string) => join(dir, name);
  const pass = async () => ({ ok: true, detail: "" });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "padsync-land-"));
    git(dir, "init", "--bare", "-b", "main", "remote.git");
    git(dir, "clone", "-q", "remote.git", "shared");
    git(at("shared"), "checkout", "-q", "-B", "main");
    commit(at("shared"), "src/a.ts", "1\n2\n3\n");
    git(at("shared"), "push", "-q", "origin", "main");
    for (const wt of ["mine", "theirs"]) {
      git(at("shared"), "worktree", "add", "-q", "-b", `t3/${wt}`, at(wt), "main");
      git(at(wt), "config", "user.name", "t");
      git(at(wt), "config", "user.email", "t@example.com");
    }
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const remote = (file: string) => git(at("remote.git"), "show", `main:${file}`);

  it("pushes, merges what others pushed, and checks it when both sides changed TypeScript", async () => {
    commit(at("theirs"), "src/b.ts", "b");
    expect((await landHead({ repo: at("theirs"), check: pass })).ok).toBe(true);
    commit(at("mine"), "src/c.ts", "c");
    const asked: string[][] = [];
    const planned: string[] = [];
    const r = await landHead({ repo: at("mine"), beforePush: (sha: string, files: string[]) => {
      expect(git(at("remote.git"), "rev-parse", "main")).not.toBe(sha);
      planned.push(sha, ...files);
      return undefined;
    }, check: async (names: string[]) => { asked.push(names); return { ok: true, detail: "" }; } });
    expect(r).toMatchObject({ ok: true, files: ["src/c.ts"] });
    expect(planned).toEqual([r.sha, "src/c.ts"]);
    expect(asked).toEqual([["typecheck"]]);
    expect([remote("src/b.ts"), remote("src/c.ts")]).toEqual(["b", "c"]);
    expect(await landHead({ repo: at("mine"), check: pass })).toMatchObject({ ok: true, already: true, files: [] });
  });

  it("merges again when another thread pushes during the check", async () => {
    commit(at("theirs"), "src/b.ts", "b");
    await landHead({ repo: at("theirs"), check: pass });
    commit(at("mine"), "src/c.ts", "c");
    let raced = false;
    const r = await landHead({ repo: at("mine"), check: async () => {
      if (!raced) { raced = true; commit(at("theirs"), "src/d.ts", "d"); git(at("theirs"), "push", "-q", "origin", "HEAD:main"); }
      return { ok: true, detail: "" };
    } });
    expect(r.ok).toBe(true);
    expect(r.steps.some((s: { detail: string }) => /merging again/.test(s.detail))).toBe(true);
    expect([remote("src/b.ts"), remote("src/c.ts"), remote("src/d.ts")]).toEqual(["b", "c", "d"]);
  });

  it("doesn't push when the merged code fails its check", async () => {
    commit(at("theirs"), "src/b.ts", "b");
    await landHead({ repo: at("theirs"), check: pass });
    commit(at("mine"), "src/c.ts", "c");
    expect(await landHead({ repo: at("mine"), check: async () => ({ ok: false, detail: "TS2345" }) })).toMatchObject({ ok: false, broken: true });
    expect(() => remote("src/c.ts")).toThrow();
  });

  it("leaves a conflict to resolve in the worktree, and undoes it in a shared checkout", async () => {
    commit(at("theirs"), "src/a.ts", "1\ntheirs\n3\n");
    await landHead({ repo: at("theirs"), check: pass });
    commit(at("mine"), "src/a.ts", "1\nmine\n3\n");
    expect(await landHead({ repo: at("mine"), check: pass, keepConflicts: false })).toMatchObject({ ok: false, conflicts: ["src/a.ts"] });
    expect(await mergeState(at("mine"))).toEqual({ conflicts: [], merging: false });
    expect(await landHead({ repo: at("mine"), check: pass })).toMatchObject({ ok: false, conflicts: ["src/a.ts"] });
    expect(await mergeState(at("mine"))).toEqual({ conflicts: ["src/a.ts"], merging: true });
    writeFileSync(join(at("mine"), "src/a.ts"), "1\nboth\n3\n");
    git(at("mine"), "add", "src/a.ts");
    git(at("mine"), "commit", "--no-edit");
    expect((await landHead({ repo: at("mine"), check: pass })).ok).toBe(true);
    expect(remote("src/a.ts")).toBe("1\nboth\n3");
  });

  it("brings the shared checkout along without touching someone's edit", async () => {
    commit(at("mine"), "src/c.ts", "c");
    const first = await landHead({ repo: at("mine"), check: pass });
    writeFileSync(join(at("shared"), "src/a.ts"), "someone's edit");
    expect((await catchUp(at("shared"), first.sha)).ok).toBe(true);
    expect(existsSync(join(at("shared"), "src/c.ts"))).toBe(true);
    commit(at("mine"), "src/a.ts", "changed");
    const second = await landHead({ repo: at("mine"), check: pass });
    expect((await catchUp(at("shared"), second.sha)).ok).toBe("skipped");
    expect(readFileSync(join(at("shared"), "src/a.ts"), "utf8")).toBe("someone's edit");
  });
});
