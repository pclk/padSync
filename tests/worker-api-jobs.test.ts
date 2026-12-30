import { beforeEach, describe, expect, it } from "vitest";
import { MAX_IMAGE, MAX_OUTPUT, MAX_PIPELINE_RESULT_BYTES, MAX_RESULT_BYTES, MAX_RESULT_FILES, MAX_RUN_PICTURE_CHARS, MAX_THINKING, ROW_BYTES, STALE_AFTER_MS } from "../worker/src/api/jobs";
import { MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES } from "../src/lib/bundle";
import { PART_CHARS } from "../src/lib/uploads";
import { testRoom, type TestRoom } from "./helpers/room";
import { PNG_DATA_URL, age, bridgeToken, call, type Json } from "./helpers/room-api";

// AI jobs in the Worker's API: the contract of the Next routes they replace (tests/jobs.test.ts,
// tests/review.test.ts, tests/ask-options.test.ts, tests/context-control.test.ts, tests/sweep-server.test.ts).

let t: TestRoom;
let bridgeA: { token: string; id: string };
let bridgeB: { token: string; id: string };

const baseJob = { notebookId: "nb1", sectionId: "s1", agent: "claude", question: "Is line 3 right?", context: "## Q1\nEvaluate $x$", image: PNG_DATA_URL };
const ask = (o: Record<string, unknown> = {}) => call(t, "POST", "/api/jobs", { ...baseJob, ...o });
const askId = async (o: Record<string, unknown> = {}) => (await ask(o)).body.job.id as string;
async function claimAs(b: { token: string }, agents: string[] = ["claude", "codex"], features?: string[]) {
  const res = await call(t, "POST", "/api/bridge/claim", { agents, info: { hostname: "mbp" }, features }, { bearer: b.token });
  expect(res.status).toBe(200);
  return res.body.job as Json;
}
const update = (b: { token: string }, id: string, body: Record<string, unknown>) => call(t, "POST", `/api/bridge/jobs/${id}`, body, { bearer: b.token });
const fetchJob = async (id: string) => (await call(t, "GET", `/api/jobs/${id}`)).body.job as Json;
const cancel = (id: string) => call(t, "POST", `/api/jobs/${id}/cancel`);
const stored = (id: string) => t.room.sql.exec<{ image: string | null; context: string; files: string | null }>("select image, context, files from jobs where id = ?", id).toArray()[0];

beforeEach(async () => {
  t = testRoom();
  bridgeA = await bridgeToken(t, "A");
  bridgeB = await bridgeToken(t, "B");
});

describe("creating jobs", () => {
  it("queues a valid job and wakes the bridge", async () => {
    t.sent.bridges.length = 0;
    const { status, body, headers } = await ask();
    expect(status).toBe(201);
    expect(body.job.status).toBe("queued");
    expect(headers.get("cache-control")).toBe("no-store");
    expect(t.sent.bridges).toEqual([{ t: "jobs" }]);
  });

  it.each([
    [{ agent: "gpt" }, "unknown agent"],
    [{ question: "   " }, "blank question"],
    [{ question: "x".repeat(4001) }, "question too long"],
    [{ image: "data:image/svg+xml;base64,PHN2Zz4=" }, "non-PNG image"],
    [{ image: "https://evil.test/x.png" }, "remote image URL"],
    [{ image: "data:image/png;base64,<script>" }, "non-base64 payload"],
    [{ notebookId: "" }, "missing notebook"],
    [{ options: { model: "--dangerously-skip-permissions" } }, "flag as model"],
    [{ options: { model: "a b" } }, "model with a space"],
    [{ options: { effort: "extreme" } }, "unknown effort"],
    [{ options: { sandbox: "danger-full-access" } }, "unknown option"],
  ])("rejects %j (%s)", async (o, why) => {
    expect((await ask(o)).status, why).toBe(400);
  });

  it("allows a job without an image, and defaults to no options", async () => {
    const { status, body } = await ask({ image: null });
    expect(status).toBe(201);
    expect(body.job.options).toEqual({});
  });

  it("needs a session; a device token can't create or list jobs", async () => {
    expect((await t.fetch("/api/jobs?sectionId=s1")).status).toBe(401);
    expect((await call(t, "GET", "/api/jobs?sectionId=s1", undefined, { bearer: bridgeA.token })).status).toBe(403);
    expect((await call(t, "POST", "/api/jobs", baseJob, { bearer: bridgeA.token })).status).toBe(403);
    expect((await call(t, "GET", "/api/jobs")).status).toBe(400);
  });

  it("lists newest first without image or context, with options and the bridge's last activity", async () => {
    await ask({ question: "first", options: { model: "gpt-6-astra", effort: "max", webSearch: true } });
    await ask({ question: "second" });
    await ask({ notebookId: "other", sectionId: "s9" });
    const res = await t.fetch("/api/jobs?sectionId=s1", { as: "session" });
    const text = await res.text();
    expect(text).not.toContain("base64");
    expect(text).not.toContain("Evaluate");
    const body = JSON.parse(text);
    expect(body.jobs.map((j: Json) => j.question)).toEqual(["second", "first"]);
    expect(body.jobs[1].options).toEqual({ model: "gpt-6-astra", effort: "max", webSearch: true });
    expect(body.bridgeSeenAt).toBeNull();
    expect((await call(t, "GET", "/api/jobs?notebookId=other")).body.jobs).toHaveLength(1);
    await claimAs(bridgeA);
    expect((await call(t, "GET", "/api/jobs?notebookId=nb1")).body.bridgeSeenAt).toEqual(expect.any(String));
  });

  it("404s an unknown job", async () => {
    expect((await call(t, "GET", "/api/jobs/job_nope")).status).toBe(404);
  });
});

