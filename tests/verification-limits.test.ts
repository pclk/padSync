// Real verifier processes and kernel locks, with private HOME and stub Apple tools.
// No simulator, installed app, personal lock, or project build is touched.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { supersedes, survivesMerge } from "../.claude/skills/verify/scripts/history.mjs";
import { RULES } from "../.claude/skills/verify/scripts/verify.mjs";
import { buildFolder, limitsFrom, shortOf } from "../scripts/host-lock.mjs";
import { baseDevice } from "../scripts/two-device/sim-pool.mjs";

const root = join(import.meta.dirname, "..");
const verify = join(root, ".claude/skills/verify/scripts/verify.mjs");
const run = promisify(execFile);
const plan = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [
  verify, "--base", "HEAD", "--json-only", ...args,
], { encoding: "utf8" }));

it("combines repeated list flags with comma lists and inline values", () => {
  const result = plan("--files", "README.md", "--only", "unit,lint", "--only=typecheck",
    "--skip", "unit", "--skip=lint");
  expect(result.skipped.map((x: { check: string }) => x.check)).toEqual(["unit", "lint"]);
  expect(result.plan.map((x: { check: string }) => x.check)).toEqual(["typecheck"]);
});

it("copies the phone the checks are written for, not whichever has the newest runtime to itself", () => {
  const device = (name: string) => ({ name, udid: name, deviceTypeIdentifier: name });
  const shared = [device("iPad Pro 13-inch (M5)"), device("iPhone Air"), device("iPhone 18 Pro"), device("iPhone 18 Pro Max")];
  const installed = { "iOS-27-1": [device("iPhone 18 Pro")], "iOS-27-2": shared, "iOS-27-2-iPhone19-4": [device("iPhone Duo")] };
  expect(baseDevice(installed, "iPhone")).toEqual({ runtime: "iOS-27-2", name: "iPhone 18 Pro", type: "iPhone 18 Pro" });
  expect(baseDevice(installed, "iPad")).toMatchObject({ runtime: "iOS-27-2", name: "iPad Pro 13-inch (M5)" });
  // A later Xcode without it: another Pro, then any phone at all.
  expect(baseDevice({ ...installed, "iOS-27-1": [], "iOS-27-2": [device("iPhone 19 Pro")] }, "iPhone")).toMatchObject({ name: "iPhone 19 Pro" });
  expect(baseDevice({ "iOS-27-2-iPhone19-4": [device("iPhone Duo")] }, "iPhone")).toMatchObject({ name: "iPhone Duo" });
  expect(baseDevice({ "watchOS-13-0": [device("iPhone 18 Pro")] }, "iPhone")).toBeUndefined();
});

