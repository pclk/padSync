import { afterEach, expect, it, vi } from "vitest";
import { normalizeSyncConfig, presetOf, SYNC_PRESETS } from "../src/lib/sync-policy";
import { testRoom } from "./helpers/room";
import { tokenLogin } from "../worker/src/auth";

// Sign-in, status, prefs, sync timing and the sync routes in the Worker's API, against the
// contracts of the Next routes they replace.
afterEach(() => vi.unstubAllGlobals());

it("reports status signed out and signed in", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  expect(await (await t.fetch("/api/status")).json()).toMatchObject({ auth: true, authed: false, login: null, admin: false, allowed: "pclk", bridgeSeenAt: null });
  expect(await (await t.fetch("/api/status", { as: "session" })).json()).toMatchObject({ authed: true, login: "pclk", admin: true });
});

it("signs in through GitHub only the allowed login, with state bound to the browser", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const start = await t.fetch("/api/auth/github?next=/notebook?id=1");
  expect(start.status).toBe(302);
  const gh = new URL(start.headers.get("location")!);
  expect(gh.origin + gh.pathname).toBe("https://github.com/login/oauth/authorize");
  expect(gh.searchParams.get("redirect_uri")).toBe("https://p.siew.dev/api/auth/github/callback");
  const state = gh.searchParams.get("state")!;
  const stateCookie = start.headers.get("set-cookie")!.split(";")[0];
  expect(start.headers.get("set-cookie")).toContain("HttpOnly");

  const users = ["pclk", "someone"];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.includes("access_token") ? Response.json({ access_token: "gho" }) : Response.json({ login: users[0] })));
  const ok = await t.fetch(`/api/auth/github/callback?code=c&state=${state}`, { headers: { cookie: stateCookie } });
  expect(ok.status).toBe(302);
  expect(ok.headers.get("location")).toBe("https://p.siew.dev/notebook?id=1");
  const session = ok.headers.getSetCookie().find(c => c.startsWith("padsync_session="))!.split(";")[0];
  expect((await (await t.fetch("/api/status", { headers: { cookie: session } })).json()).login).toBe("pclk");

  expect((await t.fetch(`/api/auth/github/callback?code=c&state=wrong`, { headers: { cookie: stateCookie } })).headers.get("location")).toContain("auth_error=");
  users.shift();
  const refused = await t.fetch(`/api/auth/github/callback?code=c&state=${state}`, { headers: { cookie: stateCookie } });
  expect(decodeURIComponent(refused.headers.get("location")!)).toContain("@someone is not allowed");
  expect(refused.headers.getSetCookie().some(c => c.startsWith("padsync_session=") && !c.startsWith("padsync_session=;"))).toBe(false);
});

it("signs out by clearing the cookie", async () => {
  const t = testRoom();
  const res = await t.fetch("/api/auth/logout", { method: "POST" });
  expect(res.status).toBe(204);
  expect(res.headers.get("set-cookie")).toMatch(/^padsync_session=; .*Max-Age=0/);
});

it("stores, validates and clears preferences", async () => {
  const t = testRoom();
  expect((await t.fetch("/api/prefs")).status).toBe(401);
  const set = await t.fetch("/api/prefs", { method: "PUT", as: "session", body: JSON.stringify({ key: "chat.defaultModel", value: { agent: "claude", options: { model: "opus" } } }) });
  expect((await set.json()).prefs["chat.defaultModel"]).toEqual({ agent: "claude", options: { model: "opus" } });
  expect((await t.fetch("/api/prefs", { method: "PUT", as: "session", body: JSON.stringify({ key: "nope", value: 1 }) })).status).toBe(400);
  expect((await t.fetch("/api/prefs", { method: "PUT", as: "session", body: JSON.stringify({ key: "chat.defaultModel", value: { agent: "gpt" } }) })).status).toBe(400);
  await t.fetch("/api/prefs", { method: "PUT", as: "session", body: JSON.stringify({ key: "chat.defaultModel", value: null }) });
  expect((await (await t.fetch("/api/prefs", { as: "session" })).json()).prefs).toEqual({});
});

