import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dayOf, evidence, finish, openHistory, report, start } from "../.claude/skills/quality-report/scripts/history.mjs";
import {
  claim, deploymentAction, missing, pendingJobs, release, releaseJournal, sent, watch,
} from "../.claude/skills/quality-report/scripts/recovery.mjs";

const minute = 60_000;
const sha = "a".repeat(40), head = "b".repeat(40);
const unfinished = () => ({ landed: false, unfinished: true });
const landed = (left: string[]) => () => ({ landed: true, ready: true, left, head });
let home: string, db: ReturnType<typeof openHistory>, id: string;
const snapshot = (runId = "r1", status = "failed") => ({
  thread: { threadId: "worker", worktreePath: "/original", latestRunId: runId, status },
  latest: { runId, status, completedAt: new Date(Date.now() - 20 * minute).toISOString() },
  error: { type: "error", runId, title: "Provider error", text: "Claude sent nothing for 10 minutes. The API is not responding." },
  authorization: { owner: true },
});
const journal = () => releaseJournal("/original", "worker", home)!;
const later = (n = 31) => Date.now() + n * minute;
const row = () => db.prepare("SELECT * FROM repair_jobs WHERE run=?").get(id)!;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "quality-recovery-"));
  db = openHistory(home);
  const audit = start(db, "learning-eval", head, home, Date.now() - 60 * minute);
  id = audit.id;
  watch(db, audit, "worker", "/original");
  evidence(db, id, {});
  finish(db, id, { summary: "offline fixture", findings: [] }, undefined);
});
afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