describe.runIf(process.platform === "darwin")("Mac verification limits", () => {
  const locks = pathToFileURL(join(root, "scripts/host-lock.mjs")).href;
  const script = (source: string) => ["--input-type=module", "-e", source];

  /** One slot in each lane unless a test says otherwise, whatever this Mac is doing meanwhile. */
  function fixture(limits: Record<string, number> = {}) {
    const home = mkdtempSync(join(tmpdir(), "padsync-limits-"));
    mkdirSync(join(home, ".padsync"));
    writeFileSync(join(home, ".padsync/limits.json"), JSON.stringify({ simulator: 1, "browser-checks": 1, "apple-build": 1, vitest: 1, cpu: 1000, memory: 0, disk: 0, ...limits }));
    const log = () => readFileSync(join(home, "events"), "utf8").trim().split("\n");
    const stub = (name: string, body: string) => writeFileSync(join(home, name), "#!/bin/sh\nset -eu\n" + body, { mode: 0o755 });
    const options = (id: string) => {
      const cwd = join(home, "worktrees", id);
      mkdirSync(cwd, { recursive: true });
      return { cwd, timeout: 15000, env: {
        ...process.env, HOME: home, PATH: home + ":" + process.env.PATH,
        SIMULATOR_ID: "", PADSYNC_SIMULATOR_LEASE: "", PADSYNC_REPO: cwd, ID: id,
        PADSYNC_HOST_LOCK_SETTLE_MS: "50", PADSYNC_HOST_LOCK_SAMPLE_MS: "50", PADSYNC_HOST_LOCK_RETRY_MS: "50",
      } };
    };
    const cleanup = () => rmSync(home, { recursive: true, force: true });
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
    return { home, options, log, stub, cleanup };
  }

  /** A browser batch in another worktree: takes the browser lane, logs, runs `body`, lets go. */
  const browserBatch = (id: string, body: string) => `
    import { browserLane } from "${locks}";
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const log = (text) => appendFileSync(process.env.HOME + "/events", "${id} " + text + "\\n");
    const seen = async (text) => {
      for (let i = 0; i < 200; i++) {
        if (existsSync(process.env.HOME + "/events") && readFileSync(process.env.HOME + "/events", "utf8").includes(text)) return;
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
      throw new Error("never saw " + text);
    };
    const release = await browserLane();
    log("start");
    ${body}
    log("end");
    release();
  `;

  /** Builds in folders of their own, each open until `together` have started; most open at once, and what they said. */
  async function builds(f: ReturnType<typeof fixture>, cwds: string[], together: number) {
    f.stub("xcodebuild", `
      echo "start" >> "$HOME/events"
      for i in $(seq 240); do if test "$(grep -c start "$HOME/events")" -ge ${together}; then break; fi; sleep 0.025; done
      sleep 0.4
      echo "end" >> "$HOME/events"`);
    const said = await Promise.all(cwds.map((cwd) => run(join(root, "scripts/apple-build.sh"), ["build"], { ...f.options(cwd), timeout: 30_000 })));
    let open = 0;
    return { most: Math.max(...f.log().map((l) => (open += l === "start" ? 1 : -1))), stderr: said.map((r) => r.stderr).join("") };
  }

  it.concurrent("runs as many builds at once as there are slots, and no more", async () => {
    const f = fixture({ "apple-build": 2 });
    try {
      expect((await builds(f, ["a", "b", "c"], 2)).most).toBe(2);
    } finally {
      f.cleanup();
    }
  }, 30_000);

  it.concurrent("starts no second build on a busy Mac, but always lets one run", async () => {
    const f = fixture({ "apple-build": 3, cpu: 0 });
    try {
      const { most, stderr } = await builds(f, ["a", "b"], 1);
      expect(most).toBe(1);
      expect(f.log()).toHaveLength(4);
      expect(stderr).toMatch(/Waiting to start another apple-build job: the CPU is \d+% busy/);
    } finally {
      f.cleanup();
    }
  }, 30_000);

  it.concurrent("never runs two builds in one folder", async () => {
    const f = fixture({ "apple-build": 2 });
    try {
      expect((await builds(f, ["a", "a"], 1)).most).toBe(1);
    } finally {
      f.cleanup();
    }
  }, 30_000);

  it.concurrent("gives each simulator slot its own iPad, and counts an older checkout's run as the first", async () => {
    const f = fixture({ simulator: 2 });
    try {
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
      `), { ...f.options("both"), timeout: 30_000 }).then(({ stderr }) => expect(stderr).toContain("managed managed-2"));
      expect(f.log()).toEqual(["create 2", "create", "stop managed", "stop managed-2"]);
    } finally {
      f.cleanup();
    }
  }, 30_000);

  // Real repositories, so a pass is remembered for the content it was earned on.
  function repository() {
    const f = fixture();
    const { home, options, log, stub, cleanup } = f;
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
    const main = options("main").cwd;
    git(main, "init", "-q", "-b", "main");
    const write = (cwd: string, file: string, text: string) => { mkdirSync(join(cwd, file, ".."), { recursive: true }); writeFileSync(join(cwd, file), text); };
    const commit = (cwd: string, file: string, text: string) => { write(cwd, file, text); git(cwd, "add", "-A"); git(cwd, "commit", "-qm", file); };
    const push = () => git(main, "update-ref", "refs/remotes/origin/main", "HEAD");
    mkdirSync(join(main, "scripts"));
    writeFileSync(join(main, "scripts/apple-build.sh"), "#!/bin/sh\n", { mode: 0o755 });
    write(main, "scripts/xcodegen-if-stale.mjs", "");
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
    return { home, options, stub, cleanup, git, main, cwd, write, commit, push, checks, events };
  }

  it.concurrent("queues two worktrees, reuses one owned iPad and shuts down once per batch", async () => {
    const f = fixture();
    try {
      f.stub("npm", `
        test "$SIMULATOR_ID" = "$PADSYNC_SIMULATOR_LEASE"
        echo "$ID $2 $SIMULATOR_ID" >> "$HOME/events"
        sleep 0.04`);
      const verifyIn = (id: string) => run(process.execPath, [
        verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness,native-recovery,upgrade",
      ], f.options(id));
      await Promise.all([verifyIn("one"), verifyIn("two")]);
      const events = f.log();
      const batch = (id: string) => [id + " check:native-recovery managed", id + " check:native-harness managed",
        id + " check:upgrade managed", "stop managed"];
      const first = events[1].split(" ")[0];
      expect(events).toEqual(["create", ...batch(first), ...batch(first === "one" ? "two" : "one")]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("releases on failure, respects explicit destinations and skips all four repeated exclusions", async () => {
    const f = fixture();
    try {
      const omitted = plan("--full", "--files", "ios/PadSync/Store/Example.swift", "--skip", "ios-unit",
        "--skip", "native-recovery", "--skip", "native-harness", "--skip", "upgrade");
      expect(omitted.plan).toEqual([]);
      expect(omitted.skipped).toHaveLength(4);
      f.stub("npm", 'echo "$SIMULATOR_ID" >> "$HOME/events"; exit 1');
      const args = [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"];
      await expect(run(process.execPath, args, f.options("failure"))).rejects.toMatchObject({ code: 1 });
      const explicit = f.options("explicit");
      explicit.env.SIMULATOR_ID = "override";
      await expect(run(process.execPath, args, explicit)).rejects.toMatchObject({ code: 1 });
      expect(f.log()).toEqual(["create", "managed", "stop managed", "override"]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("holds one slot across a legacy benchmark and its nested harness, even on failure", async () => {
    const f = fixture();
    try {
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
      f.stub("npm", 'echo "verify $SIMULATOR_ID" >> "$HOME/events"; sleep 0.04');
      await Promise.all([
        expect(run(process.execPath, [suite, "--", process.execPath, "--input-type=module", "-e", benchmark],
          f.options("legacy"))).rejects.toMatchObject({ code: 17 }),
        run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"],
          f.options("current")),
      ]);
      const [created, first, stop, second, last] = f.log();
      expect([created, stop, last]).toEqual(["create", "stop managed", "stop managed"]);
      expect([first, second].sort()).toEqual(["legacy managed managed", "verify managed"]);
      expect(f.log()).toHaveLength(5);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("lets a browser batch finish during another worktree's simulator run", async () => {
    const f = fixture();
    try {
      // The iPad check only ends once the browser batch has: one shared slot would hang here.
      f.stub("npm", `
        echo "native start" >> "$HOME/events"
        for i in $(seq 200); do if grep -q "web end" "$HOME/events"; then echo "native end" >> "$HOME/events"; exit 0; fi; sleep 0.015; done
        exit 1`);
      await Promise.all([
        run(process.execPath, script(browserBatch("web", 'await seen("native start");')), f.options("web")),
        run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"], f.options("native")),
      ]);
      expect(f.log().filter((l) => l.startsWith("web ") || l.startsWith("native ")).slice(-2)).toEqual(["web end", "native end"]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("does a run's browser checks before giving up the simulator lane, with the iPad off", async () => {
    const f = fixture();
    try {
      const { cwd, ...rest } = f.options("mixed");
      const { chrome } = await import("../scripts/two-device/devices.mjs");
      Object.assign(rest.env, { CHROME: chrome() });
      mkdirSync(join(cwd, "worker"));
      writeFileSync(join(cwd, "worker/.dev.vars"), "");
      mkdirSync(join(cwd, "scripts/two-device"), { recursive: true });
      writeFileSync(join(cwd, "scripts/two-device/serve.mjs"), 'process.send({ base: "http://127.0.0.1:9" }); setInterval(() => {}, 1000);');
      writeFileSync(join(cwd, "scripts/two-device/check.mjs"), 'import { appendFileSync } from "node:fs"; appendFileSync(process.env.HOME + "/events", "browser\\n");');
      // The rival joins the queue during the iPad check, where a second trip through the queue would lose to it.
      f.stub("npm", 'case "$*" in *native-harness*) echo native >> "$HOME/events"; sleep 0.25;; esac');
      const rival = async () => {
        for (let i = 0; i < 400 && !(existsSync(join(f.home, "events")) && f.log().includes("native")); i++) await new Promise((resolve) => setTimeout(resolve, 15));
        await run(process.execPath, script(`
          import { simulatorLane } from "${locks}";
          import { appendFileSync } from "node:fs";
          const release = await simulatorLane();
          appendFileSync(process.env.HOME + "/events", "rival\\n");
          release();
        `), f.options("rival"));
      };
      await Promise.all([
        run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness,dev:check"], { cwd, ...rest }),
        rival(),
      ]);
      expect(f.log()).toEqual(["create", "native", "stop managed", "browser", "rival"]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("runs one browser batch at a time", async () => {
    const f = fixture();
    try {
      const pause = "await new Promise((resolve) => setTimeout(resolve, 60));";
      await Promise.all(["one", "two"].map((id) => run(process.execPath, script(browserBatch(id, pause)), f.options(id))));
      const batch = (id: string) => [`${id} start`, `${id} end`];
      expect([[...batch("one"), ...batch("two")], [...batch("two"), ...batch("one")]]).toContainEqual(f.log());
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("waits for a live old-style clone before allocating and leaves it untouched", async () => {
    const f = fixture();
    try {
      f.stub("xcrun", `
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
      await run(process.execPath, [join(root, "scripts/two-device/sim-suite.mjs"), "--", "/usr/bin/true"], f.options("next"));
      expect(f.log()).toEqual(["found", "clear", "create", "stop managed"]);
    } finally {
      f.cleanup();
    }
  }, 15000);

  it.concurrent("uses the managed device for profiling and releases it if app setup fails", async () => {
    const f = fixture();
    try {
      f.stub("plutil", 'echo setup >> "$HOME/events"; exit 1');
      await expect(run(process.execPath, [join(root, "scripts/profile-ipad.mjs"), "run", "--app", "missing.app"],
        f.options("profile"))).rejects.toMatchObject({ code: 1 });
      expect(f.log()).toEqual(["create", "setup", "stop managed"]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("runs a tour against an older checkout without borrowing personal devices or keeping both booted", async () => {
    const f = fixture();
    try {
      const opts = f.options("tour");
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
      expect(f.log()).toEqual(["create", "seed managed", "stop managed", "create phone",
        "launch managed-phone local.app", "closed", "stop managed-phone"]);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("sleeps while queued instead of spending a CPU core on lock contention", async () => {
    const f = fixture();
    try {
      // Include CPU time of the lock helpers. Checking only the waiting Node
      // process misses macOS lockf's busy loop in descriptor mode.
      const { stderr } = await run("/usr/bin/time", ["-p", process.execPath, "--input-type=module", "-e", `
        import { hostLock } from "${locks}";
        const release = await hostLock("simulator");
        let held = true;
        setTimeout(() => { held = false; release(); }, 350);
        const next = await hostLock("simulator");
        if (held) throw new Error("acquired a held lock");
        next();
      `], f.options("waiter"));
      const seconds = (key: string) => Number(stderr.match(new RegExp("^" + key + " +([0-9.]+)", "m"))?.[1]);
      expect(seconds("user") + seconds("sys")).toBeLessThan(0.6);
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("allows the next checkout to proceed if a lock owner exits abruptly", async () => {
    const f = fixture();
    try {
      const args = ["--input-type=module", "-e", `
        import { hostLock } from "${locks}";
        await hostLock("simulator");
        process.exit(0);
      `];
      await run(process.execPath, args, f.options("abandoned"));
      await run(process.execPath, args, f.options("next"));
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("serializes Xcode and Swift compiles with -jobs 4 and shared cache while running swift test unlocked", async () => {
    const f = fixture();
    try {
      const build = join(root, "scripts/apple-build.sh");
      f.stub("xcodebuild", `echo "$ID compile-start $*" >> "$HOME/events"
        sleep 0.06
        echo "$ID compile-end" >> "$HOME/events"
        exit "$RESULT"`);
      f.stub("swift", `if test "$1" = "build"; then
          echo "$ID build-start $*" >> "$HOME/events"
          sleep 0.06
          echo "$ID build-end" >> "$HOME/events"
        else
          echo "$ID test-run $*" >> "$HOME/events"
        fi
        exit "$RESULT"`);
      const a = f.options("xcode"), b = f.options("swift");
      const results = await Promise.allSettled([
        run(build, ["build", "-scheme", "A B"], { ...a, env: { ...a.env, RESULT: "17" } }),
        run(build, ["swift-test", "--package-path", "pkg"], { ...b, env: { ...b.env, RESULT: "0" } }),
      ]);
      expect(results[0]).toMatchObject({ status: "rejected", reason: { code: 17 } });
      expect(results[1].status).toBe("fulfilled");
      const events = f.log();
      const cache = join(f.home, ".padsync/spm-cache");
      const xcodeStart = events.findIndex((e) => e.startsWith("xcode compile-start "));
      const xcodeEnd = events.indexOf("xcode compile-end");
      const swiftStart = events.findIndex((e) => e.startsWith("swift build-start "));
      const swiftEnd = events.indexOf("swift build-end");
      const swiftTestIdx = events.findIndex((e) => e.startsWith("swift test-run "));
      expect(events[xcodeStart]).toContain("xcode compile-start -jobs 4 build -scheme A B");
      expect(events[xcodeStart]).toContain(`-clonedSourcePackagesDirPath ${cache}`);
      expect(events[swiftStart]).toContain(`build --build-tests --jobs 4 --cache-path ${cache} --package-path pkg`);
      expect(events[swiftTestIdx]).toContain(`test --skip-build --parallel --cache-path ${cache} --package-path pkg`);
      expect(swiftTestIdx).toBeGreaterThan(swiftEnd);
      // Compile sections must never overlap.
      expect(xcodeEnd < swiftStart || swiftEnd < xcodeStart).toBe(true);

      // swift-test-only and non-PadSyncMac test-without-building must run even while apple-build is held.
      const holder = run(process.execPath, script(`
        import { hostLock } from "${locks}";
        import { existsSync, writeFileSync } from "node:fs";
        const release = await hostLock("apple-build");
        writeFileSync(process.env.HOME + "/held", "");
        while (!existsSync(process.env.HOME + "/release")) await new Promise((resolve) => setTimeout(resolve, 15));
        release();
      `), f.options("holder"));
      for (let i = 0; i < 200 && !existsSync(join(f.home, "held")); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      const t0 = Date.now();
      await run(build, ["swift-test-only", "--package-path", "pkg"], { ...b, env: { ...b.env, RESULT: "0" } });
      await run(build, ["test-without-building", "-scheme", "PadSync"], { ...a, env: { ...a.env, RESULT: "0" } });
      expect(Date.now() - t0).toBeLessThan(1500);
      writeFileSync(join(f.home, "release"), "");
      await holder;

      // PadSyncMac test-without-building must still serialize on mac-window.
      const winHolder = run(process.execPath, script(`
        import { hostLock } from "${locks}";
        import { writeFileSync } from "node:fs";
        const release = await hostLock("mac-window");
        writeFileSync(process.env.HOME + "/win-held", "");
        await new Promise((resolve) => setTimeout(resolve, 250));
        writeFileSync(process.env.HOME + "/win-released", "");
        release();
      `), f.options("win-holder"));
      for (let i = 0; i < 200 && !existsSync(join(f.home, "win-held")); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      const tWin = Date.now();
      await run(build, ["test-without-building", "-scheme", "PadSyncMac"], { ...a, env: { ...a.env, RESULT: "0" } });
      expect(Date.now() - tWin).toBeGreaterThanOrEqual(180);
      expect(existsSync(join(f.home, "win-released"))).toBe(true);
      await winHolder;
    } finally {
      f.cleanup();
    }
  });

  it.concurrent("skips what passed on identical code, in any worktree, and runs it again after an edit", async () => {
    const r = repository();
    try {
      r.write(r.cwd, "bridge/a.ts", "a");
      const first = await r.checks();
      expect(first.ran.sort()).toEqual(["lint", "typecheck"]);
      expect((await r.checks("thread", "--full")).ran).toEqual(["test"]);
      const again = await r.checks();
      expect(again.ran).toEqual([]);
      expect(again.result.ok).toBe(true);
      expect(again.result.results.every((x: { reused?: boolean; detail: string }) => x.reused && /identical code/.test(x.detail))).toBe(true);
      // Committing changes no content, and neither does checking the commit out elsewhere.
      r.git(r.cwd, "add", "-A");
      r.git(r.cwd, "commit", "-qm", "a");
      expect((await r.checks()).ran).toEqual([]);
      r.git(r.cwd, "worktree", "add", "-q", "--detach", join(r.home, "worktrees", "merge"), "HEAD");
      expect((await r.checks("merge")).ran).toEqual([]);
      // Asked for by name, or fresh, it runs.
      expect((await r.checks("thread", "--only", "lint")).ran).toEqual(["lint"]);
      expect((await r.checks("thread", "--fresh")).ran).toHaveLength(2);
      r.write(r.cwd, "bridge/a.ts", "b");
      expect((await r.checks()).ran).toHaveLength(2);
    } finally {
      r.cleanup();
    }
  }, 30_000);

  it.concurrent("doesn't remember a failure, or a pass whose files changed while it ran", async () => {
    const r = repository();
    try {
      r.write(r.cwd, "bridge/a.ts", "a");
      r.stub("npm", 'echo "$ID $*" >> "$HOME/events"; exit 1');
      await expect(r.checks()).rejects.toMatchObject({ code: 1 });
      r.stub("npm", `echo "$ID $*" >> "$HOME/events"; echo "$*" >> ${JSON.stringify(join(r.cwd, "bridge/a.ts"))}`);
      expect((await r.checks()).ran).toHaveLength(2);
      r.stub("npm", 'echo "$ID $*" >> "$HOME/events"');
      expect((await r.checks()).ran).toHaveLength(2);
    } finally {
      r.cleanup();
    }
  }, 30_000);

  it.concurrent("repeats almost nothing after a commit or a merge of main, and never takes a device lane", async () => {
    const r = repository();
    try {
      r.write(r.cwd, "bridge/a.ts", "a");
      r.write(r.cwd, "ios/PadSync/A.swift", "a");
      const first = await r.checks();
      expect(first.ran.sort()).toEqual(["lint", "typecheck"]);
      expect(first.result.results.map((x: { check: string }) => x.check)).toContain("ios-build");
      expect(first.result.optional.map((o: { check: string }) => o.check)).toEqual(["ios-unit", "native-harness"]);
      expect(first.result.next[0]).toMatch(/run that one/);
      r.commit(r.cwd, "ios/PadSync/A.swift", "a");
      const mainMoves = async (file: string) => {
        r.commit(r.main, file, "theirs");
        r.push();
        r.git(r.cwd, "merge", "-q", "origin/main", "-m", "merge");
        const { ran, result } = await r.checks();
        return { ran, again: result.results.filter((x: { reused?: boolean }) => !x.reused).map((x: { check: string }) => x.check) };
      };
      expect(await mainMoves("mac/B.swift")).toEqual({ ran: [], again: [] });
      // Two sides can merge cleanly and still not fit together: that's a typecheck or a compile, not a retest.
      expect(await mainMoves("src/lib/b.ts")).toEqual({ ran: ["typecheck"], again: ["typecheck"] });
      expect(await mainMoves("ios/PadSync/B.swift")).toEqual({ ran: [], again: ["ios-build"] });
      expect(r.events().join("\n")).not.toMatch(/boot|native-harness|dev:/);
    } finally {
      r.cleanup();
    }
  }, 30_000);

  it.concurrent("keeps the simulator passes when main moves elsewhere, but not when it touches the change", async () => {
    const r = repository();
    try {
      r.commit(r.cwd, "ios/PadSync/A.swift", "a");
      r.commit(r.cwd, "docs/developer/06-ios.md", "mine");
      const first = await r.checks("thread", "--full");
      expect(first.ran).toContain("check:native-harness");
      r.commit(r.main, "ios/PadSync/B.swift", "b");
      r.push();
      r.git(r.cwd, "merge", "-q", "origin/main", "-m", "merge");
      const merged = await r.checks("thread", "--full");
      expect(merged.ran).not.toContain("check:native-harness");
      const by = Object.fromEntries(merged.result.results.map((x: { check: string }) => [x.check, x]));
      expect(by["native-harness"]).toMatchObject({ ok: true, reused: true });
      // Both sides changed Swift, so the two must still compile together.
      expect(by["ios-build"]).toMatchObject({ ok: true });
      expect(by["ios-build"].reused).toBeUndefined();
      r.commit(r.main, "ios/PadSync/A.swift", "a");
      r.commit(r.main, "ios/PadSync/A.swift", "theirs");
      r.push();
      r.git(r.cwd, "merge", "-q", "-X", "ours", "origin/main", "-m", "merge");
      r.commit(r.cwd, "ios/PadSync/A.swift", "both");
      expect((await r.checks("thread", "--full")).ran).toContain("check:native-harness");
    } finally {
      r.cleanup();
    }
  }, 30_000);

  it.concurrent("stops this worktree's older run when newer code makes it pointless, and cleans up after it", async () => {
    const r = repository();
    try {
      r.write(r.cwd, "ios/PadSync/A.swift", "a");
      // The older run's harness would take a minute, in a grandchild that npm doesn't pass signals to.
      r.stub("npm", `echo "$ID $*" >> "$HOME/events"
        case "$*" in *native-harness*) if test -f "$HOME/slow"; then sh -c 'echo $$ > "$HOME/grandchild"; exec sleep 60'; fi;; esac`);
      writeFileSync(join(r.home, "slow"), "");
      const older = run(process.execPath, [verify, "--run", "--full"], r.options("thread")).then(() => null, (error) => error);
      for (let i = 0; i < 400 && !existsSync(join(r.home, "grandchild")); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      const grandchild = Number(readFileSync(join(r.home, "grandchild"), "utf8"));
      rmSync(join(r.home, "slow"));
      r.write(r.cwd, "ios/PadSync/A.swift", "b");
      const newer = await r.checks("thread", "--full");
      expect(newer.result.ok).toBe(true);
      const stopped = await older;
      expect(stopped.code).toBe(1);
      expect(JSON.parse(stopped.stdout.trim().split("\n").pop()).next[0]).toMatch(/newer verification/);
      expect(() => process.kill(grandchild, 0)).toThrow();
      expect(r.events().filter((l) => l === "stop managed")).toHaveLength(2);
      expect(readdirSync(join(r.home, ".padsync/verify-runs"))).toEqual([]);
    } finally {
      r.cleanup();
    }
  }, 40_000);

  it.concurrent("leaves the queue when stopped", async () => {
    const f = fixture();
    try {
      const holder = run(process.execPath, script(`
        import { simulatorLane } from "${locks}";
        import { existsSync, writeFileSync } from "node:fs";
        const release = await simulatorLane();
        writeFileSync(process.env.HOME + "/held", "");
        while (!existsSync(process.env.HOME + "/release")) await new Promise((resolve) => setTimeout(resolve, 15));
        release();
      `), f.options("holder"));
      for (let i = 0; i < 200 && !existsSync(join(f.home, "held")); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      const waiting = execFile(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"], f.options("waiter"));
      const left = new Promise((resolve) => waiting.once("exit", (code) => resolve(code)));
      const runsDir = join(f.home, ".padsync/verify-runs");
      for (let i = 0; i < 400 && !(existsSync(runsDir) && readdirSync(runsDir).length > 0); i++) await new Promise((resolve) => setTimeout(resolve, 15));
      await new Promise((resolve) => setTimeout(resolve, 150));
      const from = Date.now();
      waiting.kill("SIGTERM");
      expect(await left).toBe(1);
      expect(Date.now() - from).toBeLessThan(2000);
      writeFileSync(join(f.home, "release"), "");
      await holder;
    } finally {
      f.cleanup();
    }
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
