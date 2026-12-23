import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeToken, tokenLogin } from "../worker/src/auth";
import { LIVE_PASS_HEADER, createLivePass, livePassDevice, resetPricesForTests } from "../worker/src/api/bridge";
import type { AccountUsage, CatalogAccount } from "../src/lib/chat-types";
import { testRoom, type TestRoom } from "./helpers/room";
import { bridgeToken, call } from "./helpers/room-api";

// The bridge's live ticket and pass, its catalog and the chat's prices in the Worker's API
// (catalog discovery on the Mac: tests/chat-revamp.test.ts).

let t: TestRoom;
beforeEach(() => {
  t = testRoom();
});

describe("bridge live", () => {
  const live = (headers: Record<string, string> = {}, bearer?: string) => call(t, "POST", "/api/bridge/live", undefined, { headers, bearer: bearer ?? "" });

  it("gives a device token a ticket for the room's bridge socket and a live pass", async () => {
    const mac = await bridgeToken(t);
    const { status, body } = await live({}, mac.token);
    expect(status).toBe(200);
    expect(body).toEqual({ enabled: false, room: { url: "wss://p.siew.dev/bridge", ticket: expect.any(String) }, livePass: expect.any(String) });
    // The ticket opens /bridge (worker/src/index.ts) and nothing else.
    expect(await tokenLogin(body.room.ticket, "bridge", t.env.SYNC_SECRET, "pclk")).toBe("pclk");
    expect(await tokenLogin(body.room.ticket, "ticket", t.env.SYNC_SECRET, "pclk")).toBeNull();
    expect(await tokenLogin(body.room.ticket, "session", t.env.SYNC_SECRET, "pclk")).toBeNull();
    expect(await livePassDevice(body.livePass, t.env)).toBe(mac.id);
  });

  it("renews with a live pass instead of the token, even after the token is revoked", async () => {
    const mac = await bridgeToken(t);
    const { livePass } = (await call(t, "POST", "/api/bridge/claim", { agents: ["claude"] }, { bearer: mac.token })).body;
    await call(t, "DELETE", `/api/tokens/${mac.id}`);
    expect((await live({}, mac.token)).status).toBe(401);
    const ok = await live({ [LIVE_PASS_HEADER]: livePass });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ enabled: false, livePass: expect.any(String) });
  });

  it("refuses no credentials, a forged or expired pass, and other tokens passed off as one", async () => {
    expect((await live()).status).toBe(401);
    const pass = await createLivePass("dev_1", t.env);
    const forged = pass.slice(0, -2) + (pass.endsWith("AA") ? "BB" : "AA");
    expect((await live({ [LIVE_PASS_HEADER]: forged })).status).toBe(401);
    expect((await live({ [LIVE_PASS_HEADER]: await makeToken({ live: "dev_1", exp: Date.now() - 1 }, t.env.SYNC_SECRET) })).status).toBe(401);
    expect((await live({ [LIVE_PASS_HEADER]: await makeToken({ live: "dev_1", exp: Date.now() + 60_000 }, "another secret") })).status).toBe(401);
    for (const field of ["ws", "bridge", "login"]) {
      const token = await makeToken({ [field]: "pclk", live: "dev_1", exp: Date.now() + 60_000 }, t.env.SYNC_SECRET);
      expect((await live({ [LIVE_PASS_HEADER]: token })).status, field).toBe(401);
    }
    // And a live pass opens no socket.
    expect(await tokenLogin(pass, "bridge", t.env.SYNC_SECRET, "pclk")).toBeNull();
    expect(await tokenLogin(pass, "ticket", t.env.SYNC_SECRET, "pclk")).toBeNull();
  });
});

