// Real verifier processes and kernel locks, with private HOME and stub Apple tools.
// No simulator, installed app, personal lock, or project build is touched.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { supersedes, survivesMerge } from "../.claude/skills/verify/scripts/history.mjs";
import { RULES } from "../.claude/skills/verify/scripts/verify.mjs";
import { buildFolder, limitsFrom, shortOf } from "../scripts/host-lock.mjs";

const root = join(import.meta.dirname, "..");
const verify = join(root, ".claude/skills/verify/scripts/verify.mjs");
const plan = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
  verify, "--base", "HEAD", "--json-only", ...args,
], { encoding: "utf8" }));

it("combines repeated list flags with comma lists and inline values", () => {
  const result = plan("--files", "README.md", "--only", "unit,lint", "--only=typecheck",
    "--skip", "unit", "--skip=lint");
  expect(result.skipped.map((x: { check: string }) => x.check)).toEqual(["unit", "lint"]);
  expect(result.plan.map((x: { check: string }) => x.check)).toEqual(["typecheck"]);
});

describe.runIf(process.platform === "darwin")("Mac verification limits", () => {
  let home: string;
  const run = promisify(execFile);
  const log = () => readFileSync(join(home, "events"), "utf8").trim().split("\n");
  const stub = (name: string, script: string) => writeFileSync(join(home, name), "#!/bin/sh\nset -eu\n" + script, { mode: 0o755 });
  /** One slot in each lane unless a test says otherwise, whatever this Mac is doing meanwhile. */
  function fixture(limits: Record<string, number> = {}) {
    home = mkdtempSync(join(tmpdir(), "padsync-limits-"));
    mkdirSync(join(home, ".padsync"));
    writeFileSync(join(home, ".padsync/limits.json"), JSON.stringify({ simulator: 1, "browser-checks": 1, "apple-build": 1, vitest: 1, cpu: 1000, memory: 0, disk: 0, ...limits }));
    const options = (id: string) => {
      const cwd = join(home, "worktrees", id);
      mkdirSync(cwd, { recursive: true });
      return { cwd, timeout: 15000, env: {
        ...process.env, HOME: home, PATH: home + ":" + process.env.PATH,
        SIMULATOR_ID: "", PADSYNC_SIMULATOR_LEASE: "", PADSYNC_REPO: cwd, ID: id,
      } };
    };
    stub("xcrun", `
      test "$1" = simctl
      case "$2" in
        list) echo '{"devices":{"iOS-27":[{"name":"iPad Pro 13","udid":"personal","state":"Booted","deviceTypeIdentifier":"type"},{"name":"iPhone 18 Pro","udid":"personal-phone","state":"Booted","deviceTypeIdentifier":"phone"},{"name":"padSync verification","udid":"managed","deviceTypeIdentifier":"type"}]}}';;
        create)
          if test "$4" = phone; then echo "create phone" >> "$HOME/events"; echo managed-phone
          elif test "$3" = "padSync verification 2"; then echo "create 2" >> "$HOME/events"; echo managed-2
          else echo create >> "$HOME/events"; echo managed
          fi;;
        shutdown) echo "stop $3" >> "$HOME/events";;
        *) exit 99;;
      esac`);
    return options;
  }
  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  it("queues two worktrees, reuses one owned iPad and shuts down once per batch", async () => {
    const options = fixture();
    stub("npm", `
      test "$SIMULATOR_ID" = "$PADSYNC_SIMULATOR_LEASE"
      echo "$ID $2 $SIMULATOR_ID" >> "$HOME/events"
      sleep 0.1`);
    const verifyIn = (id: string) => run(process.execPath, [
      verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness,native-recovery,upgrade",
    ], options(id));
    await Promise.all([verifyIn("one"), verifyIn("two")]);
    const events = log();
    const batch = (id: string) => [id + " check:native-recovery managed", id + " check:native-harness managed",
      id + " check:upgrade managed", "stop managed"];
    const first = events[1].split(" ")[0];
    expect(events).toEqual(["create", ...batch(first), ...batch(first === "one" ? "two" : "one")]);
  });

  it("releases on failure, respects explicit destinations and skips all four repeated exclusions", async () => {
    const options = fixture();
    const omitted = plan("--full", "--files", "ios/PadSync/Store/Example.swift", "--skip", "ios-unit",
      "--skip", "native-recovery", "--skip", "native-harness", "--skip", "upgrade");
    expect(omitted.plan).toEqual([]);
    expect(omitted.skipped).toHaveLength(4);
    stub("npm", 'echo "$SIMULATOR_ID" >> "$HOME/events"; exit 1');
    const args = [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"];
    await expect(run(process.execPath, args, options("failure"))).rejects.toMatchObject({ code: 1 });
    const explicit = options("explicit");
    explicit.env.SIMULATOR_ID = "override";
    await expect(run(process.execPath, args, explicit)).rejects.toMatchObject({ code: 1 });
    expect(log()).toEqual(["create", "managed", "stop managed", "override"]);
  });

  it("holds one slot across a legacy benchmark and its nested harness, even on failure", async () => {
    const options = fixture();
    const suite = join(root, "scripts/two-device/sim-suite.mjs");
    const pool = pathToFileURL(join(root, "scripts/two-device/sim-pool.mjs")).href;
    const benchmark = `
      import { appendFileSync } from "node:fs";
      import { acquireSimulator } from "${pool}";
      const sim = await acquireSimulator();
      const { HOME, PADSYNC_IOS_SIMULATOR, ID } = process.env;
      appendFileSync(HOME + "/events", ID + " " + sim.udid + " " + PADSYNC_IOS_SIMULATOR + "\\n");
      sim.release();
      process.exitCode = 17;
    `;
    stub("npm", 'echo "verify $SIMULATOR_ID" >> "$HOME/events"; sleep 0.1');
    await Promise.all([
      expect(run(process.execPath, [suite, "--", process.execPath, "--input-type=module", "-e", benchmark],
        options("legacy"))).rejects.toMatchObject({ code: 17 }),
      run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"],
        options("current")),
    ]);
    const [created, first, stop, second, last] = log();
    expect([created, stop, last]).toEqual(["create", "stop managed", "stop managed"]);
    expect([first, second].sort()).toEqual(["legacy managed managed", "verify managed"]);
    expect(log()).toHaveLength(5);
  });

  const locks = pathToFileURL(join(root, "scripts/host-lock.mjs")).href;
  /** A browser batch in another worktree: takes the browser lane, logs, runs `body`, lets go. */
  const browserBatch = (id: string, body: string) => `
    import { browserLane } from "${locks}";
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const log = (text) => appendFileSync(process.env.HOME + "/events", "${id} " + text + "\\n");
    const seen = async (text) => {
      for (let i = 0; i < 200; i++) {
        if (existsSync(process.env.HOME + "/events") && readFileSync(process.env.HOME + "/events", "utf8").includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      throw new Error("never saw " + text);
    };
    const release = await browserLane();
    log("start");
    ${body}
    log("end");
    release();
  `;
  const script = (source: string) => ["--input-type=module", "-e", source];

  it("lets a browser batch finish during another worktree's simulator run", async () => {
    const options = fixture();
    // The iPad check only ends once the browser batch has: one shared slot would hang here.
    stub("npm", `
      echo "native start" >> "$HOME/events"
      for i in $(seq 200); do if grep -q "web end" "$HOME/events"; then echo "native end" >> "$HOME/events"; exit 0; fi; sleep 0.025; done
      exit 1`);
    await Promise.all([
      run(process.execPath, script(browserBatch("web", 'await seen("native start");')), options("web")),
      run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"], options("native")),
    ]);
    expect(log().filter((l) => l.startsWith("web ") || l.startsWith("native ")).slice(-2)).toEqual(["web end", "native end"]);
  });

  it("does a run's browser checks before giving up the simulator lane, with the iPad off", async () => {
    const options = fixture();
    const { cwd, ...rest } = options("mixed");
    const { chrome } = await import("../scripts/two-device/devices.mjs");
    Object.assign(rest.env, { CHROME: chrome() });
    mkdirSync(join(cwd, "worker"));
    writeFileSync(join(cwd, "worker/.dev.vars"), "");
    mkdirSync(join(cwd, "scripts/two-device"), { recursive: true });
    writeFileSync(join(cwd, "scripts/two-device/serve.mjs"), 'process.send({ base: "http://127.0.0.1:9" }); setInterval(() => {}, 1000);');
    writeFileSync(join(cwd, "scripts/two-device/check.mjs"), 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.HOME + "/events", "browser\\n");');
    // The rival joins the queue during the iPad check, where a second trip through the queue would lose to it.
    stub("npm", 'case "$*" in *native-harness*) echo native >> "$HOME/events"; sleep 1;; esac');
    const rival = async () => {
      for (let i = 0; i < 400 && !(existsSync(join(home, "events")) && log().includes("native")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
      await run(process.execPath, script(`
        import { simulatorLane } from "${locks}";
        import { appendFileSync } from "node:fs";
        const release = await simulatorLane();
        appendFileSync(process.env.HOME + "/events", "rival\\n");
        release();
      `), options("rival"));
    };
    await Promise.all([
      run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness,dev:check"], { cwd, ...rest }),
      rival(),
    ]);
    expect(log()).toEqual(["create", "native", "stop managed", "browser", "rival"]);
  });

  it("runs one browser batch at a time", async () => {
    const options = fixture();
    const pause = "await new Promise((resolve) => setTimeout(resolve, 150));";
    await Promise.all(["one", "two"].map((id) => run(process.execPath, script(browserBatch(id, pause)), options(id))));
    const batch = (id: string) => [`${id} start`, `${id} end`];
    expect([[...batch("one"), ...batch("two")], [...batch("two"), ...batch("one")]]).toContainEqual(log());
  });

  it("waits for a live old-style clone before allocating and leaves it untouched", async () => {
    const options = fixture();
    stub("xcrun", `
      case "$2" in
        list)
          if ! test -f "$HOME/events"; then
            echo found >> "$HOME/events"
            echo '{"devices":{"iOS-27":[{"name":"padsync-test-${process.pid}-harness-abc123","state":"Booted","udid":"old"}]}}'
          else
            echo clear >> "$HOME/events"
            echo '{"devices":{"iOS-27":[{"name":"iPad Pro 13","deviceTypeIdentifier":"type"}]}}'
          fi;;
        create) echo create >> "$HOME/events"; echo managed;;
        shutdown) echo "stop $3" >> "$HOME/events";;
        *) exit 99;;
      esac`);
    await run(process.execPath, [join(root, "scripts/two-device/sim-suite.mjs"), "--", "/usr/bin/true"], options("next"));
    expect(log()).toEqual(["found", "clear", "create", "stop managed"]);
  }, 15000);

  it("uses the managed device for profiling and releases it if app setup fails", async () => {
    const options = fixture();
    stub("plutil", 'echo setup >> "$HOME/events"; exit 1');
    await expect(run(process.execPath, [join(root, "scripts/profile-ipad.mjs"), "run", "--app", "missing.app"],
      options("profile"))).rejects.toMatchObject({ code: 1 });
    expect(log()).toEqual(["create", "setup", "stop managed"]);
  });

  it("runs a tour against an older checkout without borrowing personal devices or keeping both booted", async () => {
    const opts = fixture()("tour");
    const dir = join(opts.cwd, "scripts/two-device");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "native-harness.mjs"), `
      import { appendFileSync } from "node:fs";
      const log = text => appendFileSync(process.env.HOME + "/events", text + "\\n");
      export async function harness() {
        log("seed " + process.env.SIMULATOR_ID);
        return { app: "local.app", ipad: { terminate() {} }, close() { log("closed"); } };
      }
      export async function launchNative({ udid, app }) { log("launch " + udid + " " + app); }
    `);
    const lib = pathToFileURL(join(root, ".claude/skills/_lib/padsync.mjs")).href;
    await run(process.execPath, ["--input-type=module", "-e", `
      import { openNativeHarness } from "${lib}";
      const session = await openNativeHarness();
      if (process.env.SIMULATOR_ID) throw new Error("leaked simulator override");
      await session.startPhone();
      await session.close();
    `], opts);
    expect(log()).toEqual(["create", "seed managed", "stop managed", "create phone",
      "launch managed-phone local.app", "closed", "stop managed-phone"]);
  });

  it("sleeps while queued instead of spending a CPU core on lock contention", async () => {
    const options = fixture();
    const locks = pathToFileURL(join(root, "scripts/host-lock.mjs")).href;
    // Include CPU time of the lock helpers. Checking only the waiting Node
    // process misses macOS lockf's busy loop in descriptor mode.
    const { stderr } = await run("/usr/bin/time", ["-p", process.execPath, "--input-type=module", "-e", `
      import { hostLock } from "${locks}";
      const release = await hostLock("simulator");
      let held = true;
      setTimeout(() => { held = false; release(); }, 1200);
      const next = await hostLock("simulator");
      if (held) throw new Error("acquired a held lock");
      next();
    `], options("waiter"));
    const seconds = (key: string) => Number(stderr.match(new RegExp("^" + key + " +([0-9.]+)", "m"))?.[1]);
    expect(seconds("user") + seconds("sys")).toBeLessThan(0.6);
  });

  it("allows the next checkout to proceed if a lock owner exits abruptly", async () => {
    const options = fixture();
    const moduleUrl = pathToFileURL(join(root, "scripts/host-lock.mjs")).href;
    const args = ["--input-type=module", "-e", `
      import { hostLock } from "${moduleUrl}";
      await hostLock("simulator");
      process.exit(0);
    `];
    await run(process.execPath, args, options("abandoned"));
    await run(process.execPath, args, options("next"));
  });

  it("serializes Xcode and Swift builds and passes through arguments and failures", async () => {
    const options = fixture();
    const build = join(root, "scripts/apple-build.sh");
    const body = `echo "$ID $*" >> "$HOME/events"
      sleep 0.15
      echo "$ID done" >> "$HOME/events"
      exit "$RESULT"`;
    stub("xcodebuild", body);
    stub("swift", body);
    const a = options("xcode"), b = options("swift");
    const results = await Promise.allSettled([
      run(build, ["build", "-scheme", "A B"], { ...a, env: { ...a.env, RESULT: "17" } }),
      run(build, ["swift-test", "--package-path", "pkg"], { ...b, env: { ...b.env, RESULT: "0" } }),
    ]);
    expect(results[0]).toMatchObject({ status: "rejected", reason: { code: 17 } });
    expect(results[1].status).toBe("fulfilled");
    const xcode = ["xcode -jobs 4 build -scheme A B", "xcode done"];
    const swift = ["swift test --jobs 4 --package-path pkg", "swift done"];
    expect([[...xcode, ...swift], [...swift, ...xcode]]).toContainEqual(log());
  });

  /** Builds in folders of their own, each open until `together` have started; most open at once, and what they said. */
  async function builds(options: ReturnType<typeof fixture>, cwds: string[], together: number) {
    stub("xcodebuild", `
      echo "start" >> "$HOME/events"
      for i in $(seq 240); do if test "$(grep -c start "$HOME/events")" -ge ${together}; then break; fi; sleep 0.025; done
      sleep 0.4
      echo "end" >> "$HOME/events"`);
    const said = await Promise.all(cwds.map((cwd) => run(join(root, "scripts/apple-build.sh"), ["build"], { ...options(cwd), timeout: 30_000 })));
    let open = 0;
    return { most: Math.max(...log().map((l) => (open += l === "start" ? 1 : -1))), stderr: said.map((r) => r.stderr).join("") };
  }

  it("runs as many builds at once as there are slots, and no more", async () => {
    expect((await builds(fixture({ "apple-build": 2 }), ["a", "b", "c"], 2)).most).toBe(2);
  }, 30_000);

  it("starts no second build on a busy Mac, but always lets one run", async () => {
    const { most, stderr } = await builds(fixture({ "apple-build": 3, cpu: 0 }), ["a", "b"], 1);
    expect(most).toBe(1);
    expect(log()).toHaveLength(4);
    expect(stderr).toMatch(/Waiting to start another apple-build job: the CPU is \d+% busy/);
  }, 30_000);

  it("never runs two builds in one folder", async () => {
    expect((await builds(fixture({ "apple-build": 2 }), ["a", "a"], 1)).most).toBe(1);
  }, 30_000);

  it("gives each simulator slot its own iPad, and counts an older checkout's run as the first", async () => {
    const options = fixture({ simulator: 2 });
    const pool = pathToFileURL(join(root, "scripts/two-device/sim-pool.mjs")).href;
    await run(process.execPath, script(`
      import { hostLock } from "${locks}";
      import { acquireSimulator } from "${pool}";
      const older = await hostLock("simulator");
      const second = await acquireSimulator();
      older();
      const first = await acquireSimulator();
      console.error(first.udid, second.udid);
      first.release();
      second.release();
    `), { ...options("both"), timeout: 30_000 }).then(({ stderr }) => expect(stderr).toContain("managed managed-2"));
    expect(log()).toEqual(["create 2", "create", "stop managed", "stop managed-2"]);
  }, 30_000);

  // Real repositories, so a pass is remembered for the content it was earned on.
  function repository() {
    const options = fixture();
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
    const main = options("main").cwd;
    git(main, "init", "-q", "-b", "main");
    const write = (cwd: string, file: string, text: string) => { mkdirSync(join(cwd, file, ".."), { recursive: true }); writeFileSync(join(cwd, file), text); };
    const commit = (cwd: string, file: string, text: string) => { write(cwd, file, text); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", file); };
    const push = () => git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(main, "scripts"));
    writeFileSync(join(main, "scripts/apple-build.sh"), "#!/bin/sh\n", { mode: 0o755 });
    write(main, "tests/other.test.ts", "");
    commit(main, "README.md", "one");
    push();
    const cwd = join(home, "worktrees", "thread");
    git(main, "worktree", "add", "-q", "-b", "thread", cwd);
    stub("npm", 'echo "$ID $*" >> "$HOME/events"');
    stub("xcodegen", "exit 0");
    const events = () => (existsSync(join(home, "events")) ? log() : []);
    /** Runs the change's own checks (or more, with `--full`); the npm checks that really ran. */
    const checks = async (id = "thread", ...args: string[]) => {
      const before = events().length;
      const { stdout } = await run(process.execPath, [verify, "--run", ...args], options(id));
      const result = JSON.parse(stdout.trim().split("\n").pop()!);
      return { ran: events().slice(before).filter((l) => l.startsWith(id + " ")).map((l) => l.split(" ").pop()), result };
    };
    return { options, git, main, cwd, write, commit, push, checks, events };
  }

  it("skips what passed on identical code, in any worktree, and runs it again after an edit", async () => {
    const { git, cwd, write, checks } = repository();
    write(cwd, "bridge/a.ts", "a");
    const first = await checks();
    expect(first.ran.sort()).toEqual(["lint", "typecheck"]);
    expect((await checks("thread", "--full")).ran).toEqual(["test"]);
    const again = await checks();
    expect(again.ran).toEqual([]);
    expect(again.result.ok).toBe(true);
    expect(again.result.results.every((r: { reused?: boolean; detail: string }) => r.reused && /identical code/.test(r.detail))).toBe(true);
    // Committing changes no content, and neither does checking the commit out elsewhere.
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "a");
    expect((await checks()).ran).toEqual([]);
    git(cwd, "worktree", "add", "-q", "--detach", join(home, "worktrees", "merge"), "HEAD");
    expect((await checks("merge")).ran).toEqual([]);
    // Asked for by name, or fresh, it runs.
    expect((await checks("thread", "--only", "lint")).ran).toEqual(["lint"]);
    expect((await checks("thread", "--fresh")).ran).toHaveLength(2);
    write(cwd, "bridge/a.ts", "b");
    expect((await checks()).ran).toHaveLength(2);
  }, 30_000);

  it("doesn't remember a failure, or a pass whose files changed while it ran", async () => {
    const { cwd, write, checks } = repository();
    write(cwd, "bridge/a.ts", "a");
    stub("npm", 'echo "$ID $*" >> "$HOME/events"; exit 1');
    await expect(checks()).rejects.toMatchObject({ code: 1 });
    stub("npm", `echo "$ID $*" >> "$HOME/events"; echo "$*" >> ${JSON.stringify(join(cwd, "bridge/a.ts"))}`);
    expect((await checks()).ran).toHaveLength(2);
    stub("npm", 'echo "$ID $*" >> "$HOME/events"');
    expect((await checks()).ran).toHaveLength(2);
  }, 30_000);

  it("repeats almost nothing after a commit or a merge of main, and never takes a device lane", async () => {
    const { git, main, cwd, write, commit, push, checks, events } = repository();
    write(cwd, "bridge/a.ts", "a");
    write(cwd, "ios/PadSync/A.swift", "a");
    const first = await checks();
    expect(first.ran.sort()).toEqual(["lint", "typecheck"]);
    expect(first.result.results.map((r: { check: string }) => r.check)).toContain("ios-build");
    expect(first.result.optional.map((o: { check: string }) => o.check)).toEqual(["ios-unit", "native-harness"]);
    expect(first.result.next[0]).toMatch(/run that one/);
    commit(cwd, "ios/PadSync/A.swift", "a");
    const mainMoves = async (file: string) => {
      commit(main, file, "theirs");
      push();
      git(cwd, "merge", "-q", "origin/main", "-m", "merge");
      const { ran, result } = await checks();
      return { ran, again: result.results.filter((r: { reused?: boolean }) => !r.reused).map((r: { check: string }) => r.check) };
    };
    expect(await mainMoves("mac/B.swift")).toEqual({ ran: [], again: [] });
    // Two sides can merge cleanly and still not fit together: that's a typecheck or a compile, not a retest.
    expect(await mainMoves("src/lib/b.ts")).toEqual({ ran: ["typecheck"], again: ["typecheck"] });
    expect(await mainMoves("ios/PadSync/B.swift")).toEqual({ ran: [], again: ["ios-build"] });
    expect(events().join("\n")).not.toMatch(/boot|native-harness|dev:/);
  }, 30_000);

  it("keeps the simulator passes when main moves elsewhere, but not when it touches the change", async () => {
    const { git, main, cwd, commit, push, checks } = repository();
    commit(cwd, "ios/PadSync/A.swift", "a");
    commit(cwd, "docs/developer/06-ios.md", "mine");
    const first = await checks("thread", "--full");
    expect(first.ran).toContain("check:native-harness");
    commit(main, "ios/PadSync/B.swift", "b");
    push();
    git(cwd, "merge", "-q", "origin/main", "-m", "merge");
    const merged = await checks("thread", "--full");
    expect(merged.ran).not.toContain("check:native-harness");
    const by = Object.fromEntries(merged.result.results.map((r: { check: string }) => [r.check, r]));
    expect(by["native-harness"]).toMatchObject({ ok: true, reused: true });
    // Both sides changed Swift, so the two must still compile together.
    expect(by["ios-build"]).toMatchObject({ ok: true });
    expect(by["ios-build"].reused).toBeUndefined();
    commit(main, "ios/PadSync/A.swift", "a");
    commit(main, "ios/PadSync/A.swift", "theirs");
    push();
    git(cwd, "merge", "-q", "-X", "ours", "origin/main", "-m", "merge");
    commit(cwd, "ios/PadSync/A.swift", "both");
    expect((await checks("thread", "--full")).ran).toContain("check:native-harness");
  }, 30_000);

  it("stops this worktree's older run when newer code makes it pointless, and cleans up after it", async () => {
    const { options, cwd, write, checks, events } = repository();
    write(cwd, "ios/PadSync/A.swift", "a");
    // The older run's harness would take a minute, in a grandchild that npm doesn't pass signals to.
    stub("npm", `echo "$ID $*" >> "$HOME/events"
      case "$*" in *native-harness*) if test -f "$HOME/slow"; then sh -c 'echo $$ > "$HOME/grandchild"; exec sleep 60'; fi;; esac`);
    writeFileSync(join(home, "slow"), "");
    const older = run(process.execPath, [verify, "--run", "--full"], options("thread")).then(() => null, (error) => error);
    for (let i = 0; i < 400 && !existsSync(join(home, "grandchild")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    const grandchild = Number(readFileSync(join(home, "grandchild"), "utf8"));
    rmSync(join(home, "slow"));
    write(cwd, "ios/PadSync/A.swift", "b");
    const newer = await checks("thread", "--full");
    expect(newer.result.ok).toBe(true);
    const stopped = await older;
    expect(stopped.code).toBe(1);
    expect(JSON.parse(stopped.stdout.trim().split("\n").pop()).next[0]).toMatch(/newer verification/);
    expect(() => process.kill(grandchild, 0)).toThrow();
    expect(events().filter((l) => l === "stop managed")).toHaveLength(2);
    expect(readdirSync(join(home, ".padsync/verify-runs"))).toEqual([]);
  }, 40_000);

  it("leaves the queue when stopped", async () => {
    const options = fixture();
    const holder = run(process.execPath, script(`
      import { simulatorLane } from "${locks}";
      import { existsSync, writeFileSync } from "node:fs";
      const release = await simulatorLane();
      writeFileSync(process.env.HOME + "/held", "");
      while (!existsSync(process.env.HOME + "/release")) await new Promise((resolve) => setTimeout(resolve, 25));
      release();
    `), options("holder"));
    for (let i = 0; i < 200 && !existsSync(join(home, "held")); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    const waiting = execFile(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"], options("waiter"));
    const left = new Promise((resolve) => waiting.once("exit", (code) => resolve(code)));
    await new Promise((resolve) => setTimeout(resolve, 800));
    const from = Date.now();
    waiting.kill("SIGTERM");
    expect(await left).toBe(1);
    expect(Date.now() - from).toBeLessThan(2000);
    writeFileSync(join(home, "release"), "");
    await holder;
  }, 15_000);
});

describe("how much runs at once", () => {
  const mac = { cpu: 40, cores: 18, memory: 55, pressure: 1, gb: 24, disk: 40 };
  const build = { cores: 4, gb: 2.5 };
  const limit = limitsFrom("");

  it("starts another job only with CPU, memory and disk to spare", () => {
    expect(shortOf(mac, build, limit)).toBeNull();
    expect(shortOf({ ...mac, cpu: 65 }, build, limit)).toMatch(/CPU is 65% busy/);
    expect(shortOf({ ...mac, memory: 33 }, build, limit)).toMatch(/8 GB of memory/);
    expect(shortOf({ ...mac, pressure: 2 }, build, limit)).toMatch(/memory/);
    expect(shortOf({ ...mac, disk: 9 }, build, limit)).toMatch(/9 GB of disk/);
  });

  it("takes the owner's limits, and the defaults for anything else in the file", () => {
    expect(limitsFrom('{"simulator": 1, "vitest": 0, "cpu": 70, "apple-build": "many"}')).toEqual({ ...limit, cpu: 70, slots: { ...limit.slots, simulator: 1, vitest: 1 } });
    expect(limitsFrom("not json")).toEqual(limit);
  });

  it("knows which folder a build writes to", () => {
    expect(buildFolder(["-scheme", "A", "-derivedDataPath", "build"], "/w/ios")).toBe("/w/ios/build");
    expect(buildFolder(["test", "--package-path", "ios/Packages/PadData"], "/w")).toBe("/w/ios/Packages/PadData");
    expect(buildFolder(["build"], "/w/mac")).toBe("/w/mac");
  });
});

describe("which earlier results count", () => {
  const pass = { own: ["docs/a.md", "ios/A.swift"] };
  const survives = (now: string[], differs: string[]) => survivesMerge(pass, { own: now }, differs, RULES.rerunAll);

  it("carries a device pass over main's other files and docs only", () => {
    expect(survives(["docs/a.md", "ios/A.swift"], ["ios/B.swift", "docs/a.md"])).toBe(true);
    expect(survives(["ios/A.swift"], ["src/lib/sync.ts"])).toBe(true);
    expect(survives(["ios/A.swift"], ["ios/A.swift"])).toBe(false);
    expect(survives(["ios/A.swift", "ios/C.swift"], ["ios/C.swift"])).toBe(false);
    for (const shared of ["package-lock.json", "worker/package.json", "ios/project.yml", "scripts/two-device/devices.mjs"]) expect(survives(["ios/A.swift"], [shared])).toBe(false);
    expect(survivesMerge({ own: [] }, { own: [] }, [], RULES.rerunAll)).toBe(false);
    // Unless main changed something this check reads.
    for (const [file, stands] of [["src/a.ts", false], ["ios/B.swift", true]] as const) expect(survivesMerge(pass, pass, [file], RULES.rerunAll, RULES.checks.typecheck.recheck)).toBe(stands);
  });

  it("replaces an older run only for the same worktree, other code and nothing left out", () => {
    const mine = { repo: "/a", tree: "2", at: 2, checks: ["unit", "native-harness"] };
    const older = { repo: "/a", tree: "1", at: 1, checks: ["unit"] };
    expect(supersedes(mine, older)).toBe(true);
    expect(supersedes(mine, { ...older, repo: "/b" })).toBe(false);
    expect(supersedes(mine, { ...older, tree: "2" })).toBe(false);
    expect(supersedes(mine, { ...older, tree: null })).toBe(false);
    expect(supersedes(mine, { ...older, at: 3 })).toBe(false);
    expect(supersedes(mine, { ...older, checks: ["unit", "upgrade"] })).toBe(false);
  });
});
