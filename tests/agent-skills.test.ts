import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// The agent skills' scripts (.claude/skills/*/scripts): their pure parts. The scripts run their CLI
// only when executed directly, so importing them here has no side effects.
import { parseDevices, parseXcconfig, pickDevice } from "../.claude/skills/_lib/padsync.mjs";
import { classifyFailure } from "../.claude/skills/ship/scripts/install.mjs";
import { expiryOf } from "../.claude/skills/ship/scripts/expiry.mjs";
import { idMatcher, mentions, parsePlan, summarize } from "../.claude/skills/plan-loop/scripts/plan-lib.mjs";
import { addedByFile, relatedSwiftTests, relatedTests, RULES, select } from "../.claude/skills/verify/scripts/verify.mjs";
import { SUBSYSTEMS, subsystemHashes } from "../.claude/skills/verify/scripts/history.mjs";
import { parseLedger, scenarioSteps, stabilityViolations, strokesFromRecording } from "../.claude/skills/ink-bug/scripts/ink-lib.mjs";
import { collate, deviceRoles, resolveRoster } from "../.claude/skills/panel/scripts/panel-lib.mjs";
import { compareReports, detect, hotspots, parseLatency, parseSync, STAGES, toMs } from "../.claude/skills/triage-report/scripts/triage.mjs";
import { change, monthly, totalsOf } from "../.claude/skills/cf-usage/scripts/cf-usage.mjs";
import { inkArrived, onScreen, planTour } from "../.claude/skills/screenshot-tour/scripts/tour-lib.mjs";
import { checkTerms, pathRefs } from "../.claude/skills/dev-docs-sync/scripts/docs-check.mjs";
import { deployWillRun, lastShipped, remindersFor, targetsFor } from "../.claude/skills/ship/scripts/ship-lib.mjs";

const repo = join(import.meta.dirname, "..");
const read = (p: string) => readFileSync(join(repo, p), "utf8");