describe("catalog", () => {
  const accounts: CatalogAccount[] = [
    { id: "claude", agent: "claude", label: "Claude", models: [{ id: "claude-opus-5-5", label: "Opus 5.5", efforts: ["low", "max"] }] },
    { id: "codex_work", agent: "codex", label: "Codex · Work", detail: "me@x.test · Education", models: [] },
  ];

  it("stores what the bridge sends and serves the newest to signed-in users", async () => {
    expect((await call(t, "GET", "/api/chat/catalog")).body).toEqual({ accounts: null, updatedAt: null });
    const mac = await bridgeToken(t);
    expect((await call(t, "POST", "/api/bridge/catalog", { accounts }, { bearer: mac.token })).body).toEqual({ ok: true });
    const other = await bridgeToken(t, "Old Mac");
    t.setNow(Date.now() - 60_000);
    await call(t, "POST", "/api/bridge/catalog", { accounts: [] }, { bearer: other.token });
    t.setNow(Date.now());
    const res = await call(t, "GET", "/api/chat/catalog");
    expect(res.body).toEqual({ accounts, updatedAt: expect.any(String) });
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await t.fetch("/api/chat/catalog")).status).toBe(401);
    // A revoked bridge's catalog is no longer served.
    await call(t, "DELETE", `/api/tokens/${mac.id}`);
    expect((await call(t, "GET", "/api/chat/catalog")).body.accounts).toEqual([]);
  });

  it("fills absent effort metadata by provider and respects narrower or disabled model choices", async () => {
    const mac = await bridgeToken(t);
    const publish = (models: object[]) => call(t, "POST", "/api/bridge/catalog", { accounts: [
      { ...accounts[0], models },
      { ...accounts[1], models: [{ id: "gpt-next", label: "Next" }] },
      { id: "antigravity", agent: "antigravity", label: "Antigravity", models: [{ id: "claude-opus-5-5", label: "Opus" }] },
    ] }, { bearer: mac.token });
    const opus = { id: "claude-opus-5-5", label: "Opus" };
    expect((await publish([opus, { id: "fixed", label: "Fixed", efforts: [] }])).status).toBe(200);
    const read = async () => (await call(t, "GET", "/api/chat/catalog")).body.accounts as CatalogAccount[];
    const [claude, codex, agy] = await read();
    expect(claude.models.map(m => m.efforts)).toEqual([["low", "medium", "high", "xhigh", "max"], []]);
    expect(codex.models[0].efforts).toContain("ultra");
    expect(agy.models[0].efforts).toEqual(["low", "medium", "high"]);
    expect((await publish([{ ...opus, efforts: ["medium", "high"], defaultEffort: "medium" }])).status).toBe(200);
    expect((await read())[0].models).toEqual([{ ...opus, efforts: ["medium", "high"], defaultEffort: "medium" }]);
    expect((await publish([{ ...opus, efforts: ["bad"] }])).status).toBe(400);
  });

  it("rejects bad catalogs and unauthenticated bridges", async () => {
    const mac = await bridgeToken(t);
    expect((await call(t, "POST", "/api/bridge/catalog", { accounts: [{ ...accounts[0], id: "../x" }] }, { bearer: mac.token })).status).toBe(400);
    expect((await t.fetch("/api/bridge/catalog", { method: "POST", body: JSON.stringify({ accounts }) })).status).toBe(401);
  });
});

describe("usage", () => {
  const reading = (account: string, at: number, used: number): AccountUsage => ({
    account, agent: account.startsWith("codex") ? "codex" : "claude", at,
    windows: [{ id: "five_hour", label: "5 hours", usedPercent: used, windowMins: 300, resetsAt: at + 3_600_000 }],
  });

  it("keeps the newest reading of each login and serves them to signed-in users", async () => {
    expect((await call(t, "GET", "/api/chat/usage")).body).toEqual({ accounts: [] });
    const mac = await bridgeToken(t);
    const now = Date.now();
    await call(t, "POST", "/api/bridge/usage", { accounts: [reading("claude", now, 40), reading("codex_work", now, 10)] }, { bearer: mac.token });
    // An older reading of the same login (another Mac, or one sent late) doesn't replace it.
    await call(t, "POST", "/api/bridge/usage", { accounts: [reading("claude", now - 60_000, 90)] }, { bearer: mac.token });
    const res = await call(t, "GET", "/api/chat/usage");
    expect(res.body.accounts.map((u: AccountUsage) => [u.account, u.windows[0].usedPercent])).toEqual([["claude", 40], ["codex_work", 10]]);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await t.fetch("/api/chat/usage")).status).toBe(401);
    await call(t, "DELETE", `/api/tokens/${mac.id}`);
    expect((await call(t, "GET", "/api/chat/usage")).body.accounts).toEqual([]);
  });

  it("rejects bad readings and unauthenticated bridges", async () => {
    const mac = await bridgeToken(t);
    expect((await call(t, "POST", "/api/bridge/usage", { accounts: [{ ...reading("claude", Date.now(), 10), agent: "antigravity" }] }, { bearer: mac.token })).status).toBe(400);
    expect((await call(t, "POST", "/api/bridge/usage", { accounts: [{ ...reading("claude", Date.now(), 10), windows: [{ id: "x", label: "x", usedPercent: 140 }] }] }, { bearer: mac.token })).status).toBe(400);
    expect((await t.fetch("/api/bridge/usage", { method: "POST", body: JSON.stringify({ accounts: [] }) })).status).toBe(401);
  });
});

