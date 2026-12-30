import { beforeEach, describe, expect, it } from "vitest";
import { STEP_DAYS } from "../worker/src/api/jobs";
import { testRoom, type TestRoom } from "./helpers/room";
import { bridgeToken, call, type Json } from "./helpers/room-api";
import type { RunStep } from "../src/lib/run-steps";

// A course run's AI steps in the Worker (src/lib/run-steps.ts, bridge/steps.ts): stored beside chat
// sub-agent cards, served as deltas, pruned after STEP_DAYS.

let t: TestRoom;
let bridge: { token: string; id: string };

const step = (id: string, o: Partial<RunStep> = {}): RunStep => ({
  id, title: `step ${id}`, agent: "claude", account: "claude", model: "opus", status: "done", createdAt: 1000 + Number(/\d+/.exec(id)![0]), ...o,
});

async function claimedPipeline() {
  const id = (await call(t, "POST", "/api/jobs", {
    kind: "pipeline", notebookId: "folder1", agent: "claude", question: "Process CS1231S",
    files: [{ path: "pipeline.json", mime: "application/json", text: "{}" }],
  })).body.job.id as string;
  const job = (await call(t, "POST", "/api/bridge/claim", { agents: ["claude"], features: ["pipeline"] }, { bearer: bridge.token })).body.job as Json;
  expect(job.id).toBe(id);
  return { id, claimId: job.claimId as string, subagents: job.subagents };
}