describe("ship", () => {
  it("knows when deploy.yml runs (its paths filter, last match wins)", () => {
    expect(deployWillRun(["ios/PadSync/App.swift"])).toBe(false);
    expect(deployWillRun(["docs/owner-checks.md", "README.md"])).toBe(false);
    expect(deployWillRun(["docs/developer/03-sync.md"])).toBe(true);
    expect(deployWillRun(["src/lib/sync.ts", "ios/x.swift"])).toBe(true);
    expect(deployWillRun(["bridge/lib.ts"])).toBe(true);
  });

  it("deploy.yml's filter is still the one deployWillRun mirrors", () => {
    const yml = read(".github/workflows/deploy.yml");
    for (const line of ['- "**"', '- "!ios/**"', '- "!mac/**"', '- "!docs/**"', '- "!**/*.md"', '- "docs/developer/**"']) expect(yml).toContain(line);
    expect(yml).toContain("out/version.json");
  });

  it("picks targets from changed files", () => {
    expect(targetsFor(["bridge/lib.ts"]).sort()).toEqual(["bridge", "worker"]);
    expect(targetsFor(["ios/PadSync/Notebook/SectionView.swift"]).sort()).toEqual(["ipad", "iphone"]);
    expect(targetsFor(["mac/PadSyncMac/App/AppDelegate.swift"])).toEqual(["mac"]);
    expect(targetsFor(["ios/README.md"])).toEqual([]);
  });
  it("counts from the newest install, whichever command made it", () => {
    const shipped = { iphone: { sha: "old", at: "2026-12-13T07:24:52Z" }, mac: { sha: "m1", at: "2026-12-23T07:22:48Z" } };
    const installs = {
      a: { kind: "iphone", sha: "old", at: "2026-12-13T07:22:47Z" },
      b: { kind: "iphone", sha: "new+dirty", at: "2026-12-23T06:52:33Z" },
    };
    expect(lastShipped("iphone", shipped, installs)).toBe("new");
    expect(lastShipped("mac", shipped, installs)).toBe("m1");
    expect(lastShipped("ipad", shipped, installs)).toBeNull();
  });

  it("reminds about saved sync timings when defaults change", () => {
    expect(remindersFor(["src/lib/sync-policy.ts"], "+export const DEFAULT_SYNC_CONFIG")).toHaveLength(1);
    expect(remindersFor(["src/lib/sync.ts"], "")).toEqual([]);
  });

  it("sorts install failures into types with a fix", () => {
    expect(classifyFailure("ERROR: The device is locked.", "iPad").type).toBe("LOCKED");
    expect(classifyFailure("Unable to install: not enough space on device").type).toBe("NO_SPACE");
    expect(classifyFailure("the provisioning profile for com.x has expired").type).toBe("PROFILE_EXPIRED");
    expect(classifyFailure("…because it has an invalid code signature, inadequate entitlements or its profile has not been explicitly trusted by the user").type).toBe("UNTRUSTED_DEVELOPER");
    expect(classifyFailure("The maximum number of apps for free development profiles has been reached.").type).toBe("APP_LIMIT_DEVICE");
    expect(classifyFailure("Your maximum App ID limit has been reached.").type).toBe("APP_ID_LIMIT");
    const b = classifyFailure("x.swift:3:1: error: cannot find 'Foo' in scope\n** BUILD FAILED **");
    expect(b.type).toBe("BUILD_FAILED");
    expect(b.errors?.[0]).toContain("cannot find 'Foo'");
    expect(classifyFailure("??").type).toBe("UNKNOWN");
    expect(classifyFailure("The device is locked.").retry).toBe(true);
  });

  it("reads devicectl's JSON and picks a device", () => {
    const json = { result: { devices: [
      { identifier: "A", connectionProperties: { transportType: "localNetwork", pairingState: "paired" }, deviceProperties: { name: "Wei Heng", bootState: "booted", developerModeStatus: "enabled", osVersionNumber: "27.2" }, hardwareProperties: { deviceType: "iPhone", marketingName: "iPhone 16 Pro", reality: "physical", udid: "u1" } },
      { identifier: "B", connectionProperties: { transportType: "wired", pairingState: "paired" }, deviceProperties: { name: "Wei Heng (2)" }, hardwareProperties: { deviceType: "iPhone", marketingName: "iPhone 18 Pro Max", reality: "physical", udid: "u2" } },
      { identifier: "C", connectionProperties: { transportType: "localNetwork" }, deviceProperties: { name: "iPad (70)" }, hardwareProperties: { deviceType: "iPad", marketingName: "iPad Pro 13-inch (M4)", reality: "physical", udid: "u3" } },
      { identifier: "D", connectionProperties: { transportType: "sameMachine" }, deviceProperties: { name: "iPad Air" }, hardwareProperties: { deviceType: "iPad", marketingName: "iPad Air", reality: "simulated", udid: "u4" } },
    ] } };
    const list = parseDevices(json);
    expect(list.map((d: { connection: string }) => d.connection)).toEqual(["wifi", "usb", "wifi", "simulator"]);
    expect(pickDevice(list, "ipad")?.udid).toBe("u3");
    expect(pickDevice(list, "iphone")?.udid).toBe("u2"); // USB first
    expect(pickDevice(list, "iphone", { iphone: "iPhone 16 Pro" })?.udid).toBe("u2"); // USB still beats the default
    expect(pickDevice(list, "16 pro")?.udid).toBe("u1");
    expect(pickDevice(list, "u1")?.name).toBe("Wei Heng");
    expect(pickDevice(list, "ipad air")).toBeNull(); // simulators aren't install targets
  });

  it("reads xcconfig files", () => {
    expect(parseXcconfig("// c\nDEVELOPMENT_TEAM = Q7S3 // team\nPADSYNC_BUNDLE_ID = com.x.y\n")).toEqual({ DEVELOPMENT_TEAM: "Q7S3", PADSYNC_BUNDLE_ID: "com.x.y" });
  });

  it("warns before a free-team build expires", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    const rows = expiryOf({
      a: { name: "iPad", model: "iPad Pro", at: "2026-12-10T00:00:00Z", sha: "1", expires: "2026-12-17T00:00:00Z" },
      b: { name: "Phone", model: "iPhone", at: "2026-12-05T12:00:00Z", sha: "2" },
      c: { name: "Old", model: "iPhone", at: "2026-12-01T00:00:00Z", sha: "3" },
    }, now);
    expect(rows.map((r: { status: string }) => r.status)).toEqual(["ok", "soon", "expired"]);
  });
});