describe("claiming", () => {
  it("hands out the oldest job first, with its image, context and options", async () => {
    const first = await askId({ question: "first", agent: "codex", options: { model: "gpt-6-astra", effort: "max", webSearch: true } });
    await askId({ question: "second" });
    const job = await claimAs(bridgeA);
    expect(job.id).toBe(first);
    expect(job.image).toBe(PNG_DATA_URL);
    expect(job.context).toContain("Evaluate");
    expect(job.options).toEqual({ model: "gpt-6-astra", effort: "max", webSearch: true });
  });

  it("never gives the same job to two bridges", async () => {
    await ask();
    const [a, b] = await Promise.all([claimAs(bridgeA), claimAs(bridgeB)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
    expect(await claimAs(bridgeA)).toBeNull();
  });

  it("only claims agents the bridge can run, and nothing without agents", async () => {
    await ask({ agent: "codex" });
    expect(await claimAs(bridgeA, ["claude"])).toBeNull();
    expect((await call(t, "POST", "/api/bridge/claim", { agents: [] }, { bearer: bridgeA.token })).status).toBe(400);
    expect(await t.op("jobs", "claim", { deviceId: bridgeA.id, agents: [], features: [] })).toBeNull();
    expect((await claimAs(bridgeA, ["codex"])).agent).toBe("codex");
  });

  it("reclaims a running job whose bridge went quiet, resetting its output", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    await update(bridgeA, id, { output: "half an answer" });
    age(t, id, STALE_AFTER_MS + 5000);
    expect((await claimAs(bridgeB)).id).toBe(id);
    expect((await fetchJob(id)).output).toBe("");
    expect((await update(bridgeA, id, { output: "late" })).status).toBe(409);
  });

  // PS-069: each claim is a lease; the run it replaced, even on the same Mac, can't write.
  it("refuses the replaced run's calls after the same Mac reclaims a stale job", async () => {
    // Ask jobs can't declare uploads over HTTP; the op can (like the uploads tests below).
    const id = (await t.op<Json>("jobs", "create", { ...baseJob, kind: "ask", files: [], uploads: [{ path: "a.pdf", mime: "application/pdf", size: 4, parts: 1 }], options: {} })).id as string;
    await call(t, "PUT", `/api/jobs/${id}/inputs`, { path: "a.pdf", part: 0, data: "QQ==" });
    const first = await claimAs(bridgeA);
    expect(first.claimId).toMatch(/^clm_/);
    age(t, id, STALE_AFTER_MS + 5000);
    const second = await claimAs(bridgeA);
    expect(second.id).toBe(id);
    expect(second.claimId).not.toBe(first.claimId);
    const old = first.claimId as string;
    expect((await update(bridgeA, id, { claimId: old, output: "stale", status: "done" })).status).toBe(409);
    expect((await call(t, "GET", `/api/bridge/jobs/${id}/inputs?path=a.pdf&part=0&claimId=${old}`, undefined, { bearer: bridgeA.token })).status).toBe(404);
    expect((await call(t, "POST", `/api/bridge/jobs/${id}/subtasks`, { claimId: old, subtasks: [] }, { bearer: bridgeA.token })).status).toBe(409);
    expect((await call(t, "GET", `/api/bridge/jobs/${id}/inputs?path=a.pdf&part=0&claimId=${second.claimId}`, undefined, { bearer: bridgeA.token })).body.data).toBe("QQ==");
    expect((await update(bridgeA, id, { claimId: second.claimId, output: "fresh", status: "done" })).status).toBe(200);
    expect(await fetchJob(id)).toMatchObject({ status: "done", output: "fresh" });
    expect((await call(t, "GET", `/api/bridge/jobs/${id}/inputs?path=a.pdf&part=0&claimId=nope`, undefined, { bearer: bridgeA.token })).status).toBe(400);
  });

  // PS-070: a finish whose answer was lost is sent again; the Worker already has it.
  it("treats the same run's repeated finish as done, and keeps what it saved", async () => {
    const id = await askId();
    const { claimId } = await claimAs(bridgeA);
    const files = [{ path: "result.json", mime: "application/json", text: "{\"ok\":true}" }];
    expect((await update(bridgeA, id, { claimId, output: "answer", status: "done", files })).status).toBe(200);
    const replay = await update(bridgeA, id, { claimId, output: "answer", status: "done", files });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual({ status: "done", cancelled: false });
    const job = await fetchJob(id);
    expect(job).toMatchObject({ status: "done", output: "answer" });
    expect(job.resultFiles[0].text).toBe("{\"ok\":true}");
    // Not another status, not another run, not a device without the lease.
    expect((await update(bridgeA, id, { claimId, status: "error", error: "x" })).status).toBe(409);
    expect((await update(bridgeA, id, { claimId: "clm_other", status: "done" })).status).toBe(409);
    expect((await update(bridgeB, id, { claimId, status: "done" })).status).toBe(409);
  });

  it("still tells a run its job was cancelled", async () => {
    const id = await askId();
    const { claimId } = await claimAs(bridgeA);
    await cancel(id);
    expect((await update(bridgeA, id, { claimId, status: "done", output: "late" })).body).toEqual({ status: "cancelled", cancelled: true });
  });

  it("does not reclaim an active running job", async () => {
    await ask();
    await claimAs(bridgeA);
    expect(await claimAs(bridgeB)).toBeNull();
  });

  it("ignores cancelled jobs", async () => {
    const id = await askId();
    await cancel(id);
    expect(await claimAs(bridgeA)).toBeNull();
  });

  it("runs course jobs side by side, but skips a course the bridge is busy with", async () => {
    const course = (notebookId: string, kind: "sources" | "pipeline") =>
      askId({ kind, notebookId, sectionId: null, image: undefined, context: undefined, ...(kind === "pipeline" ? { files: [{ path: "pipeline.json", mime: "application/json", text: "{}" }] } : {}) });
    const claimBusy = async (busy: string[]) =>
      (await call(t, "POST", "/api/bridge/claim", { agents: ["claude"], features: ["sources", "pipeline"], busy }, { bearer: bridgeA.token })).body.job as Json;
    const a1 = await course("courseA", "pipeline");
    const a2 = await course("courseA", "sources");
    const b1 = await course("courseB", "pipeline");
    expect((await claimBusy([])).id).toBe(a1);
    // courseA is running here: its scan waits, and courseB's proposal goes ahead of it.
    expect((await claimBusy(["courseA"])).id).toBe(b1);
    expect(await claimBusy(["courseA", "courseB"])).toBeNull();
    expect((await claimBusy(["courseB"])).id).toBe(a2);
  });

  it("is the bridge's heartbeat, records its host, and hands it a live pass and the server's clock", async () => {
    const res = await call(t, "POST", "/api/bridge/claim", { agents: ["claude"], info: { hostname: "mbp", version: "1.2" } }, { bearer: bridgeA.token });
    expect(res.body).toMatchObject({ job: null, serverTime: expect.any(Number), livePass: expect.any(String) });
    const tokens = (await call(t, "GET", "/api/tokens")).body.tokens as Json[];
    expect(tokens.find((x) => x.id === bridgeA.id)).toMatchObject({ lastUsedAt: expect.any(String), lastSeenInfo: { hostname: "mbp", version: "1.2" } });
  });
});

describe("bridge updates", () => {
  it("streams output then completes", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    expect((await update(bridgeA, id, { output: "Line 3 is" })).body).toEqual({ status: "running", cancelled: false });
    expect((await update(bridgeA, id, { append: " wrong." })).status).toBe(200);
    expect((await update(bridgeA, id, { status: "done" })).body.status).toBe("done");
    const job = await fetchJob(id);
    expect(job).toMatchObject({ output: "Line 3 is wrong.", status: "done", finishedAt: expect.any(String) });
  });

  it("an empty update is a heartbeat: keeps the job fresh, changes nothing else", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    await update(bridgeA, id, { output: "so far" });
    age(t, id, STALE_AFTER_MS - 1000);
    expect((await update(bridgeA, id, {})).body).toEqual({ status: "running", cancelled: false });
    age(t, id, 2000);
    expect(await claimAs(bridgeB)).toBeNull();
    expect((await fetchJob(id)).output).toBe("so far");
  });

  it("records errors", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    await update(bridgeA, id, { status: "error", error: "claude not logged in" });
    expect(await fetchJob(id)).toMatchObject({ status: "error", error: "claude not logged in" });
  });

  it("only the claiming bridge may write, and only while running", async () => {
    const id = await askId();
    expect((await update(bridgeA, id, { output: "x" })).status).toBe(409);
    await claimAs(bridgeA);
    expect((await update(bridgeB, id, { output: "hijack" })).status).toBe(409);
    await update(bridgeA, id, { status: "done", output: "final" });
    expect((await update(bridgeA, id, { output: "rewrite" })).status).toBe(409);
    expect((await fetchJob(id)).output).toBe("final");
  });

  it("tells the bridge when the user cancelled; cancelling twice is a conflict", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    expect((await cancel(id)).status).toBe(200);
    expect((await update(bridgeA, id, { output: "more" })).body).toEqual({ status: "cancelled", cancelled: true });
    expect((await fetchJob(id)).status).toBe("cancelled");
    expect((await cancel(id)).status).toBe(409);
  });

  it("caps output size in code points", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    await update(bridgeA, id, { output: "a".repeat(MAX_OUTPUT - 1) });
    await update(bridgeA, id, { append: "😀😀overflow" });
    const out = (await fetchJob(id)).output as string;
    expect(Array.from(out)).toHaveLength(MAX_OUTPUT);
    expect(out.endsWith("a😀")).toBe(true);
  });

  it("rejects append and output together, oversize payloads and a running status", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    expect((await update(bridgeA, id, { append: "a", output: "b" })).status).toBe(400);
    expect((await update(bridgeA, id, { output: "a".repeat(MAX_OUTPUT + 1) })).status).toBe(400);
    expect((await update(bridgeA, id, { status: "running" })).status).toBe(400);
  });

  it("a revoked bridge is cut off mid-job", async () => {
    const id = await askId();
    await claimAs(bridgeA);
    await call(t, "DELETE", `/api/tokens/${bridgeA.id}`);
    expect((await update(bridgeA, id, { output: "x" })).status).toBe(401);
  });

  it("a session can't use bridge endpoints; garbage tokens are refused before the body is read", async () => {
    expect((await call(t, "POST", "/api/bridge/claim", { agents: ["claude"] })).status).toBe(401);
    for (const bearer of ["garbage", "psd_short", `psd_${"A".repeat(43)}`]) expect((await call(t, "POST", "/api/bridge/claim", "{nope", { bearer })).status).toBe(401);
    expect((await call(t, "POST", "/api/bridge/claim", { agents: ["gpt"] }, { bearer: bridgeA.token })).status).toBe(400);
  });

  it("whoami identifies the device", async () => {
    expect((await call(t, "GET", "/api/bridge/whoami", undefined, { bearer: bridgeA.token })).body).toEqual({ device: { id: bridgeA.id, name: "A" } });
  });
});