it("reads defaults, and only the admin changes sync timing, field by field", async () => {
  const t = testRoom();
  const first = await (await t.fetch("/api/sync-config", { as: "session" })).json();
  expect(first).toMatchObject({ debounceMs: 2000, visiblePollMs: 5000, admin: true });
  const next = await (await t.fetch("/api/sync-config", { method: "PUT", as: "session", body: JSON.stringify({ debounceMs: 500 }) })).json();
  expect(next).toMatchObject({ debounceMs: 500, visiblePollMs: 5000 });
  expect((await t.fetch("/api/sync-config", { method: "PUT", as: "session", body: JSON.stringify({ debounceMs: -1 }) })).status).toBe(400);
});

it("stores a performance preset as one row, keeps older rooms' timing, and tells open devices", async () => {
  const t = testRoom();
  // A room from before sync_settings: its four fields still count.
  t.room.sql.exec("insert into sync_config (id, debounce_ms, visible_poll_ms, hidden_poll_ms, retry_base_ms) values (1, 100, 2000, 60000, 2000)");
  const old = await (await t.fetch("/api/sync-config", { as: "session" })).json();
  expect(old).toMatchObject({ debounceMs: 100, visiblePollMs: 2000, liveInkMs: 0, bridgeFlushMs: 250 });
  expect(presetOf(normalizeSyncConfig(old))).toBeNull();
  t.sent.devices.length = 0;
  const fast = await (await t.fetch("/api/sync-config", { method: "PUT", as: "session", body: JSON.stringify(SYNC_PRESETS.fast.config) })).json();
  expect(fast).toMatchObject({ debounceMs: 50, liveInkMs: 33, bridgeFlushMs: 100, visiblePollMs: 2000 });
  expect(presetOf(normalizeSyncConfig(fast))).toBe("fast");
  expect(t.sent.devices).toEqual([{ t: "config", config: normalizeSyncConfig(fast) }]);
  expect(await (await t.fetch("/api/sync-config", { as: "session" })).json()).toMatchObject({ liveInkMs: 33 });
  expect((await t.fetch("/api/sync-config", { method: "PUT", as: "session", body: JSON.stringify({ bridgeFlushMs: 10 }) })).status).toBe(400);
});

it("issues a same-host socket ticket and syncs over HTTP in the same room", async () => {
  const t = testRoom();
  const { url, ticket } = await (await t.fetch("/api/sync/ticket", { method: "POST", as: "session" })).json();
  expect(url).toBe("wss://p.siew.dev/ws");
  expect(await tokenLogin(ticket, "ticket", t.env.SYNC_SECRET, "pclk")).toBe("pclk");
  const row = { id: "a", kind: "stroke", notebookId: "nb", parentId: "s", data: {}, hlc: "1700000000000-0001-dev", deleted: 0 };
  const res = await (await t.fetch("/api/sync", { method: "POST", as: "session", body: JSON.stringify({ since: 0, changes: [row], events: [] }) })).json();
  expect(res).toEqual({ changes: [], cursor: 1, more: false, head: 1, generation: expect.any(String), mark: expect.objectContaining({ hlc: expect.any(String) }) });
  expect(t.sent.devices).toEqual([{ t: "rows", from: 0, to: 1, generation: res.generation, changes: [row], mark: { id: "a", hlc: row.hlc } }]);
  expect(await (await t.fetch("/api/sync/live", { method: "POST", as: "session" })).json()).toEqual({ enabled: false });
});

it("serves a gzipped snapshot of the room to a signed-in device", async () => {
  const t = testRoom();
  const rows = [
    { id: "a", kind: "stroke", notebookId: "nb", parentId: "s", data: { pts: [1] }, hlc: "1700000000000-0001-dev", deleted: 0 },
    { id: "b", kind: "stroke", notebookId: "nb", parentId: "s", data: {}, hlc: "1700000000000-0002-dev", deleted: 1 },
  ];
  await t.fetch("/api/sync", { method: "POST", as: "session", body: JSON.stringify({ since: 0, changes: rows, events: [] }) });
  const res = await t.fetch("/api/sync/snapshot?after=0&fresh=1", { as: "session" });
  expect(res.headers.get("content-encoding")).toBe("gzip");
  expect(await res.json()).toEqual({ upto: 2, after: 2, done: true, generation: expect.any(String), mark: expect.objectContaining({ hlc: expect.any(String) }), changes: [rows[0]] });
  expect((await t.fetch("/api/sync/snapshot?after=-1", { as: "session" })).status).toBe(400);
  expect((await t.fetch("/api/sync/snapshot")).status).toBe(401);
});
