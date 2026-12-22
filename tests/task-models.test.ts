import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerApi } from "./helpers/worker-api";

// The exact model each AI job outside the chat runs on (src/lib/task-models.ts): its own pick,
// else the chat's default, else Claude's; synced as a pref; sent with the pipeline's jobs.

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
});
afterEach(() => vi.unstubAllGlobals());

describe("a job's model", () => {
  it("is its own pick, else the chat's default, else Claude's default", async () => {
    const { taskModel } = await import("@/lib/task-models");
    expect(taskModel("pipeline")).toEqual({ agent: "claude", options: {} });
    store.set("padsync.chat.defaultModel", JSON.stringify({ agent: "codex", options: { model: "gpt-6.2-sol" } }));
    expect(taskModel("pipeline")).toEqual({ agent: "codex", options: { model: "gpt-6.2-sol" } });
    const own = { agent: "antigravity", options: { model: "gemini-4-neon", effort: "high", account: "antigravity_work" } };
    store.set("padsync.ai.pipeline", JSON.stringify(own));
    expect(taskModel("pipeline")).toEqual(own);
    expect(taskModel("studyRecord")).toEqual({ agent: "codex", options: { model: "gpt-6.2-sol" } });
  });

  it("goes out with the pipeline's job", async () => {
    vi.resetModules();
    vi.doMock("@/lib/sources", () => ({ courseSources: async () => [], courseNotebooks: async () => [] }));
    store.set("padsync.ai.pipeline", JSON.stringify({ agent: "codex", options: { model: "gpt-6.2-sol", effort: "xhigh", account: "codex_work" } }));
    const sent: { agent: string; options: Record<string, unknown> }[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ job: { id: "j1" } }), { status: 200 });
    });
    const { requestPipeline } = await import("@/lib/pipeline");
    await requestPipeline({ id: "c1", data: { name: "MA1521", course: { code: "MA1521" } } } as never, "concepts");
    expect(sent[0].agent).toBe("codex");
    expect(sent[0].options).toEqual({ pipelineStep: "concepts", model: "gpt-6.2-sol", effort: "xhigh", account: "codex_work" });
    vi.doUnmock("@/lib/sources");
  });
});

describe("synced job models", () => {
  it("stores a model per job and refuses anything else", async () => {
    vi.unstubAllGlobals();
    const api = await workerApi();
    const value = { agent: "claude", options: { model: "claude-opus-5-5", effort: "max", account: "claude_work" } };
    expect((await api.call("PUT", "/api/prefs", { key: "ai.pipeline", value })).status).toBe(200);
    expect((await api.call("PUT", "/api/prefs", { key: "ai.studyRecord", value: null })).status).toBe(200);
    expect((await api.call("GET", "/api/prefs")).body.prefs["ai.pipeline"]).toEqual(value);
    const tasks = { roles: { writer: { model: "codex:work:sol", effort: "high" } }, escalate: true,
      fallbacks: [{ model: "claude:claude:opus" }] };
    const save = (value: unknown) => api.call("PUT", "/api/prefs", { key: "ai.pipeline", value });
    expect((await save({ ...value, tasks })).status).toBe(200);
    expect((await save({ ...value, tasks: { ...tasks, roles: { other: {} } } })).status).toBe(400);
    expect((await save({ ...value, tasks: { ...tasks, roles: { reader: { model: "bad" } } } })).status).toBe(400);
    expect((await api.call("GET", "/api/prefs")).body.prefs["ai.pipeline"]).toEqual({ ...value, tasks });
    expect((await api.call("PUT", "/api/prefs", { key: "ai.pipeline", value: { agent: "gpt", options: {} } })).status).toBe(400);
  });
});
