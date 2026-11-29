import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { antigravityHomes, discoverCatalog, parseAgyModels } from "../bridge/catalog.ts";
import { agentCommand, cleanOptions, parseAntigravityLine, parseSessionId, resumeCommand } from "../bridge/lib.ts";
import {
  describeModel,
  filterEnabledAccounts,
  isModelDisabled,
  setAccountModelsEnabled,
  toggleModelDisabled,
} from "@/lib/chat-ui";
import type { CatalogAccount, DisabledModels } from "@/lib/chat-types";
import { PUT as prefsPut, GET as prefsGet } from "@/app/api/prefs/route";
import { readPrefs, writePref } from "@/server/prefs";
import type { Sql } from "@/server/db";
import { configureAuthEnv, freshDb, req, sessionCookie } from "./helpers/env";

describe("antigravity bridge support", () => {
  let home: string;
  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ag-catalog-"));
  });
  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  it("discovers both Antigravity Personal and Work accounts and maps ~/.gemini_* homes", async () => {
    await mkdir(join(home, ".gemini_personal"));
    await mkdir(join(home, ".gemini_work"));
    await mkdir(join(home, ".gemini_work_backup"));
    const homes = await antigravityHomes(home, { antigravity_custom: "/opt/ag", "../bad": "/etc" });
    expect(homes).toEqual({
      antigravity_personal: join(home, ".gemini_personal"),
      antigravity_work: join(home, ".gemini_work"),
      antigravity_custom: "/opt/ag",
    });

    const cat = await discoverCatalog({ home, agents: ["antigravity"], antigravityBin: "/nonexistent/agy" });
    expect(cat.accounts.map((a) => [a.id, a.agent, a.label])).toEqual([
      ["antigravity_personal", "antigravity", "Antigravity · Personal"],
      ["antigravity_work", "antigravity", "Antigravity · Work"],
    ]);
    expect(cat.accounts[0].models.map((m) => m.id)).toContain("gemini-4-neon");
    expect(cat.accounts[1].models.map((m) => m.id)).toContain("gemini-4-carbon");
  });

  it("parses agy models output and builds agy CLI commands", () => {
    const parsed = parseAgyModels(
      "\r⠋ Fetching available models...\rgemini-4-neon-high   Gemini 4 Neon (High)\ngemini-4-neon-low    Gemini 4 Neon (Low)\ngemini-pro-orchestrator-neon   Orchestrator (Neon)\n",
    );
    expect(parsed.map((m) => [m.id, m.label, m.efforts])).toEqual([
      ["gemini-4-neon", "Gemini 4 Neon", ["low", "high"]],
      ["gemini-pro-orchestrator-neon", "Orchestrator (Neon)", []],
    ]);

    const cmd = agentCommand("antigravity", { antigravityBin: "/usr/local/bin/agy" }, false, {
      model: "gemini-4-neon",
      effort: "ultra",
      allowEdits: false,
      account: "antigravity_personal",
    });
    expect(cmd.bin).toBe("/usr/local/bin/agy");
    expect(cmd.promptFlag).toBe("--print");
    expect(cmd.args).not.toContain("-p");
    expect(cmd.args).toContain("--model");
    expect(cmd.args).toContain("gemini-4-neon");
    expect(cmd.args).toContain("--effort");
    expect(cmd.args).toContain("max");
    expect(cmd.args).toContain("--sandbox");
    expect(cleanOptions("antigravity", { account: "antigravity_work" }).account).toBe("antigravity_work");

    const resumed = resumeCommand(cmd, "antigravity", "conv-123");
    expect(resumed.args.slice(-2)).toEqual(["--conversation", "conv-123"]);
  });

  it("parses Antigravity stream-json lines and conversation_id", () => {
    expect(parseSessionId(JSON.stringify({ event: "init", conversation_id: "c_1" }))).toBe("c_1");
    expect(parseSessionId(JSON.stringify({ event: "result", result: { conversation_id: "c_2", status: "SUCCESS" } }))).toBe("c_2");
    expect(parseAntigravityLine(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", text_delta: "Hi" } }))).toEqual({ delta: "Hi" });
    expect(parseAntigravityLine(JSON.stringify({ event: "step_update", step_update: { step_type: "tool_use" } }))).toEqual({ tool: true });
    expect(parseAntigravityLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "Done" } }))).toEqual({ final: "Done", complete: true });
    expect(parseAntigravityLine(JSON.stringify({ event: "result", result: { status: "ERROR", error: "Auth required" } }))).toEqual({ error: "Auth required" });
  });
});