describe("state × action", () => {
  for (const state of ["queued", "running", "done", "error", "cancelled"] as const) {
    for (const action of ["claim", "update", "heartbeat", "done", "error", "cancel"] as const) {
      it(`${state} × ${action}`, async () => {
        const id = await askId();
        if (state !== "queued") await claimAs(bridgeA);
        if (state === "done" || state === "error") await update(bridgeA, id, { status: state });
        if (state === "cancelled") await cancel(id);
        if (action === "claim") expect(!!(await claimAs(bridgeB))).toBe(state === "queued");
        else if (action === "cancel") expect((await cancel(id)).status === 200).toBe(state === "queued" || state === "running");
        else {
          const u = action === "update" ? { output: "answer" } : action === "heartbeat" ? {} : { status: action };
          const r = await update(bridgeA, id, u);
          expect(r.status === 200 && !r.body.cancelled).toBe(state === "running");
          if (state !== "running") expect((await fetchJob(id)).status).toBe(state);
        }
      });
    }
  }
});

describe("job storage", () => {
  it("keeps image and context while running and drops them when done", async () => {
    const id = await askId();
    expect((await claimAs(bridgeA)).image).toBe(PNG_DATA_URL);
    await update(bridgeA, id, { append: "hi" });
    expect(stored(id).image).toBe(PNG_DATA_URL);
    await update(bridgeA, id, { status: "done" });
    expect(stored(id)).toEqual({ image: null, context: "", files: null });
  });

  it("drops them when the job errors or is cancelled", async () => {
    const a = await askId();
    await claimAs(bridgeA);
    await update(bridgeA, a, { status: "error", error: "boom" });
    expect(stored(a)).toMatchObject({ image: null, context: "" });
    const b = await askId();
    await cancel(b);
    expect(stored(b)).toMatchObject({ image: null, context: "" });
  });
});