describe("the Worker", () => {
  beforeEach(async () => {
    t = testRoom();
    bridge = await bridgeToken(t, "A");
  });

  it("keeps pipeline consultations off when only chat has permission", async () => {
    await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: { enabled: true, verify: true } });
    expect((await claimedPipeline()).subagents).toEqual({ scope: "pipeline", pref: { enabled: false, models: {} }, disabled: {} });
  });

  it("claims only the pipeline's models and limits, independently of chat", async () => {
    const key = "ai.pipelineSubagents";
    const value = { enabled: true, models: { codex: { gpt: { min: "low", max: "medium" } } }, maxPerTurn: 2, maxRunning: 1 };
    const put = (v: unknown) => call(t, "PUT", "/api/prefs", { key, value: v });
    expect((await put({ enabled: true })).status).toBe(400);
    expect((await put({ ...value, verify: true })).status).toBe(400);
    expect((await put({ ...value, maxPerTurn: 13 })).status).toBe(400);
    expect((await put(value)).status).toBe(200);
    await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: { enabled: false } });
    expect((await claimedPipeline()).subagents).toEqual({ scope: "pipeline", pref: value, disabled: {} });
  });

  it("isolates pipeline artifacts by lease, keeps deltas and sends controls back", async () => {
    const { id, claimId } = await claimedPipeline();
    const path = "/api/jobs/" + id + "/workspace";
    const post = (key: string, data: string, lease = claimId) => call(t, "POST", path.replace("/api/", "/api/bridge/"), { claimId: lease, key, data }, { bearer: bridge.token });
    expect((await post("page/doc", "draft", "clm_wrong")).status).toBe(409);
    expect((await post("page/doc", "draft")).status).toBe(200);
    await post("call/a1", "prompt");
    expect((await call(t, "GET", path)).body.rows).toEqual([{key:"page/doc",data:"draft",revision:1}]);
    expect((await call(t, "GET", path + "?key=call%2Fa1")).body.rows[0].data).toBe("prompt");
    await post("page/doc", "ready");
    expect((await call(t, "GET", path + "?since=1")).body.rows).toEqual([{key:"page/doc",data:"ready",revision:3}]);
    const control = { paused: true, priority: 5, skip: [], instructions: "" };
    expect((await call(t, "POST", path, control)).status).toBe(200);
    const reviews = {"w5/ref":"hold"};
    expect((await call(t,"POST",path,{reviews})).status).toBe(200);
    expect((await call(t,"GET","/api/jobs/" + id)).body.job.control).toEqual({...control,reviews});
    expect(JSON.parse((await post("page/other", "draft")).body.rows[0].data)).toEqual({...control,reviews});
  });

  it("stores a run's steps and their sub-agents, and serves only what changed since a cursor", async () => {
    const { id, claimId } = await claimedPipeline();
    t.setNow(5_000);
    const a1 = step("a1", { phase: "breakdown", status: "running", thinking: "reading page 3", inputs: [{ name: "source.txt", chars: 1200 }] });
    expect((await call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps: [a1] }, { bearer: bridge.token })).status).toBe(200);
    // A sub-agent the step consulted, through the sub-agent route, under the step's prefix.
    expect((await call(t, "POST", `/api/bridge/jobs/${id}/subtasks`, { claimId, subtasks: [step("a1t1", { status: "running" })] }, { bearer: bridge.token })).status).toBe(200);
    const first = (await call(t, "GET", `/api/jobs/${id}/steps?since=0`)).body as Json;
    expect(first.steps.map((s: RunStep) => s.id).sort()).toEqual(["a1", "a1t1"]);
    expect(first.steps.find((s: RunStep) => s.id === "a1")).toMatchObject({ phase: "breakdown", thinking: "reading page 3", inputs: [{ name: "source.txt", chars: 1200 }] });
    expect(first.at).toBe(5_000);

    t.setNow(6_000);
    await call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps: [{ ...a1, status: "done", outcome: "**Kept** 4 units" }] }, { bearer: bridge.token });
    const next = (await call(t, "GET", `/api/jobs/${id}/steps?since=${first.at}`)).body as Json;
    expect(next.steps).toHaveLength(1);
    expect(next.steps[0]).toMatchObject({ id: "a1", status: "done", outcome: "**Kept** 4 units" });
    expect(next.at).toBe(6_000);
    expect((await call(t, "GET", `/api/jobs/${id}/steps?since=${next.at}`)).body.steps).toEqual([]);
  });

  it("tells devices when a course run changes ({t: \"job\"}), so an open run fetches at once (performance plan 2.2)", async () => {
    const { id, claimId } = await claimedPipeline();
    const hints = () => t.sent.devices.filter((f) => (f as Json).t === "job" && (f as Json).jobId === id);
    expect(hints().length).toBeGreaterThan(0); // the claim
    let before = hints().length;
    await call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps: [step("a1", { status: "running" })] }, { bearer: bridge.token });
    expect(hints().length).toBe(before + 1);
    before = hints().length;
    await call(t, "POST", `/api/bridge/jobs/${id}`, { claimId, output: "(1/3) Week 2" }, { bearer: bridge.token });
    expect(hints().length).toBe(before + 1);
    // A run's hint isn't a chat hint: chats aren't asked to fetch.
    expect(t.sent.devices.some((f) => (f as Json).t === "chat")).toBe(false);
  });

  it("refuses malformed steps, other devices' calls and unknown jobs", async () => {
    const { id, claimId } = await claimedPipeline();
    const send = (steps: unknown[], token = bridge.token) => call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps }, { bearer: token });
    expect((await send([step("t1")])).status).toBe(400);
    expect((await send([step("a1", { phase: "nonsense" as never })])).status).toBe(400);
    expect((await send([step("a1", { thinking: "x".repeat(20_000) })])).status).toBe(400);
    expect((await send(Array.from({ length: 13 }, (_, i) => step(`a${i + 1}`)))).status).toBe(400);
    const other = await bridgeToken(t, "B");
    expect((await send([step("a1")], other.token)).status).toBe(409);
    expect((await call(t, "GET", "/api/jobs/nope/steps")).status).toBe(404);
  });

  it("keeps a finished run's steps and pictures for STEP_DAYS, then housekeeping removes them", async () => {
    const { id, claimId } = await claimedPipeline();
    await call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps: [step("a1")] }, { bearer: bridge.token });
    await call(t, "POST", `/api/bridge/jobs/${id}/pictures`, { claimId, pictures: [{ id: "a".repeat(32), mime: "image/jpeg", data: "QUJD" }] }, { bearer: bridge.token });
    const pictures = () => t.room.sql.exec<{ n: number }>("select count(*) n from pipeline_pictures").toArray()[0].n;
    await call(t, "POST", `/api/bridge/jobs/${id}`, { claimId, status: "done", output: "ok", files: [{ path: "result.json", mime: "application/json", text: "{}" }] }, { bearer: bridge.token });
    const finished = t.room.sql.exec<{ finished_at: number }>("select finished_at from jobs where id = ?", id).toArray()[0].finished_at;
    const jobs = (await import("../worker/src/api/jobs")).jobs;
    t.setNow(finished + (STEP_DAYS - 1) * 86_400_000);
    jobs.housekeeping!(t.room as never);
    expect((await call(t, "GET", `/api/jobs/${id}/steps`)).body.steps).toHaveLength(1);
    expect(pictures()).toBe(1);
    t.setNow(finished + (STEP_DAYS + 1) * 86_400_000);
    jobs.housekeeping!(t.room as never);
    expect((await call(t, "GET", `/api/jobs/${id}/steps`)).body.steps).toHaveLength(0);
    expect(pictures()).toBe(0);
  });
});