describe("plan-loop", () => {
  it("expands progress-table step ranges", () => {
    expect(idMatcher("1.1–1.6")("1.4")).toBe(true);
    expect(idMatcher("1.1–1.6")("1.7")).toBe(false);
    expect(idMatcher("3.x")("3.12")).toBe(true);
    expect(idMatcher("3.x")("4.1")).toBe(false);
    expect(idMatcher("12.1")("12.1")).toBe(true);
  });

  it("finds gate commands and files in a step", () => {
    const m = mentions("Run `npm run check:golden` and `swift test` on `src/lib/fsrs.ts` (`PadModel`).");
    expect(m.gate).toEqual(["npm run check:golden", "swift test"]);
    expect(m.files).toEqual(["src/lib/fsrs.ts"]);
  });

  it("reads checklist plans: ticked, pending, open", () => {
    const plan = `### 1.1 First\n\n**Deliver.** x. \`npm test\`\n\n### 1.2 Second\n\n**Deliver.** y.\n\n### 1.3 Third\n\n**Acceptance.** z.\n\n### Phase 1 checklist\n\n- [x] 1.1 First. Tests pass.\n- [x] 1.2 Second. Pending: the owner's device check.\n- [ ] 1.3 Third.\n`;
    const p = parsePlan(plan);
    expect(p.steps.map((s: { id: string; status: string }) => `${s.id}:${s.status}`)).toEqual(["1.1:done", "1.2:pending", "1.3:open"]);
    const s = summarize(p);
    expect(s.next.id).toBe("1.3");
    expect(s.ownerList.map((o: { id: string }) => o.id)).toEqual(["1.2"]);
    expect(p.steps[0].gate).toEqual(["npm test"]);
  });

  it("reads paragraph plans with a progress table, and ignores numbered background sections", () => {
    const plan = `## 3. Architecture\n\n### 3.1 Principles\n\nWords.\n\n## 7. Phases\n\n0.1 **Record the decisions.** Done when cited.\n\n1.1 **Store.** x\n\n1.2 **Sync.** y\n\n13.4 Physical devices: lock, unlock.\n`;
    const progress = `| Step | State | Notes |\n| --- | --- | --- |\n| 1.1–1.2 Core | done | ok |\n| 13.4 Physical | partly | the rest needs a person |\n`;
    const p = parsePlan(plan, progress);
    expect(p.steps.map((s: { id: string }) => s.id)).toEqual(["0.1", "1.1", "1.2", "13.4"]);
    expect(p.steps.find((s: { id: string }) => s.id === "0.1").status).toBe("untracked");
    expect(p.steps.find((s: { id: string }) => s.id === "13.4").status).toBe("pending");
    expect(summarize(p).complete).toBe(true);
  });

  it("reads phase plans whose phases record their checks", () => {
    const plan = `## 5. Phases\n\n**1. The window.** Menus. *Checked*: tests pass.\n\n**2. Awake.** Parking. \n`;
    const p = parsePlan(plan);
    expect(p.steps.map((s: { id: string; status: string }) => `${s.id}:${s.status}`)).toEqual(["1:done", "2:open"]);
  });
});