describe("job files", () => {
  const create = (files: unknown, options: object = {}) => ask({ sectionId: "s", files, options });
  const md = (path: string) => ({ path, mime: "text/markdown", text: "x" });
  const PNG_B64 = PNG_DATA_URL.split(",")[1];

  it("rejects unsafe paths, duplicates, wrong encodings and oversize bundles", async () => {
    for (const p of ["../x.md", ".hidden", "a/b/c.md", "/abs.md", "a\\\\b.md", "", "x".repeat(200)]) expect((await create([md(p)])).status, p).toBe(400);
    expect((await create([md("a.md"), md("A.md")])).status).toBe(400);
    expect((await create([{ path: "a.png", mime: "image/png", text: "x" }])).status).toBe(400);
    expect((await create([{ path: "a.md", mime: "text/markdown", base64: "AAAA" }])).status).toBe(400);
    expect((await create([{ path: "a.sh", mime: "application/x-sh", text: "rm -rf" }])).status).toBe(400);
    expect((await create([{ path: "a.png", mime: "image/png", base64: "A".repeat(MAX_BUNDLE_BYTES + 4) }])).status).toBe(400);
    expect((await create([md("ok.md")], { allowEdits: true, allowCode: true })).status).toBe(201);
  });

  it("hands files to the claimer, drops them on finish, and keeps returned files", async () => {
    const files = [md("notebook.md"), { path: "renders/01.png", mime: "image/png", base64: PNG_B64 }];
    const id = (await create(files, { allowEdits: true })).body.job.id;
    expect(JSON.stringify((await call(t, "GET", "/api/jobs?sectionId=s")).body)).not.toContain("notebook.md");
    const claimed = await claimAs(bridgeA);
    expect(claimed.files).toEqual(files);
    expect(claimed.options).toEqual({ allowEdits: true });
    const out = [{ path: "notebook.json", mime: "application/json", text: '{"sections":[]}' }, { path: "plot.png", mime: "image/png", base64: PNG_B64 }];
    expect((await update(bridgeA, id, { output: "x", files: out })).status).toBe(400);
    expect((await update(bridgeA, id, { output: "done", status: "done", files: out })).status).toBe(200);
    expect(stored(id).files).toBeNull();
    expect((await call(t, "GET", "/api/jobs?sectionId=s")).body.jobs[0].resultFiles).toEqual([
      { path: "notebook.json", mime: "application/json", size: 15 },
      { path: "plot.png", mime: "image/png", size: PNG_B64.length },
    ]);
    expect((await fetchJob(id)).resultFiles).toEqual([
      { path: "notebook.json", mime: "application/json", size: 15, text: '{"sections":[]}' },
      { path: "plot.png", mime: "image/png", size: PNG_B64.length, base64: PNG_B64 },
    ]);
  });
});

describe("uploads", () => {
  // An ask job can't declare uploads; a chat turn can (worker-api-chat.test.ts). These go through the op.
  async function uploading(size: number) {
    const job = await t.op<Json>("jobs", "create", { ...baseJob, kind: "ask", files: [], uploads: [{ path: "scan.pdf", mime: "application/pdf", size, parts: Math.ceil(size / PART_CHARS) }], options: {} });
    expect(job.status).toBe("uploading");
    return job.id as string;
  }
  const put = (id: string, body: unknown) => call(t, "PUT", `/api/jobs/${id}/inputs`, body);

  it("checks each part, queues the job with the last one, and hands the parts to its claimer", async () => {
    const id = await uploading(PART_CHARS + 4);
    t.sent.bridges.length = 0;
    expect((await put(id, { path: "other.pdf", part: 0, data: "QQ==" })).status).toBe(400);
    expect((await put(id, { path: "scan.pdf", part: 2, data: "QQ==" })).status).toBe(400);
    expect((await put(id, { path: "scan.pdf", part: 1, data: "QUFB" + "QQ==" })).status).toBe(400);
    expect((await put(id, { path: "scan.pdf", part: 1, data: "QQ==" })).body).toEqual({ status: "uploading", received: 1, expected: 2 });
    expect((await put(id, { path: "scan.pdf", part: 1, data: "QQ==" })).body).toEqual({ status: "uploading", received: 1, expected: 2 });
    expect(t.sent.bridges).toEqual([]);
    expect((await put(id, { path: "scan.pdf", part: 0, data: "A".repeat(PART_CHARS) })).body).toEqual({ status: "queued", received: 2, expected: 2 });
    expect(t.sent.bridges).toEqual([{ t: "jobs" }]);
    expect((await put(id, { path: "scan.pdf", part: 0, data: "A".repeat(PART_CHARS) })).body).toEqual({ error: "job is queued, not uploading", jobStatus: "queued" });
    expect((await put("job_nope", { path: "scan.pdf", part: 0, data: "QQ==" })).status).toBe(404);

    const input = (b: { token: string }, part: number) => call(t, "GET", `/api/bridge/jobs/${id}/inputs?path=scan.pdf&part=${part}`, undefined, { bearer: b.token });
    expect((await input(bridgeA, 1)).status).toBe(404); // not running yet
    await claimAs(bridgeA);
    expect((await input(bridgeA, 1)).body).toEqual({ data: "QQ==" });
    expect((await input(bridgeB, 1)).status).toBe(404);
    expect((await call(t, "GET", `/api/bridge/jobs/${id}/inputs?path=scan.pdf&part=-1`, undefined, { bearer: bridgeA.token })).status).toBe(400);
    await update(bridgeA, id, { status: "done" });
    expect(t.room.sql.exec("select * from job_inputs").toArray()).toEqual([]);
  });

  it("cancelling an upload drops its parts", async () => {
    const id = await uploading(8);
    await put(id, { path: "scan.pdf", part: 0, data: "QUFBQQ==" });
    expect((await cancel(id)).body.job.status).toBe("cancelled");
    expect(t.room.sql.exec("select * from job_inputs").toArray()).toEqual([]);
  });
});

describe("device stamps", () => {
  it("merge into the trace, first stamp wins, and need a session", async () => {
    const id = await askId();
    const post = (trace: unknown, as?: "none") => (as ? t.fetch(`/api/jobs/${id}/trace`, { method: "POST", body: JSON.stringify({ trace }) }).then((r) => ({ status: r.status })) : call(t, "POST", `/api/jobs/${id}/trace`, { trace }));
    expect((await post({ "client.response": 5, "client.clock_offset": -400 })).status).toBe(200);
    expect((await post({ "client.response": 9, "client.done_seen": 12 })).status).toBe(200);
    expect((await post({ "bridge.claimed": 3 })).status).toBe(400);
    expect((await post({ "client.done_seen": 1 }, "none")).status).toBe(401);
    expect((await call(t, "POST", "/api/jobs/job_nope/trace", { trace: { "client.x": 1 } })).status).toBe(404);
    const trace = JSON.parse(t.room.sql.exec<{ trace: string }>("select trace from jobs where id = ?", id).toArray()[0].trace);
    expect(trace).toEqual({ "client.response": 5, "client.clock_offset": -400, "client.done_seen": 12 });
  });
});

