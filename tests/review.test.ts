import { beforeEach, expect, it } from "vitest";
import { BridgeApi, agentEnv } from "../bridge/lib";
import { workerApi, type WorkerApi } from "./helpers/worker-api";

let api: WorkerApi;
beforeEach(async () => { api = await workerApi(); });

it.each(["Bearer", "bearer x y", "BEARER x, Bearer y"])("rejects malformed bearer alongside session: %s", async (authorization) => {
  expect((await api.call("GET", "/api/tokens", undefined, { headers: { authorization } })).status).toBe(403);
});
it("lists only a four-character token hint", async () => {
  const { token } = await api.token("test");
  const { body } = await api.call("GET", "/api/tokens");
  expect(body.tokens[0].hint).toBe(token.slice(4, 8));
  expect(body.tokens[0].hint).toHaveLength(4);
  expect(JSON.stringify(body)).not.toContain(token);
});
it("caps bridge answers before sending to the validating API", async () => {
  let body = "";
  const bridge = new BridgeApi({ server: "https://example.test", token: "secret" }, async (_url, init) => {
    body = String(init?.body);
    return Response.json({ status: "done", cancelled: false });
  });
  await bridge.update("job", { status: "done", output: "x".repeat(200001) });
  expect(JSON.parse(body).output).toHaveLength(200000);
});
for (const state of ["queued", "running", "done", "error", "cancelled"] as const) {
  for (const action of ["claim", "update", "heartbeat", "done", "error", "cancel"] as const) {
    it(`${state} × ${action}`, async () => {
      const [a, b] = [(await api.token("a")).token, (await api.token("b")).token];
      const job = (await api.call("POST", "/api/jobs", { notebookId: "n", agent: "claude", question: "q" })).body.job;
      const claim = (bearer: string) => api.call("POST", "/api/bridge/claim", { agents: ["claude"] }, { bearer });
      const update = (u: unknown) => api.call("POST", `/api/bridge/jobs/${job.id}`, u, { bearer: a });
      const cancel = () => api.call("POST", `/api/jobs/${job.id}/cancel`);
      if (state !== "queued") await claim(a);
      if (state === "done" || state === "error") await update({ status: state });
      if (state === "cancelled") await cancel();
      if (action === "claim") expect(!!(await claim(b)).body.job).toBe(state === "queued");
      else if (action === "cancel") expect((await cancel()).status === 200).toBe(state === "queued" || state === "running");
      else {
        const u = action === "update" ? { output: "answer" } : action === "heartbeat" ? {} : { status: action };
        // A cancelled job answers 200 with cancelled: true, which is how the bridge learns of it.
        const res = await update(u);
        expect(res.status === 200 && !res.body.cancelled).toBe(state === "running");
        if (state !== "running") expect((await api.call("GET", `/api/jobs/${job.id}`)).body.job.status).toBe(state);
      }
    });
  }
}

it("canvas status rejects bearer even alongside a session", async () => {
  expect((await api.call("POST", "/api/canvas/status", undefined, { headers: { authorization: "Bearer x" } })).status).toBe(403);
});

it("refuses cross-origin state changes on session endpoints, allows same-origin and reads", async () => {
  const post = (origin?: string) => api.call("POST", "/api/tokens", { name: "x" }, { headers: origin ? { origin } : {} });
  expect((await post("https://evil.test")).status).toBe(403);
  expect((await post("https://p.siew.dev")).status).toBe(201);
  expect((await post()).status).toBe(201); // same-origin fetches may omit Origin
  expect((await api.call("GET", "/api/tokens", undefined, { headers: { origin: "https://evil.test" } })).status).toBe(200);
});

it("agents never inherit padSync credentials", () => {
  const env = agentEnv({ PATH: "/bin", HOME: "/h", PADSYNC_TOKEN: "psd_secret", PADSYNC_SERVER: "https://x", PADSYNC_BRIDGE_CONFIG: "/c" });
  expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
});
