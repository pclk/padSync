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
  return { id, claimId: job.claimId as string };
}

describe("the Worker", () => {
  beforeEach(async () => {
    t = testRoom();
    bridge = await bridgeToken(t, "A");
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

  it("keeps a finished run's steps for STEP_DAYS, then housekeeping removes them", async () => {
    const { id, claimId } = await claimedPipeline();
    await call(t, "POST", `/api/bridge/jobs/${id}/steps`, { claimId, steps: [step("a1")] }, { bearer: bridge.token });
    await call(t, "POST", `/api/bridge/jobs/${id}`, { claimId, status: "done", output: "ok", files: [{ path: "result.json", mime: "application/json", text: "{}" }] }, { bearer: bridge.token });
    const finished = t.room.sql.exec<{ finished_at: number }>("select finished_at from jobs where id = ?", id).toArray()[0].finished_at;
    const jobs = (await import("../worker/src/api/jobs")).jobs;
    t.setNow(finished + (STEP_DAYS - 1) * 86_400_000);
    jobs.housekeeping!(t.room as never);
    expect((await call(t, "GET", `/api/jobs/${id}/steps`)).body.steps).toHaveLength(1);
    t.setNow(finished + (STEP_DAYS + 1) * 86_400_000);
    jobs.housekeeping!(t.room as never);
    expect((await call(t, "GET", `/api/jobs/${id}/steps`)).body.steps).toHaveLength(0);
  });
});