describe("per-provider model enable/disable helpers", () => {
  const accounts: CatalogAccount[] = [
    {
      id: "claude",
      agent: "claude",
      label: "Claude · Personal",
      models: [
        { id: "opus", label: "Opus", efforts: ["high"] },
        { id: "haiku", label: "Haiku", efforts: ["low"] },
      ],
    },
    {
      id: "antigravity_personal",
      agent: "antigravity",
      label: "Antigravity · Personal",
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", efforts: ["high"] }],
    },
  ];

  it("toggles individual models and entire accounts cleanly", () => {
    let disabled: DisabledModels = {};
    expect(isModelDisabled(disabled, "claude", "haiku")).toBe(false);

    disabled = toggleModelDisabled(disabled, "claude", "haiku", false);
    expect(isModelDisabled(disabled, "claude", "haiku")).toBe(true);
    expect(filterEnabledAccounts(accounts, disabled)[0].models.map((m) => m.id)).toEqual(["opus"]);

    disabled = setAccountModelsEnabled(disabled, accounts[1], false);
    expect(filterEnabledAccounts(accounts, disabled).map((a) => a.id)).toEqual(["claude"]);

    disabled = setAccountModelsEnabled(disabled, accounts[1], true);
    expect(disabled.antigravity_personal).toBeUndefined();
    expect(filterEnabledAccounts(accounts, disabled).map((a) => a.id)).toEqual(["claude", "antigravity_personal"]);

    disabled = toggleModelDisabled(disabled, "claude", "haiku", true);
    expect(disabled).toEqual({});
  });

  it("still describes Antigravity models cleanly", () => {
    expect(describeModel(accounts, { agent: "antigravity", options: { account: "antigravity_personal", model: "gemini-4-neon" } }).label).toBe("Gemini 4 Neon");
    expect(describeModel([], { agent: "antigravity", options: {} }).label).toBe("Antigravity");
  });
});

describe("chat.disabledModels synced preference", () => {
  let sql: Sql;
  beforeEach(async () => {
    configureAuthEnv();
    ({ sql } = await freshDb());
  });

  it("stores, reads, and clears disabled models via user_prefs and /api/prefs", async () => {
    const value: DisabledModels = { claude: ["haiku"], antigravity_work: ["gemini-4-argon"] };
    await writePref(sql, "pclk", "chat.disabledModels", value);
    expect((await readPrefs(sql, "pclk")).prefs["chat.disabledModels"]).toEqual(value);

    const put = await prefsPut(req("/api/prefs", { session: sessionCookie(), body: { key: "chat.disabledModels", value: { codex_work: ["gpt-a"] } } }));
    expect(put.status).toBe(200);
    const get = await prefsGet(req("/api/prefs", { session: sessionCookie() }));
    expect(((await get.json()) as { prefs: Record<string, unknown> }).prefs["chat.disabledModels"]).toEqual({ codex_work: ["gpt-a"] });

    const clear = await prefsPut(req("/api/prefs", { session: sessionCookie(), body: { key: "chat.disabledModels", value: null } }));
    expect(clear.status).toBe(200);
    expect(((await clear.json()) as { prefs: Record<string, unknown> }).prefs["chat.disabledModels"]).toBeUndefined();
  });

  it("rejects invalid account or model ids", async () => {
    const bad = await prefsPut(req("/api/prefs", { session: sessionCookie(), body: { key: "chat.disabledModels", value: { "../bad": ["ok"] } } }));
    expect(bad.status).toBe(400);
  });
});
