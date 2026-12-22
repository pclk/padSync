// Real verifier processes and kernel locks, with private HOME and stub Apple tools.
// No simulator, installed app, personal lock, or project build is touched.
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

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
  function fixture() {
    home = mkdtempSync(join(tmpdir(), "padsync-limits-"));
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
    const omitted = plan("--files", "ios/PadSync/Store/Example.swift", "--skip", "ios-unit",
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

  it("keeps the browser batch outside a native run in another worktree", async () => {
    const options = fixture();
    const locks = pathToFileURL(join(root, "scripts/host-lock.mjs")).href;
    const web = `
      import { deviceCheckLock } from "${locks}";
      import { appendFileSync } from "node:fs";
      const release = await deviceCheckLock();
      appendFileSync(process.env.HOME + "/events", "web start\\n");
      await new Promise(resolve => setTimeout(resolve, 150));
      appendFileSync(process.env.HOME + "/events", "web end\\n");
      release();
    `;
    stub("npm", 'echo "native" >> "$HOME/events"; sleep 0.15');
    await Promise.all([
      run(process.execPath, ["--input-type=module", "-e", web], options("web")),
      run(process.execPath, [verify, "--run", "--base", "HEAD", "--files", "README.md", "--only", "native-harness"],
        options("native")),
    ]);
    const batch = ["web start", "web end"];
    const native = ["create", "native", "stop managed"];
    expect([[...batch, ...native], [...native, ...batch]]).toContainEqual(log());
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
});
