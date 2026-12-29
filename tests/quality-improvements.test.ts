import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chooseTrial } from "../.claude/skills/learning-eval/scripts/trial.mjs";
import { areas, focusPlan, focusResult, persistent, targetFor } from "../.claude/skills/perf-guard/scripts/focus.mjs";
import { measure, compareReadings } from "../.claude/skills/perf-guard/scripts/collect.mjs";
import { coverage, expectedShots } from "../.claude/skills/ux-audit/scripts/collect.mjs";
import { recoverSetup, transientSetup } from "../.claude/skills/quality-report/scripts/collect.mjs";
import {
  openHistory,
  start,
  evidence,
  finish,
  pending,
  backlog,
  report,
  save,
  auditStatus,
  weekly,
} from "../.claude/skills/quality-report/scripts/history.mjs";

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "quality-test-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const first = Date.parse("2026-12-26T00:00:00Z");
const day = 86400000;
const script = ".claude/skills/quality-report/scripts/quality.mjs";

describe("quality improvements", () => {
  it("substitutes a less recent writer trial only when a reading trial has nothing to change", () => {
    const writers = ["practice", "without-worked-example"];
    const night = (trial: string, course = "CS") => ({ evidence: { course, trial } });
    const plan = (pages: string[], requested = "context", history = [night("practice")]) =>
      chooseTrial(requested, pages, history, "CS", writers);
    expect(plan(["x".repeat(2204)])).toMatchObject({ trial: "without-worked-example", requested: "context" });
    expect(plan(["word ".repeat(8000)]).trial).toBe("context");
    expect(plan(["Some words."], "breakdown-effort")).toMatchObject({ trial: "breakdown-effort", pages: 1, pictures: 0 });
    // Balanced gives the writer pages it can't read as text: with nothing else, no passages are picked.
    for (const requested of ["breakdown-effort", "context"])
      expect(plan(["", ""], requested)).toMatchObject({
        trial: "without-worked-example", requested, pages: 2, pictures: 2, chars: 0, reason: expect.stringContaining("as a picture"),
      });
    expect(plan(["", ""], "practice")).toMatchObject({ trial: "practice", pictures: 2 });
    expect(plan(["", ""], "practice")).not.toHaveProperty("reason");
    // Past nights come latest first. Another course's don't count.
    const nights = [night("without-worked-example"), night("practice"), night("without-worked-example")];
    expect(plan([""], "context", nights).trial).toBe("practice");
    expect(plan([""], "context", [night("practice", "MA"), night("practice"), night("without-worked-example")]).trial).toBe("without-worked-example");
    expect(() => plan([])).toThrow("No pages");
  });
  it("requires each planned device/screen pair, including on night one", () => {
    const shots = Object.fromEntries(expectedShots.map((k) => [k, k]));
    expect(coverage(shots)).toMatchObject({ expected: 53, captured: 53, missing: [] });
    for (const key of Object.keys(shots)) if (/^tour\/(mac|ipad-web|iphone-sim)\//.test(key)) delete shots[key];
    shots["tour/ipad-sim/ipad-sim--capture.png"] = shots["tour/ipad-sim/ipad-sim--library.png"];
    shots["extra.png"] = "extra";
    expect(coverage(shots)).toMatchObject({ captured: 35, unique: 34 });
    expect(coverage(shots).missing).toHaveLength(18);
  });
  it("retries a local startup error once, preserving the first failure", async () => {
    const dir = fixture(),
      recoveries: unknown[] = [];
    let attempts = 0;
    const attempt = async () => {
      attempts++;
      writeFileSync(join(dir, "room.log"), "EADDRINUSE");
      throw Error("setup");
    };
    await expect(recoverSetup(dir, "room", recoveries, attempt)).rejects.toThrow("setup");
    expect(attempts).toBe(2);
    expect(readFileSync(join(dir, "room-setup.log"), "utf8")).toBe("EADDRINUSE");
    expect(recoveries).toMatchObject([{ recovered: false }]);
    expect(transientSetup("AssertionError: EADDRINUSE")).toBe(false);
    expect(transientSetup("Timeout 30s")).toBe(false);
    expect(transientSetup("Course evaluation budget exhausted")).toBe(false);
    expect(transientSetup("ECONNREFUSED 127.0.0.1:52055")).toBe(true);
  });
  it("assigns Neon one measurable focus at a time and never starves the quieter areas", () => {
    const prior: { evidence: { focus: ReturnType<typeof focusPlan> } }[] = [];
    const metrics = [{ name: "Warm reload Library", ms: 240, persistent: true, values: [230, 235, 240, 245, 250] }];
    for (let i = 0; i < areas.length; i++) {
      const focus = focusPlan("2026-12-27", prior, ["mac/changed.swift"], metrics);
      prior.unshift({ evidence: { focus } });
      expect(focus.target).toBeGreaterThan(0);
      expect(focus.workload.length).toBeGreaterThan(10);
    }
    expect(new Set(prior.map((r) => r.evidence.focus.key)).size).toBe(areas.length);
    const pick = prior.at(-1)?.evidence.focus;
    expect(focusResult(pick, metrics, [])).toMatchObject({
      key: "library",
      target: 200,
      measured: 240,
      gap: 40,
      status: "over target",
    });
    const mac = areas.find((o) => o.key === "mac");
    expect(focusResult(mac, metrics, []).status).toBe("unmeasured");
    const readings = compareReadings([{ kind: "mac-scroll", environment: "fixture", samples: [2, 2, 3, 3, 3] }], []);
    expect(focusResult(mac, metrics, readings)).toMatchObject({ target: 4, status: "met", gap: -1 });
  });
  it("keeps the populated Sources workload distinct from the legacy empty-setup metric with the same 200 ms target", () => {
    const legacy = measure(
      [48.9, 48.8, 47.9, 50, 48.3].map((ms) => ({ results: [{ name: "Open /sources (course)", ms }] })),
      [],
    );
    const name = "Open /sources (course, 12 files, workspace)";
    expect(targetFor(name)).toBe(200);
    const current = measure(
      [90, 95, 100, 105, 110].map((ms) => ({ results: [{ name, ms }] })),
      [legacy, legacy],
    );
    expect(current.metrics[0]).toMatchObject({
      name,
      target: 200,
      before: null,
      regressed: false,
      persistent: false,
    });
    const sourcesArea = areas.find((o) => o.key === "sources");
    expect(focusResult(sourcesArea, current.metrics, [])).toMatchObject({
      key: "sources",
      metric: name,
      target: 200,
      measured: 100,
      gap: -100,
      status: "met",
    });
    const over = measure(
      [210, 215, 220, 225, 230].map((ms) => ({ results: [{ name, ms }] })),
      [legacy, legacy],
    );
    expect(focusResult(sourcesArea, over.metrics, [])).toMatchObject({
      key: "sources",
      metric: name,
      target: 200,
      measured: 220,
      gap: 20,
      status: "over target",
    });
  });
  it("distinguishes a sustained budget miss from a new regression", () => {
    const values = [210, 205, 210, 215, 220];
    const batches = values.map((ms) => ({ results: [{ name: "Warm reload Library", ms }] }));
    const one = measure(batches, []);
    expect(one.metrics[0].persistent).toBe(false);
    expect(measure(batches, [one, one]).metrics[0]).toMatchObject({ persistent: true, regressed: false });
    expect(
      persistent(values, 200, [
        { values, target: 201 },
        { values, target: 200 },
      ]),
    ).toBe(false);
    expect(persistent([1, 2, 3, 210, 210], 200, [one.metrics[0], one.metrics[0]])).toBe(false);
  });
  it("closes outside fixes only on fresh independent evidence and preserves historical reports and recurrence", () => {
    const dir = fixture(),
      db = openHistory(dir);
    try {
      const lane = "ux-audit";
      const make = (i: number, partial = false) => {
        const r = start(db, lane, "abc000" + i, dir, first + i * day);
        evidence(db, r.id, {
          failures: partial ? ["missing phone"] : [],
          shots: { "shot.png": "hash" },
          recheckKeys: i ? ["ink.moves"] : [],
        });
        writeFileSync(join(r.dir, "shot.png"), "current screenshot " + i);
        save(join(r.dir, "review.json"), { summary: "lead" });
        return r;
      };
      const seen = {
        summary: "reproduced",
        findings: [
          {
            key: "ink.moves",
            kind: "visual",
            title: "Ink moved",
            proof: "shot.png",
            severity: "high",
            reproduced: true,
            independent: true,
            requiresDecision: false,
          },
        ],
      };
      const check = {
        key: "ink.moves",
        reason: "ink stays put",
        revision: "abc1234",
        proof: "shot.png",
        confirmation: "reviewer.json",
        independent: true,
        verified: true,
        shipping: "on main",
        outcome: "verified",
      };
      const verified = { summary: "fixed elsewhere", findings: [], rechecks: [check] };
      const firstRun = make(0, true);
      finish(db, firstRun.id, seen);
      const partial = make(1, true);
      expect(() => finish(db, partial.id, verified, () => "abc1234")).toThrow("complete run");
      finish(db, partial.id, { ...verified, rechecks: [{ ...check, outcome: "uncovered" }] });
      expect(pending(db, lane)).toHaveLength(1);
      const next = make(2);
      expect(() => finish(db, next.id, { summary: "absent", findings: [] })).toThrow("Account for");
      save(join(next.dir, "reviewer.json"), { verifiedKeys: [] });
      expect(() => finish(db, next.id, verified, () => "abc1234")).toThrow("confirmation");
      save(join(next.dir, "reviewer.json"), { verifiedKeys: [check.key] });
      expect(() =>
        finish(db, next.id, verified, () => {
          throw Error("not on main");
        }),
      ).toThrow("not on main");
      expect(
        finish(db, next.id, verified, (old: string, sha: string, tested: string) => {
          expect([old, sha, tested]).toEqual(["abc0000", "abc1234", "abc0002"]);
          return sha;
        }),
      ).toEqual([]);
      expect(pending(db, lane)).toEqual([]);
      expect(report(db, next.day, dir).outstanding).toBe(0);
      expect(report(db, firstRun.day, dir).outstanding).toBe(1);
      const again = make(3);
      finish(db, again.id, seen);
      expect(backlog(db)).toMatchObject([{ state: "recurred", sightings: 2 }]);
      expect(report(db, next.day, dir).outstanding).toBe(0);
      expect(readFileSync(weekly(db, again.day, dir).path, "utf8")).toContain("ink.moves · 2 nights");
    } finally {
      db.close();
    }
  });
  it("alerts on skipped, missing and partial audits and includes ungraded spend in Sunday's digest", () => {
    const dir = fixture(),
      db = openHistory(dir);
    try {
      const a = start(db, "learning-eval", "abcdef0", dir, first);
      evidence(db, a.id, { summary: "budget exhausted" }, "failed");
      save(join(a.dir, "usage.json"), {
        arms: { A: { steps: { process: { calls: 4, reported: 4, input: 131816, output: 2362 } } } },
      });
      const b = start(db, "student-journey", "abcdef0", dir, first + day);
      evidence(db, b.id, { summary: "skipped" }, "skipped");
      for (let i = 0; i < 2; i++) {
        const r = start(db, "perf-guard", "abcdef0", dir, first + day * i);
        evidence(db, r.id, {
          env: "same",
          metrics: [{ name: "Matched", values: [1, 1, 1, 1, 1], ms: 20 + i }],
          readings: [{ name: "Other" + i, samples: [1, 2, 3, 4, 5], value: 50 }],
        });
        finish(db, r.id, { summary: "observed", findings: [] });
      }
      expect(auditStatus(db, b.day)).toMatchObject({ healthy: false, complete: 1 });
      const weeklyText = readFileSync(report(db, b.day, dir).week!, "utf8");
      expect(weeklyText).toContain("134,178");
      expect(weeklyText).toContain("Matched · 2026-12-26 20 → 2026-12-27 21 ms");
      expect(weeklyText).not.toContain("Other0");
      const env = { ...process.env, PADSYNC_QUALITY_HOME: dir };
      const status = spawnSync(process.execPath, [script, "status", b.day], { encoding: "utf8", env });
      expect(status.status).toBe(1);
      expect(JSON.parse(status.stdout)).toMatchObject({ ok: false, complete: 1 });
      const cli = JSON.parse(execFileSync(process.execPath, [script, "weekly", b.day], { encoding: "utf8", env }));
      expect(cli.nights).toBe(2);
    } finally {
      db.close();
    }
  });
});