describe("row size", () => {
  // Per file in the stored JSON besides its payload: the longest path, a mime, the keys.
  const FILE_OVERHEAD = 164 + 80 + 40;

  it("the caps keep every job's row under SQLite's limit, at its largest", () => {
    // While it runs and its output, thinking and error grow: code points of up to 4 bytes, UTF-16 units of up to 3.
    const growth = 4 * (MAX_OUTPUT + MAX_THINKING) + 3 * 4000;
    const small = 3 * 4000 + 20_000; // question, options, trace, ids and times
    const ask = MAX_BUNDLE_BYTES + MAX_BUNDLE_FILES * FILE_OVERHEAD + MAX_IMAGE + 3 * 100_000 + growth + small;
    // A done chat turn keeps its files for replay beside what came back; its context and attachment list are bounded.
    const chat = MAX_BUNDLE_BYTES + MAX_BUNDLE_FILES * FILE_OVERHEAD + MAX_RESULT_BYTES + MAX_RESULT_FILES * FILE_OVERHEAD
      + growth + small + 2000 * 110 + 500 + 84 * FILE_OVERHEAD + 20 * FILE_OVERHEAD;
    expect(ask).toBeLessThan(ROW_BYTES);
    expect(chat).toBeLessThan(ROW_BYTES);
    expect(MAX_PIPELINE_RESULT_BYTES + FILE_OVERHEAD + growth + small).toBeLessThan(ROW_BYTES);
  });

  it("counts files as stored bytes, so multi-byte or escaped text can't pass as short", async () => {
    // Under the cap in characters, over it in UTF-8: each of these is 3 bytes.
    const wide = "中".repeat(Math.ceil(MAX_BUNDLE_BYTES / 3) + 10);
    expect(wide.length).toBeLessThan(MAX_BUNDLE_BYTES);
    expect((await ask({ files: [{ path: "notes.md", mime: "text/markdown", text: wide }] })).status).toBe(400);
    // Newlines double when escaped.
    expect((await ask({ files: [{ path: "notes.md", mime: "text/markdown", text: "\n".repeat(MAX_BUNDLE_BYTES / 2 + 10) }] })).status).toBe(400);
    expect((await ask({ files: [{ path: "notes.md", mime: "text/markdown", text: "中".repeat(1000) }] })).status).toBe(201);
  });
});

describe("sources jobs (Update sources)", () => {
  const scan = () => call(t, "POST", "/api/jobs", { kind: "sources", notebookId: "folder1", agent: "claude", question: JSON.stringify({ course: "CS1231S" }) });

  it("go only to a bridge that can scan, whatever agents it runs", async () => {
    const id = (await scan()).body.job.id as string;
    expect(await claimAs(bridgeA, ["codex"], ["chat"])).toBeNull();
    const job = await claimAs(bridgeA, ["codex"], ["chat", "sources"]);
    expect(job).toMatchObject({ id, kind: "sources", notebookId: "folder1" });
    const report = JSON.stringify({ version: 1, course: "CS1231S", found: true, files: [] });
    expect((await update(bridgeA, id, { output: report, status: "done" })).status).toBe(200);
    expect(await fetchJob(id)).toMatchObject({ status: "done", output: report });
  });

  it("are never handed to a bridge as an ask", async () => {
    await scan();
    expect(await claimAs(bridgeA, ["claude"], [])).toBeNull();
  });
});

