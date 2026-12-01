import { beforeEach, describe, expect, it } from "vitest";
import { workerApi, type WorkerApi } from "./helpers/worker-api";
import { modelChoice, newChatSettings, sameModel } from "@/lib/chat-ui";

describe("default model for new chats", () => {
  const lastUsed = { agent: "codex" as const, options: { model: "gpt-6.2-sol", effort: "medium", account: "codex_work", webSearch: false, allowCode: true } };

  it("takes the model from the synced default and the tools from this device", () => {
    const def = { agent: "claude" as const, options: { model: "claude-opus-5-5", effort: "high" } };
    expect(newChatSettings(lastUsed, def)).toEqual({
      agent: "claude",
      options: { model: "claude-opus-5-5", effort: "high", webSearch: false, allowCode: true },
    });
    expect(newChatSettings(lastUsed, null)).toBe(lastUsed);
  });

  it("compares only the model part", () => {
    expect(modelChoice(lastUsed)).toEqual({ agent: "codex", options: { model: "gpt-6.2-sol", effort: "medium", account: "codex_work" } });
    expect(sameModel({ ...lastUsed, options: { ...lastUsed.options, webSearch: true } }, modelChoice(lastUsed))).toBe(true);
    expect(sameModel(lastUsed, { agent: "codex", options: { model: "gpt-6.2-sol" } })).toBe(false);
    expect(sameModel(lastUsed, null)).toBe(false);
  });
});

describe("synced preferences", () => {
  let api: WorkerApi;
  beforeEach(async () => {
    api = await workerApi();
  });
  const put = (value: unknown) => api.call("PUT", "/api/prefs", { key: "chat.defaultModel", value });
  const read = async () => (await api.call("GET", "/api/prefs")).body.prefs;

  it("stores one default, readable from any device, and clears it", async () => {
    const value = { agent: "claude", options: { model: "claude-sonnet-5-5", effort: "low" } };
    await put(value);
    expect((await read())["chat.defaultModel"]).toEqual(value);
    await put({ agent: "codex", options: {} });
    expect((await read())["chat.defaultModel"]).toEqual({ agent: "codex", options: {} });
    await put(null);
    expect(await read()).toEqual({});
  });

  it("refuses values that are not a model choice", async () => {
    expect((await put({ agent: "gpt", options: {} })).status).toBe(400);
    expect((await put({ agent: "claude", options: { webSearch: true } })).status).toBe(400);
    expect((await put({ agent: "claude", options: { model: "bad id!" } })).status).toBe(400);
  });
});