describe("interrupted quality repairs", () => {
  it("does not let a duplicate or another worktree take ownership", () => {
    watch(db, { id, started: Date.now() }, "another", "/other");
    expect(pendingJobs(db)).toMatchObject([{ run: id, thread: "worker" }]);
    expect(releaseJournal("/other", "worker", home)).toBeUndefined();
    expect(releaseJournal("/original", "another", home)).toBeUndefined();
    expect(pendingJobs(db, later(72 * 60))).toEqual([]);
  });

  it("skips observation, stale errors, user stops, live work, superseded runs and waiting approvals", () => {
    const s = snapshot();
    for (const data of [
      { ...s, authorization: {} }, { ...s, authorization: { key: "not-eligible" } },
      { ...s, error: { ...s.error, runId: "earlier" } },
      { ...s, error: { ...s.error, text: "Permission denied by gateway" } },
      { ...snapshot("r1", "interrupted"), error: undefined },
      { ...s, thread: { ...s.thread, latestRunId: "new" } },
      { ...s, thread: { ...s.thread, worktreePath: "/other" } },
      { ...s, thread: { ...s.thread, activeRunId: "run" } },
      { ...s, thread: { ...s.thread, pendingBackgroundTasks: ["still shipping"] } },
      { ...s, thread: { ...s.thread, pendingRequestCount: 1 } },
      { ...s, thread: { ...s.thread, settled: true } },
      snapshot("r1", "completed"),
    ]) expect(claim(db, id, data, unfinished).state).toBe("skip");
    expect(claim(db, id, snapshot("r1", "cancelled"), unfinished).state).toBe("stopped");
    expect(row().attempts).toBe(0);
  });

  it("deduplicates overlapping sends, reuses the request after a crash and caps distinct continuations", () => {
    const first = claim(db, id, snapshot(), unfinished);
    expect(first).toMatchObject({ state: "resume", threadId: "worker", mode: "queue" });
    expect(claim(db, id, snapshot(), unfinished).state).toBe("skip");
    const replay = claim(db, id, snapshot(), unfinished, later());
    expect(replay).toEqual(first);
    if (!("clientRequestId" in first)) throw Error("Missing continuation");
    sent(db, id, first.clientRequestId, "r2");
    expect(claim(db, id, snapshot("other"), unfinished, later(62)).state).toBe("skip");
    const second = claim(db, id, snapshot("r2"), unfinished, later(62));
    if (!("clientRequestId" in second)) throw Error("Missing second continuation");
    expect(second.clientRequestId).not.toBe(first.clientRequestId);
    expect(() => sent(db, id, first.clientRequestId, "r3")).toThrow();
    sent(db, id, second.clientRequestId, "r3");
    expect(claim(db, id, snapshot("r3"), unfinished, later(94)).state).toBe("attention");
    expect(row().attempts).toBe(2);
  });

  it("never treats the pre-push checkpoint as proof of delivery", () => {
    journal().prepare(sha, ["worker", "bridge"]);
    expect(claim(db, id, snapshot(), unfinished, later())).toMatchObject({ state: "resume" });
    expect(row().deliveries).toBe(0);
  });

  it("uses the newest device receipt, including shortened install SHAs, and skips later releases", () => {
    expect(missing(["mac", "ipad", "iphone"], sha,
      { ipad: { sha: "old", at: "01" }, iphone: { sha: head } },
      { tablet: { sha: "12345678", kind: "ipad", at: "02" } },
      (required: string, receipt: string) => required === sha && ["12345678", head].includes(receipt))).toEqual(["mac"]);
  });

  it("recovers a lost post-push response, confirms only missing targets and reports the recovery separately", async () => {
    journal().prepare(sha, ["worker", "mac", "ipad"]);
    const plan = claim(db, id, snapshot(), landed(["mac"]), later());
    expect(plan).toMatchObject({ state: "release", targets: ["mac"] });
    expect(claim(db, id, snapshot(), landed(["mac"]), later()).state).toBe("skip");
    const ship = vi.fn(async () => ({ targets: { mac: { ok: true } } }));
    expect(await release(db, id, plan, ship)).toMatchObject({ state: "done" });
    expect(ship).toHaveBeenCalledExactlyOnceWith(["mac"], plan);
    expect(pendingJobs(db)).toEqual([]);
    const morning = readFileSync(report(db, dayOf(Date.now()), home).path, "utf8");
    expect(morning).toContain("Repair recovery");
    expect(morning).toContain("aaaaaaaa");
    expect(morning).toContain("0 verified fixes");
  });

  it("keeps a completed repair's failed installs, backs off and escalates after two failed attempts", async () => {
    const log = journal();
    log.prepare(sha, ["worker", "iphone", "ipad"]);
    log.finish(sha, { targets: { worker: { ok: true }, iphone: { ok: true }, ipad: { ok: false } } });
    expect(row().targets).toBe('["ipad"]');
    const s = snapshot("r1", "completed");
    const ship = vi.fn(async () => ({ targets: { ipad: { ok: false, detail: "offline" } } }));
    const reachable = async () => ({ ok: true, devices: [{ kind: "ipad", physical: true, paired: true, tunnel: "disconnected" }] });
    const plan = claim(db, id, s, landed(["ipad"]), later());
    expect(await release(db, id, plan, ship, undefined, reachable)).toMatchObject({ state: "shipping" });
    expect(claim(db, id, s, landed(["ipad"]), later(90)).state).toBe("skip");
    const retry = claim(db, id, s, landed(["ipad"]), later(130));
    expect(await release(db, id, retry, ship, undefined, reachable)).toMatchObject({ state: "attention", note: "ipad offline" });
    expect(pendingJobs(db, later(300))).toEqual([]);
    expect(ship).toHaveBeenCalledTimes(2);
  });

  it("waits for an unavailable iPad without spending a retry or blocking the Mac, then accepts a manual install", async () => {
    journal().prepare(sha, ["ipad", "mac"]);
    const plan = claim(db, id, snapshot(), landed(["ipad", "mac"]), later());
    const ship = vi.fn(async () => ({ targets: { mac: { ok: true } } }));
    const offline = async () => ({ ok: true, devices: [] });
    expect(await release(db, id, plan, ship, undefined, offline)).toMatchObject({ state: "shipping" });
    expect(ship).toHaveBeenCalledExactlyOnceWith(["mac"], plan);
    expect(row()).toMatchObject({ deliveries: 0, targets: '["ipad"]' });
    expect(claim(db, id, snapshot(), landed([]), later(91)).state).toBe("done");
    expect(pendingJobs(db, later(92))).toEqual([]);
  });

  it("expires offline waits and repeated lost responses even if recovery checks keep running", () => {
    journal().prepare(sha, ["ipad"]);
    expect(pendingJobs(db, later(72 * 60))).toEqual([]);
    expect(row()).toMatchObject({ state: "attention", note: "Recovery window expired" });
  });

  it("does not ship a stale checkout and holds clients until the Worker is confirmed", async () => {
    journal().prepare(sha, ["worker", "mac"]);
    const stale = () => ({ ...landed(["worker", "mac"])(), ready: false });
    expect(claim(db, id, snapshot(), stale, later()).state).toBe("skip");
    const plan = claim(db, id, snapshot(), landed(["worker", "mac"]), later());
    const ship = vi.fn(async () => ({ targets: { worker: { ok: false } } }));
    await release(db, id, plan, ship, async () => null);
    expect(ship).toHaveBeenCalledExactlyOnceWith(["worker"], plan);
    expect(row().targets).toBe('["worker","mac"]');
  });

  it("restarts a failed main deployment once and leaves an in-flight workflow alone", () => {
    const failed = { status: "completed", conclusion: "failure" };
    expect(deploymentAction(failed, 1)).toBe("rerun");
    expect(deploymentAction(undefined, 1)).toBe("dispatch");
    expect(deploymentAction({ status: "in_progress" }, 1)).toBe("verify");
    expect(deploymentAction({ ...failed, conclusion: "cancelled" }, 1)).toBe("verify");
    expect(deploymentAction(failed, 2)).toBe("verify");
  });
});
