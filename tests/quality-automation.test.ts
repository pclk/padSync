import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";
import {
  openHistory,
  start,
  dayOf,
  evidence,
  finish,
  record,
  policy,
  backlog,
  report,
  save,
} from "../.claude/skills/quality-report/scripts/history.mjs";
import { measure, compareReadings } from "../.claude/skills/perf-guard/scripts/collect.mjs";
import { compareShots } from "../.claude/skills/ux-audit/scripts/collect.mjs";
import { journeys, planJourney } from "../.claude/skills/student-journey/scripts/collect.mjs";
import { rubric, calibration } from "../.claude/skills/learning-eval/scripts/collect.mjs";
import { limitEvaluation } from "../scripts/eval-limit";
import { pipelineMeter } from "../bridge/pipeline-tokens";

const temp: string[] = [];
afterEach(() => {
  for (const dir of temp.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function folder() {
  const dir = mkdtempSync(join(tmpdir(), "quality-"));
  temp.push(dir);
  return dir;
}
const first = Date.parse("2026-12-25T15:00Z");
const day = 86400000;
const finding = {
  key: "ink.moves",
  kind: "bug",
  severity: "high",
  proof: "issue.log",
  title: "Ink moved",
  reproduced: true,
  independent: true,
  requiresDecision: false,
};
const review = { summary: "test result", findings: [finding] };

describe("nightly quality", () => {
  it("deduplicates across checkouts at Seoul midnight, advances only complete nights and preserves rejected work", () => {
    const dir = folder(),
      db = openHistory(dir),
      db2 = openHistory(dir);
    try {
      expect(dayOf(first - 1)).toBe("2026-12-25");
      expect(dayOf(first)).toBe("2026-12-26");
      const lane = "student-journey";
      const run = (n: number) => start(db, lane, "aaabbbccc", dir, first + day * n);
      const r = run(0);
      expect(start(db2, lane, "other", dir, first + 1)).toMatchObject({ duplicate: true, id: r.id });
      evidence(db, r.id, { summary: "interrupted" }, "failed");
      for (let i = 1; i <= 4; i++) {
        const a = run(i);
        expect(a.mode).toBe("observe");
        evidence(db, a.id, { failures: i === 2 ? ["unavailable"] : [] });
        writeFileSync(join(a.dir, "issue.log"), "reproduced");
        expect(finish(db, a.id, review)).toEqual([]);
        expect(() => record(db, a.id, { key: finding.key, outcome: "rejected", reason: "invalid" })).toThrow();
      }
      const candidate = run(5);
      expect(candidate.mode).toBe("repair");
      writeFileSync(join(candidate.dir, "issue.log"), "repro");
      evidence(db, candidate.id, {});
      expect(finish(db, candidate.id, review)).toEqual([finding.key]);
      expect(() => record(db, candidate.id, { key: finding.key, outcome: "resolved", reason: "done" })).toThrow();
      record(db, candidate.id, { key: finding.key, outcome: "rejected", reason: "caused a flicker" });
      const next = run(6);
      writeFileSync(join(next.dir, "issue.log"), "seen again");
      evidence(db, next.id, {});
      expect(finish(db, next.id, review)).toEqual([]);
      expect(backlog(db2)).toMatchObject([{ sightings: 6, state: "rejected", lastAttempt: "caused a flicker" }]);
      const digest = report(db, candidate.day, dir);
      expect(digest.missing.length).toBe(3);
      expect(readFileSync(digest.path, "utf8")).toContain("caused a flicker");
      expect(policy(db, "learning-eval", "2099-01-01").mode).toBe("observe");
    } finally {
      db.close();
      db2.close();
    }
  });

  it("holds incomplete nights, keeps reports historical and limits each complete run to one verified repair", () => {
    const dir = folder(),
      db = openHistory(dir);
    try {
      const run = (n: number) => start(db, "student-journey", "abc1111", dir, first + day * n);
      for (let n = 0; n < 3; n++) {
        const r = run(n);
        evidence(db, r.id, {});
        finish(db, r.id, { summary: "complete", findings: [] });
      }
      const bad = run(3);
      writeFileSync(join(bad.dir, "issue.log"), "test");
      evidence(db, bad.id, { missing: ["ipad"] });
      expect(finish(db, bad.id, review)).toEqual([]);
      const good = run(4);
      writeFileSync(join(good.dir, "issue.log"), "test");
      evidence(db, good.id, {});
      finish(db, good.id, { ...review, findings: [finding, { ...finding, key: "ink.second" }] });
      const action = {
        key: finding.key,
        outcome: "resolved",
        reason: "fixed",
        revision: "abc1111",
        shipping: "shipped",
        proof: "after/check.log",
        independent: true,
        verified: true,
      };
      mkdirSync(join(good.dir, "after"));
      writeFileSync(join(good.dir, action.proof), "passed");
      expect(() => record(db, good.id, action)).toThrow();
      expect(() => record(db, good.id, { ...action, revision: "abc2222", proof: "issue.log" })).toThrow();
      record(db, good.id, { ...action, revision: "abc2222" });
      expect(() => record(db, good.id, { ...action, revision: "abc2222", key: "ink.second" })).toThrow();
      expect(report(db, dayOf(first), dir).outstanding).toBe(0);
      expect(report(db, bad.day, dir).outstanding).toBe(1);
    } finally {
      db.close();
    }
  });

  it("rolls back partial reviews and rejects escaped proof", () => {
    const dir = folder(),
      db = openHistory(dir);
    try {
      const r = start(db, "ux-audit", "abc", dir, first);
      evidence(db, r.id, {});
      writeFileSync(join(r.dir, "shot.png"), "shot");
      symlinkSync(join(dir, "history.sqlite"), join(r.dir, "outside.png"));
      expect(() =>
        finish(db, r.id, {
          summary: "audit",
          findings: [
            { ...finding, proof: "shot.png" },
            { ...finding, key: "other", proof: "outside.png" },
          ],
        }),
      ).toThrow();
      expect(backlog(db)).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("can finish and report an isolated CLI run without touching live history", () => {
    const dir = folder(),
      db = openHistory(dir);
    const r = start(db, "perf-guard", "abcdef01", dir, first);
    evidence(db, r.id, { metrics: [], regressions: [], summary: "observed" });
    const journey = start(db, "student-journey", "abcdef01", dir, first);
    evidence(db, journey.id, {});
    save(join(journey.dir, "review.json"), { summary: "attempt", findings: [] });
    save(join(journey.dir, "trace.json"), [{ step: { action: "click" }, error: "timeout" }]);
    db.close();
    save(join(r.dir, "readings.json"), [
      { kind: "local-sync", environment: "fixture", samples: [12], proof: "sample.log" },
    ]);
    writeFileSync(join(r.dir, "sample.log"), "12ms");
    save(join(r.dir, "review.json"), { summary: "reviewed", findings: [] });
    const cli = (...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [".claude/skills/quality-report/scripts/quality.mjs", ...args], {
          encoding: "utf8",
          env: { ...process.env, PADSYNC_QUALITY_HOME: dir },
        }),
      );
    expect(cli("finish", r.id)).toMatchObject({ ok: true, phase: "complete", eligible: [] });
    expect(() => cli("finish", journey.id)).toThrow();
    const output = cli("report", r.day);
    expect(readFileSync(output.path, "utf8")).toContain("12 ms");
  });

  it("measures only comparable actions and rejects invalid API timings", () => {
    const timed = (ms: number) => ({ results: [{ name: "Draw", ms }] });
    const previous = [
      {
        metrics: [
          { name: "Draw", ms: 100 },
          { name: "missing", ms: 10 },
        ],
      },
    ];
    const result = measure([105, 115, 117, 118, 119].map(timed), previous);
    expect(result.regressions).toMatchObject([{ name: "Draw", ms: 117, before: 100 }]);
    expect(result.missing).toEqual(["missing"]);
    expect(measure([95, 96, 180, 180, 180].map(timed), previous).regressions).toEqual([]);
    expect(measure([6, 6, 6, 6, 6].map(timed), [{ metrics: [{ name: "Draw", ms: 2 }] }]).regressions).toEqual([]);
    expect(() =>
      measure([...Array(4).fill(timed(8)), { results: [{ name: "Draw", ms: 5, status: 500 }] }], previous),
    ).toThrow();
    const data = { kind: "first-token", environment: "model A", samples: [100, 100, 100, 100, 100] };
    const history = [{ evidence: { readings: compareReadings([data], []) } }];
    expect(compareReadings([{ ...data, samples: [200, 200, 200, 200, 200] }], history)[0].regressed).toBe(true);
    expect(compareReadings([{ ...data, environment: "model B" }], history)[0].before).toBeNull();
  });

  it("pairs unchanged, new and missing screens", () => {
    const dir = folder(),
      next = folder();
    for (const path of [dir, next]) {
      mkdirSync(join(path, "tour"));
      const png = Buffer.alloc(32);
      png.writeUInt32BE(0x89504e47);
      for (const key of ["same", path === dir ? "gone" : "new"]) writeFileSync(join(path, "tour", key + ".png"), png);
    }
    const result = compareShots(next, { dir, evidence: compareShots(dir, undefined) });
    expect(result.changed).toEqual(["tour/new.png"]);
    expect(result.missing).toEqual(["tour/gone.png"]);
    expect(readFileSync(join(next, "compare.html"), "utf8")).toContain("unchanged");
  });

  it("covers each student objective before repeating", () => {
    const history: { evidence: ReturnType<typeof planJourney> }[] = [];
    for (let i = 0; i < journeys.length; i++) {
      const evidence = planJourney(dayOf(first + i * day), history, ["src/lib/reconnect.ts"]);
      history.unshift({ evidence });
    }
    expect(history.at(-1)?.evidence.key).toBe("concurrent");
    expect(new Set(history.map((row) => row.evidence.key)).size).toBe(journeys.length);
  });
  it("disqualifies serious errors regardless of cost and requires calibrated scores", () => {
    const g = {
      accuracy: 2,
      coverage: 2,
      teaching: 2,
      practice: 2,
      readability: 2,
      factualError: false,
      correct: { C1: true, C2: true },
      reason: "both supported",
    };
    const grades = { model: "opus", family: "claude", A: g, B: { ...g, factualError: true } };
    expect(rubric(grades, "A", { A: 2000, B: 100 }, true).rows.B.points).toBeLessThanOrEqual(90);
    expect(rubric(grades, "A", { A: 2000, B: 1000 }, true).verdict).toMatch(/disqualified/);
    expect(rubric({ ...grades, B: g }, "A", { A: 2000, B: 1000 }).rows.A.points).toBe(95);
    expect(() => rubric(grades, "B", { A: null, B: 1000 })).toThrow();
    const examples = Array.from({ length: 4 }, (_, id) => ({
      id: String(id),
      judge: g,
      human: { ...g },
      model: "opus",
    }));
    expect(calibration("opus", examples).trusted).toBe(true);
    examples[1].human.accuracy = 0;
    expect(calibration("opus", examples).trusted).toBe(false);
    expect(calibration("other", examples).pairs).toBe(0);
  });
  it("serializes the model budget across parallel tasks and isolates the prompt experiment", async () => {
    const m = pipelineMeter();
    const calls: string[] = [];
    const task = limitEvaluation(
      async (job) => {
        calls.push(job.prompt("out"));
        await Promise.resolve();
        m.begin("codex")('{"type":"turn.completed","usage":{"input_tokens":99,"output_tokens":2}}');
      },
      m.result,
      5,
      100,
      "new instruction",
    );
    const input = { label: "test", files: {}, outFile: "out.json", prompt: () => "original" };
    const result = await Promise.allSettled([task({ ...input, phase: "write" }), task(input)]);
    expect(result[1].status).toBe("rejected");
    expect(calls).toEqual(["original\nnew instruction"]);
    expect(input.prompt()).toBe("original");
    // A trial can also take something out, and only the writer's prompt changes.
    const reversed = limitEvaluation(
      async (job) => job.prompt("out"),
      pipelineMeter().result,
      5,
      100,
      (prompt) => prompt.replace("original", "less"),
    );
    expect(await reversed({ ...input, phase: "write" })).toBe("less");
    expect(await reversed({ ...input, phase: "check" })).toBe("original");
    // Nothing left still allows work that needs no model, and every call it stops is reported.
    const refused: string[] = [];
    const spent = limitEvaluation(
      async () => calls.push("ran"),
      m.result,
      0,
      0,
      undefined,
      (job, reason) => refused.push(job.label + " · " + reason),
    );
    await expect(spent(input)).rejects.toThrow("Stopped at the evaluation model call limit.");
    expect(refused).toEqual(["test · at the evaluation model call limit"]);
    expect(calls).toHaveLength(1);
    expect(() => limitEvaluation(async () => {}, m.result, -1, 100)).toThrow();
  });
});