describe("pricing", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetPricesForTests();
  });

  it("pulls the price list once, caches it privately for an hour, and falls back to built-in prices", async () => {
    resetPricesForTests();
    vi.stubGlobal("fetch", vi.fn(async () => new Response("nope", { status: 500 })));
    const fallback = await call(t, "GET", "/api/chat/pricing");
    expect(fallback.body.source).toBe("builtin");
    expect(fallback.headers.get("cache-control")).toBe("private, max-age=3600");
    const list = { "gpt-9": { litellm_provider: "openai", mode: "chat", input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 } };
    const fetch = vi.fn(async () => Response.json(list));
    vi.stubGlobal("fetch", fetch);
    const pulled = await call(t, "GET", "/api/chat/pricing");
    expect(pulled.body.source).toBe("pulled");
    await call(t, "GET", "/api/chat/pricing");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((await t.fetch("/api/chat/pricing")).status).toBe(401);
  });
});

it("claims only the named notebook's job when the claim is scoped, leaving older jobs queued", async () => {
  const { token, id: deviceId } = await bridgeToken(t, "Mac");
  const thread = async (notebookId: string) => (await call(t, "POST", "/api/chat/threads", { notebookId, agent: "antigravity", title: notebookId })).body.thread.id as string;
  const send = async (threadId: string) => (await call(t, "POST", `/api/chat/threads/${threadId}/turns`, { question: "Propose cards", files: [], uploads: [] })).body.turn;
  const older = await send(await thread("cards:earlier-run"));
  const mine = await send(await thread("cards:this-run"));
  const claim = (body: Record<string, unknown>) => call(t, "POST", "/api/bridge/claim", { agents: ["antigravity"], features: ["chat"], ...body }, { bearer: token });
  const jobRow = (id: string) => t.room.sql.exec<{ status: string; claimed_by: string | null }>("select status, claimed_by from jobs where id = ?", id).toArray()[0];

  // A notebook with nothing runnable yields nothing, and touches nothing.
  expect((await claim({ notebookId: "cards:nobody" })).body.job).toBeNull();
  expect((await claim({ notebookId: "cards:this-run" })).body.job.id).toBe(mine.jobId);
  expect(jobRow(mine.jobId)).toEqual({ status: "running", claimed_by: deviceId });
  expect(jobRow(older.jobId)).toEqual({ status: "queued", claimed_by: null });
  // Real bridges send no notebook and still get the oldest job first.
  expect((await claim({})).body.job.id).toBe(older.jobId);
  // A malformed scope is refused rather than widened to the whole room.
  for (const notebookId of ["", 5, "x".repeat(201)]) expect((await claim({ notebookId })).status).toBe(400);
});

it("tells the bridge how often to send reply text, from the performance preset", async () => {
  const { token } = await bridgeToken(t, "Mac");
  const claim = async () => (await call(t, "POST", "/api/bridge/claim", { agents: ["claude"] }, { bearer: token })).body.flushMs;
  expect(await claim()).toBe(250);
  await call(t, "PUT", "/api/sync-config", { bridgeFlushMs: 100 });
  expect(await claim()).toBe(100);
});