describe("verify", () => {
  it("deploys with one asset build and no automatic CI prerequisite", () => {
    const deploy = read(".github/workflows/deploy.yml");
    expect(deploy.match(/run: npm run build/g)).toHaveLength(1);
    expect(deploy).not.toMatch(/ci\.yml|needs: ci|download-artifact/);
    expect(deploy).toContain("run: npx cf deploy");
    expect(readdirSync(join(repo, ".github/workflows"))).not.toContain("ci.yml");
  });

  const verify = join(repo, ".claude/skills/verify/scripts/verify.mjs");

  it("runs explicit checks on a clean tree and includes their Worker build", () => {
    const args = [verify, "--files", "README.md", "--only", "dev:check"];
    const plan = JSON.parse(execFileSync(process.execPath, args, { encoding: "utf8" })).plan;
    expect(plan.map((step: { check: string }) => step.check)).toEqual(["build", "dev:check"]);
    expect(spawnSync(process.execPath, [verify, "--files", "README.md", "--only", "typo"]).status).toBe(1);
  });

  it("reports Worker startup failure immediately with the child exit code", () => {
    const root = mkdtempSync(join(tmpdir(), "verify-fixture-"));
    try {
      mkdirSync(join(root, "worker"));
      writeFileSync(join(root, "worker/.dev.vars"), "");
      mkdirSync(join(root, "scripts/two-device"), { recursive: true });
      writeFileSync(join(root, "scripts/two-device/serve.mjs"), 'console.error("fixture error"); process.exit(23);');
      const result = spawnSync(process.execPath, [verify, "--run", "--files", "README.md", "--only", "dev:check", "--skip", "build"], {
        cwd: root, env: { ...process.env, HOME: root, PADSYNC_REPO: root }, encoding: "utf8", timeout: 5000,
      });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain("Worker exited during startup (23)");
      expect(result.stdout).toContain("fixture error");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checks installer isolation when the Mac shipping path changes", () => {
    for (const name of ["ship.mjs", "install-mac.swift", "install-mac.test.mjs"]) {
      expect(select([`.claude/skills/ship/scripts/${name}`]).selected.has("mac-install")).toBe(true);
    }
  });

  it("runs both Mac shells once in full verification and keeps default runs window-free", () => {
    const files = ["mac/PadSyncMac/App/AppDelegate.swift", "src/lib/mac-app.ts", "scripts/two-device/mac-native-shell.mjs"];
    const full = select(files);
    expect([...full.selected.keys()].filter((k) => k === "mac-app")).toHaveLength(1);
    expect(full.selected.has("mac-unit")).toBe(true);
    expect(full.selected.has("build")).toBe(true);
    const quick = select(["mac/PadSyncMac/App/AppDelegate.swift"], {}, { quick: true });
    expect(quick.selected.has("mac-build")).toBe(true);
    expect(full.selected.has("mac-build")).toBe(false);
    for (const id of ["mac-app", "mac-unit", "build"]) expect(quick.selected.has(id)).toBe(false);
    expect(select(["src/lib/mac-native.ts"]).selected.has("mac-app")).toBe(true);
    expect(select(["docs/notes.md"], { "docs/notes.md": "pageAwake()" }).selected.size).toBe(0);
    expect(RULES.checks["mac-app"].cmd).toBe("npm run check:mac-app");
  });

  it("names only checks that exist, with commands that exist", () => {
    const pkg = JSON.parse(read("package.json"));
    for (const r of RULES.rules) for (const c of r.checks) expect(RULES.checks, `${r.why} → ${c}`).toHaveProperty(c);
    for (const [id, c] of Object.entries(RULES.checks as Record<string, { cmd: string }>)) {
      for (const m of c.cmd.matchAll(/npm run ([\w:-]+)/g)) expect(pkg.scripts, `${id}: npm run ${m[1]}`).toHaveProperty(m[1]);
      for (const m of c.cmd.matchAll(/node (scripts\/[\w/.-]+\.mjs)/g)) expect(() => read(m[1]), `${id}: ${m[1]}`).not.toThrow();
    }
  });

  it("selects cross-device checks for sync code and the Mac check for pageAwake", () => {
    const { selected, warnings } = select(["src/lib/sync.ts"], addedByFile("+++ b/src/lib/sync.ts\n+ if (pageAwake()) go();\n"));
    expect([...selected.keys()]).toEqual(expect.arrayContaining(["typecheck", "unit", "dev:check", "dev:live", "build", "mac-app"]));
    expect(warnings.some((w: string) => /fallback/.test(w))).toBe(true);
  });

  it("keeps devices and whole suites out of the default run, and names them as optional", () => {
    const q = select(["ios/PadSync/Store/X.swift", "src/lib/sync.ts", "src/lib/mac-app.ts", "ios/Packages/PadData/X.swift"], {}, { quick: true });
    expect([...q.selected.keys()].sort()).toEqual(["build", "golden", "ios-build", "lint", "mac-build", "ported", "typecheck", "unit-related"]);
    expect(q.optional.map((o: { check: string }) => o.check)).toEqual(expect.arrayContaining(["dev:check", "ios-unit", "native-harness", "upgrade", "mac-app", "mac-unit"]));
    // Whatever the change, the default never waits for a simulator, a second device or a Mac window.
    for (const id of q.selected.keys()) for (const kind of ["worker", "simulator", "window"]) expect(RULES.checks[id][kind], `${id} ${kind}`).toBeUndefined();
    const linux = select(["ios/PadSync/App.swift"], {}, { platform: "linux" });
    expect(linux.selected.has("ios-unit")).toBe(false);
    expect(linux.skipped.some((s: { check: string }) => s.check === "ios-unit")).toBe(true);
  });

  it("finds the tests that import a changed module without basename false positives", () => {
    const tests = {
      "tests/a.test.ts": 'import { x } from "@/lib/sync";',
      "tests/b.test.ts": 'import { y } from "@/lib/cards";',
      "tests/c.test.ts": "",
      "tests/types-only.test.ts": 'import type { T } from "@/lib/types";\nimport { type U } from "../worker/src/api/types";',
      "tests/commented.test.ts": '// import { z } from "@/lib/sync";\n/* import { w } from "@/lib/sync"; */',
      "tests/lib-types.test.ts": 'import { isKind } from "@/lib/types";',
      "tests/indirect.test.ts": 'import { helper } from "@/lib/wrapper";',
    };
    const readTest = (t: string) => tests[t as keyof typeof tests];
    // Backward-compatible 3-arg call.
    expect(relatedTests(["src/lib/sync.ts", "tests/c.test.ts"], Object.keys(tests), readTest)).toEqual(["tests/a.test.ts", "tests/c.test.ts"]);
    // Zero basename false positives (worker/src/api/types.ts does NOT match @/lib/types).
    expect(relatedTests(["worker/src/api/types.ts"], Object.keys(tests), readTest)).toEqual([]);
    // Type-only imports and comments are ignored.
    expect(relatedTests(["src/lib/types.ts"], Object.keys(tests), readTest)).toEqual(["tests/lib-types.test.ts"]);
    // Depth-2 transitive runtime imports are followed; type-only re-exports are ignored.
    const modules: Record<string, string> = {
      "src/lib/leaf.ts": "export const leaf = 1;",
      "src/lib/mid.ts": 'export { leaf } from "./leaf";',
      "src/lib/wrapper.ts": 'import { leaf } from "./mid"; export const helper = () => leaf;',
      "src/lib/type-bridge.ts": 'export type { Leaf } from "./leaf";',
      "src/lib/type-consumer.ts": 'import { type Leaf } from "./type-bridge"; export const unrelated = 2;',
    };
    const graphTests = {
      "tests/indirect.test.ts": 'import { helper } from "@/lib/wrapper";',
      "tests/type-consumer.test.ts": 'import { unrelated } from "@/lib/type-consumer";',
    };
    expect(relatedTests(["src/lib/leaf.ts"], Object.keys(graphTests), (t: string) => graphTests[t as keyof typeof graphTests], {
      moduleFiles: Object.keys(modules),
      readModule: (m: string) => modules[m] ?? null,
      exists: (p: string) => p in modules || p in graphTests,
    })).toEqual(["tests/indirect.test.ts"]);
  });

  it("selects related Swift test classes from changed declarations", () => {
    const tmp = mkdtempSync(join(tmpdir(), "swift-select-"));
    try {
      mkdirSync(join(tmp, "ios/PadSync/Notebook"), { recursive: true });
      mkdirSync(join(tmp, "ios/PadSyncTests"), { recursive: true });
      writeFileSync(join(tmp, "ios/PadSync/Notebook/InkTiles.swift"), "final class InkTileCache {}\n");
      writeFileSync(join(tmp, "ios/PadSyncTests/InkTilesTests.swift"), "@Suite struct InkTilesTests { let c = InkTileCache() }\n");
      writeFileSync(join(tmp, "ios/PadSyncTests/OtherTests.swift"), "// mentions InkTileCache only in comment\nfinal class OtherTests: XCTestCase {}\n");
      expect(relatedSwiftTests(["ios/PadSync/Notebook/InkTiles.swift"], "PadSyncTests", tmp)).toEqual(["InkTilesTests"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hashes subsystems independently from git ls-tree + dirty files", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "subsys-hash-"));
    try {
      const g = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: tmp, encoding: "utf8" });
      g("init", "-q", "-b", "main");
      mkdirSync(join(tmp, "src/lib"), { recursive: true });
      mkdirSync(join(tmp, "ios/PadSync"), { recursive: true });
      writeFileSync(join(tmp, "src/lib/a.ts"), "export const a = 1;\n");
      writeFileSync(join(tmp, "ios/PadSync/A.swift"), "struct A {}\n");
      g("add", "-A");
      g("commit", "-qm", "init");

      const base = await subsystemHashes(tmp);
      expect(base).not.toBeNull();
      expect(Object.keys(base!.hashes).sort()).toEqual(Object.keys(SUBSYSTEMS).sort());

      // Dirtying only Swift leaves web-out, typecheck, and lint unchanged.
      writeFileSync(join(tmp, "ios/PadSync/A.swift"), "struct A { let x = 1 }\n");
      const afterIos = await subsystemHashes(tmp);
      expect(afterIos!.hashes["ios-sim"]).not.toBe(base!.hashes["ios-sim"]);
      expect(afterIos!.hashes["web-out"]).toBe(base!.hashes["web-out"]);
      expect(afterIos!.hashes.typecheck).toBe(base!.hashes.typecheck);
      expect(afterIos!.hashes.lint).toBe(base!.hashes.lint);
      expect(afterIos!.all).not.toBe(base!.all);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("ink-bug", () => {
  it("turns a recording's pen events into section strokes", () => {
    const rect = { left: 100, top: 50, width: 800, height: 600 };
    const ev = (seq: number, type: string, x: number, y: number) => ({ seq, kind: "x", type, section: "s", pointerId: 2, pointerType: "pen", button: 0, buttons: 1, rect, zoom: 2, sample: { timeStamp: seq, clientX: x, clientY: y, pressure: 0.5 } });
    const rec = { events: [ev(0, "pointerdown", 100, 50), ev(1, "pointermove", 120, 70), ev(2, "pointerup", 140, 90), ev(3, "pointerdown", 0, 0), ev(4, "pointercancel", 0, 0)] };
    expect(strokesFromRecording(rec)).toEqual([{ section: "s", tool: "pen", points: [[0, 0], [10, 10], [20, 20]] }]);
  });

  it("has the native scenarios", () => {
    for (const s of ["write", "section-grow", "lasso-move", "erase"]) expect(scenarioSteps(s).length).toBeGreaterThan(3);
    expect(scenarioSteps("lasso-move").some((s: { lasso?: unknown }) => s.lasso)).toBe(true);
  });

  it("catches hops, shifts and blinks, but not allowed moves and erases", () => {
    const b = (x: number) => [x, 10, x + 50, 20];
    const snaps = [
      { t: 0, strokes: [{ id: "a", bounds: b(0) }, { id: "m", bounds: b(100) }, { id: "e", bounds: b(200) }] },
      { t: 40, strokes: [{ id: "a", bounds: b(0.3) }, { id: "m", bounds: b(100) }, { id: "e", bounds: b(200) }] },
      { t: 80, strokes: [{ id: "a", bounds: b(30) }, { id: "m", bounds: b(140) }] },
      { t: 120, strokes: [{ id: "m", bounds: b(140) }] },
      { t: 160, strokes: [{ id: "a", bounds: b(30) }, { id: "m", bounds: b(140) }] },
    ];
    const v = stabilityViolations(snaps, { moved: new Map([["m", 60]]), erased: new Map([["e", 60]]) });
    expect(v.map((x: { kind: string; id: string }) => `${x.kind}:${x.id}`)).toEqual(["jump:a", "blink:a"]);
  });

  it("reads the regression ledger", () => {
    const rows = parseLedger(read("tests/fixtures/pencil/REGRESSIONS.md"));
    expect(rows.length).toBeGreaterThan(5);
    expect(rows.every((r: { slug: string; status: string }) => /^[a-z0-9-]+$/.test(r.slug) && r.status)).toBe(true);
  });
});

describe("panel", () => {
  it("resolves the user's reviewer names, counts and efforts", () => {
    const ids = (t: string) => resolveRoster(t).reviewers.map((r: { id: string; n: number; options: Record<string, string> }) => `${r.n}×${r.id}:${Object.values(r.options)[0]}`);
    expect(ids("3 6.2 sol high, 3 6.1 sol high, and 2 neon 4 medium")).toEqual(["3×sol-6.2:high", "3×sol-6.1:high", "2×neon-4:medium"]);
    expect(ids("4 neon high")).toEqual(["1×neon-4:high"]);
    expect(ids("claude opus 5.5 PERSONAL, claude work")).toEqual(["1×opus-personal:medium", "1×opus-work:medium"]);
    expect(ids("6.1 sol high 6.2 sol high")).toEqual(["1×sol-6.1:high", "1×sol-6.2:high"]);
    expect(ids("6 codex WORK 6.1 sol high")).toEqual(["6×sol-6.1:high"]);
    expect(resolveRoster("grok").unknown).toEqual(["grok"]);
  });

  it("briefs with the device roles from the philosophy chapter", () => {
    const roles = deviceRoles(read("docs/developer/00-philosophy.md"), ["ipad", "mac"]);
    expect(roles).toContain("Pencil input, PDF annotation");
    expect(roles).toContain("Use the Mac for course files");
    expect(roles).not.toContain("one-handed, interruptible offline review");
  });

  it("collates by agreement and drops UI findings without screenshots", () => {
    const res = collate([
      { reviewer: "A", findings: [{ screen: "library", device: "ipad", severity: "high", finding: "Import button hidden in the corner menu", screenshot: "/a.png" }, { screen: "library", severity: "low", finding: "No shot" }] },
      { reviewer: "B", findings: [{ screen: "library", device: "ipad", severity: "medium", finding: "The import button is hidden in a corner menu", screenshot: "/b.png" }] },
    ], { exists: () => true });
    expect(res.ranked).toHaveLength(1);
    expect(res.ranked[0].agree).toBe(2);
    expect(res.ranked[0].severity).toBe("high");
    expect(res.dropped).toHaveLength(1);
  });
});

describe("triage-report", () => {
  const sync = `padSync sync stats · 2026-11-18T05:28:29.287Z · last 270 of up to 300 edit requests since 05:14:28.255
Device: ipad · 4pbzzgd6 · visible · focused · PWA · online · realtime fallback
Config: send 100 · visible 2000 · hidden 60000 · retry 2000 · effective poll 30000 ms

ms (avg / max)            Received edits n=0      Sent edits n=270        All edits n=270
Scheduled wait            — / —                   68 / 2001               68 / 2001
Timer late                — / —                   2 / 175                 2 / 175
HTTP → headers            — / —                   90 / 1054               90 / 1054
  Server total            — / —                   21 / 974                21 / 974
Request total             — / —                   180 / 2100              180 / 2100

Input and main-thread stalls:
  Long task: 4 · longest 812 ms`;

  it("detects each kind", () => {
    expect(detect(sync)).toBe("sync");
    expect(detect("# padSync chat latency report\n")).toBe("latency");
    expect(detect('{"jobId":"x","agent":"claude","trace":{}}')).toBe("job");
    expect(detect('{"format":"padsync.pencil-recording"}')).toBe("pencil");
    expect(detect("hello")).toBe("unknown");
  });

  it("parses sync stats, with newlines or collapsed", () => {
    for (const text of [sync, sync.replace(/\n/g, " ")]) {
      const p = parseSync(text) as unknown as { edits: number; config: object; realtime: string; rows: Record<string, Record<string, { avg: number | null; max: number | null }>> };
      expect(p.edits).toBe(270);
      expect(p.config).toMatchObject({ send: 100, visible: 2000, effective_poll: 30000 });
      expect(p.rows["Scheduled wait"]["Sent edits"]).toEqual({ avg: 68, max: 2001 });
      expect(p.rows["Server total"]["Sent edits"]).toEqual({ avg: 21, max: 974 });
      expect(p.realtime).toBe("fallback");
    }
    expect(parseSync(sync).stalls[0]).toMatchObject({ count: 4, longestMs: 812 });
    expect(hotspots("sync", parseSync(sync))[0].label).toBe("HTTP → headers");
  });

  it("parses a latency report and compares two", () => {
    const rep = (fw: string) => `# padSync chat latency report\n\n- Chat: "hi" (chat_1), 2 turns, 2 with timings\n- Device polls the thread every 1500 ms while a reply is running (15000 ms otherwise)\n\n## Summary across turns\n\n- First words on screen: median ${fw}, max 9.00 s\n\n| Stage | Turns | Median | Max | Share of the wait |\n|---|---|---|---|---|\n| Agent starts up | 2 | 2.80 s | 3.00 s | 30% |\n| Agent thinks (to its first words) | 2 | 4.00 s | 5.00 s | 50% |\n| Speak the reply | 2 | 9.00 s | 9.00 s | after |\n\n## Turn 1: done\n\n- claude · claude-opus-5-5 · effort medium\n`;
    const a = parseLatency(rep("6.00 s")) as ReturnType<typeof parseLatency> & { summary: Record<string, { median: number; max: number }> };
    const b = parseLatency(rep("3.00 s"));
    expect(a.summary["First words on screen"]).toEqual({ median: 6000, max: 9000 });
    expect(a.stages).toHaveLength(3);
    expect(hotspots("latency", a).map((h: { label: string }) => h.label)).toEqual(["Agent thinks (to its first words)", "Agent starts up"]);
    expect(compareReports("latency", a, b)[0]).toMatchObject({ before: 6000, after: 3000, change: -50 });
    expect(toMs("850 ms")).toBe(850);
  });

  it("names stages that still exist in the app's report code", () => {
    const syncSrc = read("src/lib/sync-debug.ts");
    for (const label of Object.keys(STAGES.sync)) expect(syncSrc, label).toContain(`'${label}'`);
    const chatSrc = read("src/lib/chat-trace.ts");
    for (const label of Object.keys(STAGES.chat)) expect(chatSrc, label).toContain(label);
  });
});

describe("cf-usage", () => {
  const acc = {
    workersInvocationsAdaptive: [{ sum: { requests: 70_000, errors: 7, cpuTimeUs: 70_000_000 } }],
    durableObjectsInvocationsAdaptiveGroups: [{ sum: { requests: 35_000 } }],
    durableObjectsPeriodicGroups: [{ sum: { activeTime: 7_000_000_000, inboundWebsocketMsgCount: 140_000, outboundWebsocketMsgCount: 1, rowsRead: 7, rowsWritten: 700_000 } }],
    r2OperationsAdaptiveGroups: [{ dimensions: { actionType: "PutObject" }, sum: { requests: 7 } }, { dimensions: { actionType: "GetObject" }, sum: { requests: 14 } }],
    r2StorageAdaptiveGroups: [{ max: { payloadSize: 2e9 } }],
  };

  it("totals a period: WebSocket messages at 20:1, GB-s at 128 MB, R2 classes", () => {
    const t = totalsOf(acc);
    expect(t.doRequests).toBe(35_000 + 7_000);
    expect(t.doGbSeconds).toBeCloseTo(7000 * 0.128);
    expect(t.workerCpuMs).toBe(70_000);
    expect(t.r2ClassA).toBe(7);
    expect(t.r2ClassB).toBe(14);
    expect(t.r2StorageGb).toBe(2);
  });

  it("projects a month and prices overage", () => {
    const m = monthly(totalsOf(acc), 7);
    expect(m.cost).toBe(5);
    expect(m.limit.key).toBe("r2StorageGb");
    const big = monthly({ ...totalsOf(acc), doRequests: 700_000 }, 7); // 3M a month: 2M over at $0.15/M
    expect(big.cost).toBeCloseTo(5.3);
    expect(change({ a: 100 }, { a: 150 })).toEqual({ a: 50 });
  });
});

describe("screenshot-tour", () => {
  it("plans device × screen and skips Mac-only screens on iOS", () => {
    const { shots, skipped } = planTour(["ipad-sim", "mac"], ["library", "settings"]);
    expect(shots.map((s: { device: string; screen: string }) => `${s.device}/${s.screen}`)).toEqual(["ipad-sim/library", "mac/library", "mac/settings"]);
    expect(skipped[0]).toMatchObject({ device: "ipad-sim", screen: "settings" });
  });

  it("waits for the ink to reach the next device, and fails when it doesn't", async () => {
    const stroke = { kind: "stroke" };
    const reads = [[], [stroke, { kind: "section" }], [stroke, stroke]];
    await inkArrived(async () => reads.shift()!, 2, "the server", { every: 1 });
    expect(reads).toEqual([]);
    const short = inkArrived(async () => [stroke, { ...stroke, deleted: 1 }], 2, "the iPhone", { ms: 5, every: 1 });
    await expect(short).rejects.toThrow("1 of 2 strokes reached the iPhone");
  });

  it("won't photograph iOS asking a question over the app", async () => {
    const answers = [{ active: false }, { active: true }];
    await onScreen({ health: async () => answers.shift() }, { every: 1 });
    expect(answers).toEqual([]);
    await expect(onScreen({ health: async () => ({ active: false }) }, { ms: 5, every: 1 })).rejects.toThrow("system alert");
    // A build from before the app said so.
    await onScreen({ health: async () => ({ ok: true }) }, { ms: 5, every: 1 });
  });

  it("signs its browsers in to the Worker it started, also when something loaded the helpers first", async () => {
    const signedIn: string[] = [];
    const browser = { newContext: async () => ({
      addCookies: async ([cookie]: { url: string }[]) => { signedIn.push(cookie.url); },
      newPage: async () => ({ on: () => {} }),
    }) };
    const base = "http://127.0.0.1:4321";
    const { BASE, ipad, mac } = await import("../scripts/two-device/devices.mjs");
    expect(BASE).not.toBe(base);
    await mac({ base, browser });
    await ipad({ base, browser });
    expect(signedIn).toEqual([base, base]);
  });
});

describe("dev-docs-sync", () => {
  it("finds unknown and unused glossary terms, ignoring code spans", () => {
    const r = checkTerms({ "01.md": "A [[hlc]] and [[the room|durable-object]] but `[[not-a-term]]`." }, { hlc: { term: "HLC", tip: "t" }, unused: { term: "U", tip: "t" } });
    expect(r.unknown).toEqual([{ key: "durable-object", in: ["01.md"] }]);
    expect(r.unused).toEqual(["unused"]);
  });

  it("finds backticked repo paths", () => {
    expect(pathRefs("See `src/lib/sync.ts`, `ios/PadSync/App.swift` and `npm test`.")).toEqual(["src/lib/sync.ts", "ios/PadSync/App.swift"]);
  });

  it("the real guide has no unknown terms", () => {
    const dir = join(repo, "docs/developer");
    const chapters = Object.fromEntries(readdirSync(dir).filter((f) => /^\d\d-.*\.md$/.test(f)).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    expect(checkTerms(chapters, JSON.parse(read("docs/developer/terms.json"))).unknown).toEqual([]);
  });
});