describe("pipeline jobs (Process sources)", () => {
  const process = (agent = "claude") =>
    call(t, "POST", "/api/jobs", {
      kind: "pipeline", notebookId: "folder1", agent, question: "Process CS1231S",
      files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify({ version: 1, course: "CS1231S", step: "process" }) }],
    });

  it("delivers an oversized week with its semantic tree only for a claimed pipeline result", async () => {
    const text = JSON.stringify({ version: 1, pages: [{ html: "中".repeat(350_000), semantic: { text: "中".repeat(350_000) } }] });
    const file = { path: "result.json", mime: "application/json", text };
    const askJob = await askId();
    const askClaim = await claimAs(bridgeA);
    expect((await update(bridgeA, askJob, { claimId: askClaim.claimId, status: "done", files: [file] })).status).toBe(400);
    expect((await fetchJob(askJob)).status).toBe("running");

    const id = (await process()).body.job.id;
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const finish = (files: (typeof file)[]) => update(bridgeA, id, { claimId, status: "done", files });
    expect((await finish([{ ...file, path: "other.json" }])).status).toBe(400);
    expect((await finish([{ ...file, text: "\n".repeat(MAX_PIPELINE_RESULT_BYTES / 2) }])).status).toBe(400);
    expect((await finish([file])).status).toBe(200);
    expect((await fetchJob(id)).resultFiles[0].text).toBe(text);
  });

  it("keeps the current file and model after parallel calls resume under an old pause line", async () => {
    const id = (await process()).body.job.id as string;
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const path = "/api/jobs/" + id + "/workspace";
    const poll = async () => (await call(t, "GET", path + "?since=9999")).body;
    const emit = async (key: string, data: unknown) => {
      const r = await call(t, "POST", "/api/bridge/jobs/" + id + "/" + key, { claimId, ...data as object }, { bearer: bridgeA.token });
      expect(r.status).toBe(200);
    };
    const report = (value: object) => emit("workspace", { key: "recovery", data: JSON.stringify(value) });
    const output = "(6/149) Lecture01_full.pdf\n(7/149) Lecture02.pdf: reading the maths on pages 36, 62\nUsage paused · retrying 4:20 PM";
    await update(bridgeA, id, { output, claimId });
    await report({ reason: "Usage paused · retrying 4:20 PM", task: "Transcribe pages", failedCount: 2 });
    expect(await poll()).toMatchObject({ rows: [], progress: {
      status: "Usage paused", blocked: true, position: "File 7 of 149", done: 6, total: 149, file: "Lecture02.pdf", failed: 2,
    } });
    const step = { id: "a2", phase: "maths", title: "Read pages 36 and 62", status: "running", createdAt: 1,
      model: "gpt-6.3-astra", account: "codex_home", agent: "codex" };
    await emit("steps", { steps: [step, { ...step, id: "a3" }] });
    expect((await poll()).progress).toMatchObject({ active: 2, blocked: false, status: "Running", message: "Another task is waiting · Transcribe pages" });
    await report({ selected: "gpt-6.3-astra · codex_home" });
    for (const offset of [10, 20]) {
      const steps = Array.from({ length: 10 }, (_, n) => ({ ...step, id: "a" + (offset + n), status: "done" }));
      await emit("steps", { steps });
    }
    const live = (await poll()).progress;
    expect(live).toMatchObject({ status: "Running", caption: "Reading maths", model: "gpt-6.3-astra · codex_home", active: 2 });
    expect(live.message).toBeUndefined();
    expect(JSON.stringify(live)).not.toContain("Usage paused");
    await call(t, "POST", path, { paused: true });
    expect((await poll()).progress.status).toBe("Pausing");
    await emit("steps", { steps: [{ ...step, status: "done" }, { ...step, id: "a3", status: "done" }] });
    expect((await poll()).progress.status).toBe("Paused");
    await call(t, "POST", path, { paused: false });
    expect((await poll()).progress).toMatchObject({ status: "Running", active: 0 });
    await update(bridgeA, id, { output: "(2/7) Week 4\nWeek 4: pages", claimId });
    expect((await poll()).progress).toMatchObject({ stage: "weeks", position: "Week 2 of 7", done: 1, total: 7 });
    await call(t, "POST", "/api/jobs/" + id + "/cancel");
    expect((await poll()).progress).toBeUndefined();
  });

  it("uses live pipeline overrides when claiming a queued run and preserves the original job", async () => {
    const id = (await process()).body.job.id as string;
    const path = "/api/jobs/" + id + "/workspace";
    const routing = { primary: "codex:codex_work:first:v1", effort: "high", mechanical: "primary", fallbacks: [] };
    expect((await call(t, "POST", path, { paused: true, routing })).status).toBe(200);
    expect(await claimAs(bridgeA, ["claude"], ["pipeline"])).toBeNull();
    expect(await claimAs(bridgeA, ["codex"], ["pipeline"])).toMatchObject({ id, agent: "claude" });
    expect((await call(t, "POST", path, { routing: null })).status).toBe(200);
    expect(JSON.parse((await call(t, "GET", path + "?key=control")).body.rows[0].data)).toMatchObject({ paused: true, routing: null });
    expect(await claimAs(bridgeB, ["claude"], ["pipeline"])).toBeNull();
  });

  it("retires interrupted steps on reclaim and keeps both cards and call artifacts from the sleeping bridge", async () => {
    const id = (await process()).body.job.id;
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const post = (path: string, data: object) => call(t, "POST", `/api/bridge/jobs/${id}/${path}`, { claimId, ...data }, { bearer: bridgeA.token });
    const step = { id: "a1", agent: "claude", account: "claude", model: "opus", title: "Read", status: "running", createdAt: 1 };
    expect((await post("steps", { steps: [step, { ...step, id: "a9", status: "done" }] })).status).toBe(200);
    expect((await post("workspace", { key: "call/a12", data: "{}" })).status).toBe(200);
    age(t, id, STALE_AFTER_MS + 1);
    const second = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    expect(second.lastStep).toBe(12);
    expect((await post("steps", { steps: [step] })).status).toBe(409);
    expect((await post("workspace", { key: "call/a12", data: "stale" })).status).toBe(409);
    const { steps } = (await call(t, "GET", `/api/jobs/${id}/steps`)).body;
    expect(steps).toContainEqual(expect.objectContaining({ id: "a1", status: "cancelled", endedAt: expect.any(Number) }));
    expect(steps).toContainEqual(expect.objectContaining({ id: "a9", status: "done" }));
  });

  it("charges a picture once at the run limit and rejects a whole oversized batch", async () => {
    const id = (await process()).body.job.id;
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const send = (...ids: string[]) => call(t, "POST", `/api/bridge/jobs/${id}/pictures`, {
      claimId, pictures: ids.map(i => ({ id: i.repeat(32), mime: "image/png", data: "QUJD" })),
    }, { bearer: bridgeA.token });
    // Represent a full course without allocating 160 MB in the fixture.
    t.room.sql.exec("insert into pipeline_pictures values(?,?,?,?,?)", id, "a".repeat(32), "image/png", "QUJD", MAX_RUN_PICTURE_CHARS - 4);
    expect((await send("b", "c")).status).toBe(409);
    expect(t.room.sql.exec("select id from pipeline_pictures where job_id=?", id).toArray()).toHaveLength(1);
    expect((await send("a", "b", "b")).status).toBe(200);
    expect((await send("a", "b")).status).toBe(200);
    expect((await send("c")).status).toBe(409);
  });

  it("keep their pictures apart from their pages, for the app to put in", async () => {
    const id = (await process()).body.job.id as string;
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const name = (n: number) => n.toString(16).padStart(32, "0");
    const picture = (n: number, chars = 8) => ({ id: name(n), mime: "image/webp", data: "A".repeat(chars) });
    const send = (b: { token: string }, pictures: unknown[], claim = claimId) => call(t, "POST", `/api/bridge/jobs/${id}/pictures`, { claimId: claim, pictures }, { bearer: b.token });
    const get = (...ns: (number | string)[]) => call(t, "GET", `/api/jobs/${id}/pictures?ids=${ns.map((n) => (typeof n === "string" ? n : name(n))).join(",")}`);
    expect((await send(bridgeA, [picture(1), picture(2, 1_000_000)])).status).toBe(200);
    // Named by content: sent twice, kept once.
    expect((await send(bridgeA, [picture(1), picture(3, 1_000_000)])).status).toBe(200);
    expect(t.room.sql.exec<{ n: number }>("select count(*) n from pipeline_pictures where job_id = ?", id).toArray()[0].n).toBe(3);
    // One answer holds what fits; the app asks again for the rest, and one it doesn't have is left out.
    const first = (await get(1, 2, 3, 9)).body.pictures;
    expect(Object.keys(first)).toEqual([name(1), name(2)]);
    expect(first[name(1)]).toEqual({ mime: "image/webp", data: "AAAAAAAA" });
    expect(Object.keys((await get(3, 9)).body.pictures)).toEqual([name(3)]);
    // Only the bridge running it may add, and only pictures.
    expect((await send(bridgeB, [picture(4)])).status).toBe(409);
    expect((await send(bridgeA, [picture(4)], "clm_another")).status).toBe(409);
    for (const bad of [{ ...picture(4), mime: "text/html" }, { ...picture(4), data: "<svg>" }, { ...picture(4), id: "../4" }, picture(4, 1_900_000)]) expect((await send(bridgeA, [bad])).status).toBe(400);
    expect((await get("nope")).status).toBe(400);
    await call(t, "POST", `/api/jobs/${id}/cancel`);
    expect((await send(bridgeA, [picture(4)])).status).toBe(409);
  });

  it("go only to a bridge with the pipeline that runs the agent named", async () => {
    const id = (await process()).body.job.id as string;
    expect(await claimAs(bridgeA, ["claude"], ["chat", "sources"])).toBeNull();
    expect(await claimAs(bridgeA, ["codex"], ["chat", "sources", "pipeline"])).toBeNull();
    const job = await claimAs(bridgeA, ["claude"], ["chat", "sources", "pipeline"]);
    expect(job).toMatchObject({ id, kind: "pipeline", notebookId: "folder1" });
    expect(job.files[0].path).toBe("pipeline.json");
    const result = { path: "result.json", mime: "application/json", text: JSON.stringify({ version: 1, pages: [] }) };
    expect((await update(bridgeA, id, { output: "1 processed", status: "done", files: [result] })).status).toBe(200);
    expect(await fetchJob(id)).toMatchObject({ status: "done", resultFiles: [{ path: "result.json", text: result.text }] });
  });
});

