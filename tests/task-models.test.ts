import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { workerApi } from "./helpers/worker-api";

const store = new Map<string, string>();
beforeEach(() => {
  store.clear();
  vi.stubGlobal("localStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v), removeItem: (k: string) => store.delete(k) });
});
afterEach(() => vi.unstubAllGlobals());

describe("a job's model", () => {
  it("defaults course jobs to the orchestrator and study records to chat", async () => {
    const { taskModel } = await import("@/lib/task-models");
    const planner = { agent: "codex", options: { model: "gpt-6.3-astra", effort: "high" } };
    const chat = { agent: "claude", options: { model: "claude-opus-5-5", effort: "medium" } };
    expect(taskModel("pipeline")).toEqual(planner);
    expect(taskModel("studyRecord")).toEqual({ agent: "claude", options: {} });
    store.set("padsync.chat.defaultModel", JSON.stringify(chat));
    expect(taskModel("pipeline")).toEqual(planner);
    expect(taskModel("studyRecord")).toEqual(chat);
    const own = { agent: "antigravity", options: { model: "gemini-4-neon", effort: "high", account: "antigravity_work" } };
    store.set("padsync.ai.pipeline", JSON.stringify(own));
    expect(taskModel("pipeline")).toEqual(own);
    expect(taskModel("studyRecord")).toEqual(chat);
  });

  it("resolves automatic and explicit orchestrator exceptions even with a different pipeline base", async () => {
    const { taskModel } = await import("@/lib/task-models");
    const base = { agent: "claude", options: { model: "claude-opus-5-5" } };
    const save = (roles: unknown, choice: { agent: string; options: { model?: string } } = base) => store.set("padsync.ai.pipeline",
      JSON.stringify({ ...choice, tasks: { roles, fallbacks: [], escalate: true } }));
    save({ planner: {} });
    expect(taskModel("pipeline")).toEqual({ agent: "codex", options: { model: "gpt-6.3-astra", effort: "high" } });
    save({ planner: { model: "codex:codex_work:custom", effort: "medium" } });
    expect(taskModel("pipeline")).toEqual({ agent: "codex", options: { account: "codex_work", model: "custom", effort: "medium" } });
    save({ writer: {} }, { agent: "claude", options: {} });
    expect(taskModel("pipeline")).toEqual({ agent: "codex", options: { model: "gpt-6.3-astra", effort: "high" } });
  });

  it("refreshes the synced model before a standalone draft when Sources hasn't opened", async () => {
    const { askForJson } = await import("@/lib/ask-job");
    store.set("padsync.ai.pipeline", JSON.stringify({ agent: "claude", options: { model: "claude-opus-5-5" } }));
    const options = { model: "gpt-6.3-astra", effort: "high", account: "codex_personal" };
    vi.stubGlobal("fetch", async () => Response.json({ prefs: { "ai.pipeline": { agent: "codex", options } } }));
    const submit = vi.fn(async () => ({ id: "draft" }));
    await askForJson("course", "Draft practice", [], submit);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ agent: "codex", options: { ...options, allowEdits: true } }));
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