// PS-099: a notebook's standalone jobs come from their own index, past any number of chat turns.
describe("listing a notebook's jobs", () => {
  it("lists standalone jobs newest first (ties by insertion) without walking its chat turns", async () => {
    t.setNow(1_800_000_000_000);
    const ids = [await askId(), await askId(), await askId()];
    t.room.transaction(() => {
      for (let i = 0; i < 300; i++) {
        t.room.sql.exec("insert into jobs (id, kind, notebook_id, agent, question, status, created_at, updated_at, thread_id, turn) values (?, 'chat', 'nb1', 'claude', 'q', 'done', ?, ?, 'th', ?)", `c${i}`, 1_900_000_000_000 + i, 1_900_000_000_000 + i, i + 1);
      }
    });
    const listed = (await call(t, "GET", "/api/jobs?notebookId=nb1")).body.jobs as Json[];
    expect(listed.map((j) => j.id)).toEqual([...ids].reverse());
    const plan = t.room.sql.exec<{ detail: string }>("explain query plan select * from jobs where thread_id is null and notebook_id = ? order by created_at desc, rowid desc limit 20", "nb1").toArray().map((r) => r.detail).join("\n");
    expect(plan).toContain("jobs_standalone_notebook_idx");
  });
});

describe("phone job controls", () => {
  const overview = async () => (await call(t, "GET", "/api/jobs/overview")).body.jobs as Json[];
  const remote = (requestId = crypto.randomUUID(), action = "scan") =>
    call(t, "POST", "/api/jobs/course-requests", { courseId: "nb1", requestId, action, target: "mac" });
  const prepare = (id: string, body: object) => call(t, "POST", "/api/jobs/" + id + "/prepare", {
    owner: crypto.randomUUID(), target: "mac", ...body,
  });
  beforeEach(() => {
    t.room.sql.exec(`insert into entities(id,kind,notebook_id,data,hlc,seq)
      values('nb1','folder','nb1','{"course":{"code":"CS"}}','1',1)`);
  });

  it("requires a session and excludes inputs, answers and deleted chats", async () => {
    expect((await t.fetch("/api/jobs/overview")).status).toBe(401);
    expect((await call(t, "GET", "/api/jobs/overview", undefined, { bearer: bridgeA.token })).status).toBe(403);
    expect((await call(t, "POST", "/api/jobs/course-requests", {}, { bearer: bridgeA.token })).status).toBe(403);
    const id = await askId();
    const activity = "/api/jobs/" + id + "/activity";
    expect((await t.fetch(activity)).status).toBe(401);
    expect((await call(t, "GET", activity, undefined, { bearer: bridgeA.token })).status).toBe(403);
    expect((await call(t, "GET", activity)).status).toBe(404);
    await claimAs(bridgeA);
    await update(bridgeA, id, { output: "private reply" });
    const thread = (await call(t, "POST", "/api/chat/threads", { notebookId: "nb2", agent: "claude" })).body.thread;
    const turn = (await call(t, "POST", "/api/chat/threads/" + thread.id + "/turns", { question: "Explain this" })).body.turn;
    const list = await overview();
    expect(list).toMatchObject([{ id: turn.jobId, kind: "chat" }, { id, kind: "ask", status: "running" }]);
    expect(JSON.stringify(list)).not.toMatch(/base64|Evaluate|private reply/);
    await call(t, "DELETE", "/api/chat/threads/" + thread.id);
    expect(await overview()).toHaveLength(1);
  });

  it("keeps background helpers reachable after the lead finishes, even beyond recent history", async () => {
    const id = await askId({ kind: "chat" });
    const { claimId } = await claimAs(bridgeA, ["claude"], ["chat"]);
    const sub = { id: "t1", agent: "claude", account: "claude", model: "opus", title: "Study", status: "running", background: true, createdAt: 1 };
    await call(t, "POST", "/api/bridge/jobs/" + id + "/subtasks", { claimId, subtasks: [sub] }, { bearer: bridgeA.token });
    await update(bridgeA, id, { status: "done" });
    for (let i = 0; i < 31; i++) await cancel(await askId());
    const active = await askId();
    const list = await overview();
    expect(list).toHaveLength(32);
    expect(list.some(j => j.id === active)).toBe(true);
    expect(list.find(j => j.id === id).subtasks).toMatchObject([{ id: "t1", stopping: false }]);
    await call(t, "POST", "/api/jobs/" + id + "/subtasks/t1/cancel");
    expect((await overview()).find(j => j.id === id).subtasks[0].stopping).toBe(true);
  });

  it("enqueues once with one owner, after the selected desktop supplies inputs", async () => {
    const requestId = crypto.randomUUID();
    const { id } = (await remote(requestId)).body;
    expect((await remote(requestId)).body.id).toBe(id);
    expect((await remote()).status).toBe(409);
    expect(t.sent.bridges).toContainEqual({ t: "course" });
    expect(await claimAs(bridgeA, ["claude"], ["sources"])).toBeNull();
    expect((await call(t, "GET", "/api/jobs/course-requests?target=browser")).body.requests).toEqual([]);
    expect((await call(t, "GET", "/api/jobs/course-requests?target=mac")).body.requests).toMatchObject([{ id }]);
    const owner = crypto.randomUUID();
    const job = { kind: "sources", notebookId: "nb1", question: '{"course":"CS"}', agent: "claude" };
    expect((await prepare(id, { target: "browser", job })).status).toBe(409);
    expect((await prepare(id, { job: { ...job, notebookId: "nb2" } })).status).toBe(409);
    expect((await prepare(id, { owner, job })).body.queued).toBe(true);
    expect((await prepare(id, { job })).status).toBe(409);
    expect((await fetchJob(id)).courseOwner).toBe(owner);
    expect((await claimAs(bridgeA, ["claude"], ["sources"])).id).toBe(id);
  });

  const chosen = { id: "one", fingerprint: "original" };
  const selected = (files: object[], requestId = crypto.randomUUID(), action = "process") =>
    call(t, "POST", "/api/jobs/course-requests", { requestId, action, courseId: "nb1", target: "mac", files });
  function seedFiles() {
    for (const [seq, id, course] of [[2, "one", "nb1"], [3, "two", "nb1"], [4, "other", "nb2"]] as const) {
      t.room.sql.exec("insert into entities(id,kind,notebook_id,data,hlc,seq) values(?,'source',?,?,'1',?)",
        id, course, JSON.stringify({ path: id + ".pdf", state: "new", fingerprint: "original" }), seq);
    }
  }
  const prepared = (only?: string[]) => ({
    kind: "pipeline", agent: "claude", notebookId: "nb1", question: "Process", options: { pipelineStep: "process" },
    files: [{ path: "pipeline.json", mime: "application/json", text: JSON.stringify({
      step: "process", only, sourceWeeks: { one: 3 }, pageRanges: { one: "2-5" }, instructions: "private instructions",
      sources: ["one", "two"].map(id => ({ id, path: id + ".pdf", fingerprint: "original", state: "new" })),
    }) }],
  });

  it("rejects empty, duplicate, stale and cross-course picks and never widens a retry", async () => {
    seedFiles();
    expect((await selected([])).status).toBe(400);
    expect((await selected([chosen, chosen])).status).toBe(400);
    expect((await selected([chosen], crypto.randomUUID(), "scan")).status).toBe(400);
    expect((await selected([{ ...chosen, fingerprint: "old" }])).status).toBe(409);
    expect((await selected([{ ...chosen, id: "other" }])).status).toBe(409);
    const request = crypto.randomUUID();
    const { id } = (await selected([chosen], request)).body;
    expect(id).toBeTruthy();
    expect((await selected([chosen], request)).body.id).toBe(id);
    expect((await remote(request, "process")).status).toBe(409);
    expect((await selected([{ ...chosen, id: "two" }], request)).status).toBe(409);
    const url = "/api/jobs/course-requests?target=mac";
    expect((await call(t, "GET", url)).body.requests).toEqual([]);
    expect((await call(t, "GET", url + "&selection=1")).body.requests).toMatchObject([{ id, files: [chosen] }]);
    expect((await prepare(id, { job: prepared(["one", "two"]) })).body.queued).toBe(false);
    expect((await overview())[0]).toMatchObject({ selectedCount: 1, status: "error" });
    const next = (await selected([chosen])).body.id;
    t.room.sql.exec("update entities set deleted=1 where id='one'");
    expect((await prepare(next, { job: prepared(["one"]) })).body.queued).toBe(false);
    expect(await claimAs(bridgeA, ["claude"], ["pipeline"])).toBeNull();
  });

  it("shows live steps, the selected scope and results without full inputs or model transcripts", async () => {
    seedFiles();
    const { id } = (await selected([chosen])).body;
    const path = "/api/jobs/" + id + "/activity";
    expect((await call(t, "GET", path + "?files=1")).body.files).toEqual([{ ...chosen, path: "one.pdf" }]);
    expect((await prepare(id, { job: prepared(["one"]) })).body.queued).toBe(true);
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const step = { id: "a1", title: "Read pages", phase: "maths", source: { id: "one", name: "one.pdf" },
      status: "running", account: "claude", model: "opus", agent: "claude", createdAt: 1, thinking: "private thoughts", output: "private draft" };
    await call(t, "POST", "/api/bridge/jobs/" + id + "/steps", { claimId, steps: [step] }, { bearer: bridgeA.token });
    await update(bridgeA, id, { claimId, output: "Reading\n(1/1) one.pdf" });
    const report = (await call(t, "GET", path + "?files=1")).body;
    expect(report.files).toEqual([{ ...chosen, path: "one.pdf", week: 3, pages: "2-5" }]);
    expect(report.steps).toMatchObject([{ phase: "Reading maths", source: "one.pdf", model: "opus" }]);
    expect(report.lines).toEqual(["(1/1) one.pdf", "Reading"]);
    expect(JSON.stringify(report)).not.toMatch(/two.pdf|private/);
    expect((await call(t, "GET", path)).body.files).toBeUndefined();
    await update(bridgeA, id, { claimId, status: "done", files: [{ path: "result.json", mime: "application/json",
      text: JSON.stringify({ processed: [{ id: "one", units: 7 }], pages: [{ html: "private page" }] }) }] });
    const done = (await call(t, "GET", path + "?files=1")).body;
    expect(done.files).toMatchObject([{ id: "one", result: "Processed", note: "7 units" }]);
    expect(done.steps).toEqual([]);
    expect(JSON.stringify(done)).not.toContain("private");
  });

  it("honours cancellation during preparation and reports a review gate without queuing", async () => {
    const { id } = (await remote()).body;
    await cancel(id);
    expect((await prepare(id, { error: "late" })).status).toBe(409);
    const next = (await remote(crypto.randomUUID(), "process")).body.id;
    expect((await prepare(next, { error: "Review in Sources first." })).body.queued).toBe(false);
    expect(await overview()).toMatchObject([{ id: next, status: "error", error: "Review in Sources first." }, { id, status: "cancelled" }]);
    expect(await claimAs(bridgeA, ["claude"], ["sources", "pipeline"])).toBeNull();
  });

  it("stops a course helper independently of its model call and tolerates malformed recovery data", async () => {
    const id = await askId({ kind: "pipeline" });
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    const post = (part: string, data: object) => call(t, "POST", "/api/bridge/jobs/" + id + "/" + part, { claimId, ...data }, { bearer: bridgeA.token });
    const step = { id: "a12", agent: "claude", account: "claude", model: "opus", title: "Read", status: "running", createdAt: 1 };
    expect((await post("steps", { steps: [step] })).status).toBe(200);
    await post("subtasks", { subtasks: [{ ...step, id: "a12t1", title: "Check" }] });
    await post("workspace", { key: "recovery", data: '{"failures":[{}]}' });
    expect((await overview())[0].subtasks).toMatchObject([{ id: "a12t1", stopping: false }]);
    await call(t, "POST", "/api/jobs/" + id + "/subtasks/a12t1/cancel");
    expect((await post("subtasks", { subtasks: [] })).body.cancel).toEqual(["a12t1"]);
    expect((await overview())[0]).toMatchObject({ status: "running", subtasks: [{ stopping: true }] });
  });

  it("combines live progress and usage, merging individual week edits without losing other controls", async () => {
    const id = await askId({ kind: "pipeline", options: { pipelineStep: "process" } });
    const path = "/api/jobs/" + id + "/workspace";
    const { claimId } = await claimAs(bridgeA, ["claude"], ["pipeline"]);
    await update(bridgeA, id, { claimId, output: "(2/4) Algebra.pdf" });
    await call(t, "POST", "/api/bridge/jobs/" + id + "/workspace", { claimId, key: "usage", data: '{"calls":5,"maxCalls":10}' }, { bearer: bridgeA.token });
    await call(t, "POST", path, { paused: true, skip: [3], priority: 4, instructions: "Examples", reviews: { one: "hold" } });
    await call(t, "POST", path, { weekChange: { week: 4, skip: true } });
    expect((await overview())[0]).toMatchObject({ id, paused: true, priority: null, skip: [3, 4], calls: 5, maxCalls: 10,
      progress: { status: "Paused", done: 1, total: 4 } });
    await call(t, "POST", path, { weekChange: { week: 3, skip: false }, paused: false });
    expect((await fetchJob(id)).control).toEqual({ instructions: "Examples", paused: false, priority: null, skip: [4], reviews: { one: "hold" } });
    expect((await call(t, "POST", path, { weekChange: { week: -1, skip: true } })).status).toBe(400);
  });
});
