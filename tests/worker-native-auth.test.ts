import { afterEach, expect, it, vi } from "vitest";
import { ticketSession } from "../worker/src/auth";
import { sha256 } from "../worker/src/api/native-auth";
import { sessionTag } from "../worker/src/room";
import { testRoom, type TestRoom } from "./helpers/room";

// The native app's sign-in (worker/src/api/native-auth.ts, docs/native-app-plan.md §7.13): PKCE
// through the usual GitHub callback, a one-time code, and revocable native sessions.
afterEach(() => vi.unstubAllGlobals());

const VERIFIER = "v".repeat(20) + "-verifier-for-the-native-app-test._~0123";
const STATE = "app-state-0123456789abcdef";

function github(login = "pclk") {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (url.includes("access_token") ? Response.json({ access_token: "gho" }) : Response.json({ login }))));
}

/** Steps 1 and 2: start, then GitHub's callback; returns the app callback URL and the cookie. */
async function signInThroughGitHub(t: TestRoom, opts: { login?: string; verifier?: string } = {}) {
  const challenge = await sha256(opts.verifier ?? VERIFIER);
  const start = await t.fetch(`/api/auth/native/start?code_challenge=${challenge}&code_challenge_method=S256&state=${STATE}&redirect_uri=${encodeURIComponent("padsync://auth")}`);
  expect(start.status).toBe(302);
  const gh = new URL(start.headers.get("location")!);
  expect(gh.searchParams.get("redirect_uri")).toBe("https://p.siew.dev/api/auth/github/callback");
  const oauthState = gh.searchParams.get("state")!;
  expect(oauthState.startsWith("native.")).toBe(true);
  const txn = start.headers.get("set-cookie")!.split(";")[0];
  expect(start.headers.get("set-cookie")).toMatch(/HttpOnly.*SameSite=Lax/);
  github(opts.login);
  const back = await t.fetch(`/api/auth/github/callback?code=gh-code&state=${oauthState}`, { headers: { cookie: txn } });
  return { back, txn, oauthState, location: new URL(back.headers.get("location") ?? "padsync://none") };
}

async function exchange(t: TestRoom, code: string, verifier = VERIFIER) {
  return t.fetch("/api/auth/native/exchange", { method: "POST", body: JSON.stringify({ code, verifier, redirect_uri: "padsync://auth", label: "iPad Pro" }) });
}

async function signedIn(t: TestRoom) {
  const { location } = await signInThroughGitHub(t);
  return (await exchange(t, location.searchParams.get("code")!)).json<{ token: string; sessionId: string; login: string; expiresAt: string }>();
}

it("signs the app in with PKCE: a one-time code, then a session token", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const { back, location } = await signInThroughGitHub(t);
  expect(back.status).toBe(302);
  expect(location.protocol + "//" + location.host).toBe("padsync://auth");
  expect(location.searchParams.get("state")).toBe(STATE);
  expect(location.searchParams.has("gh-code")).toBe(false);
  expect(back.headers.get("cache-control")).toBe("no-store");
  const code = location.searchParams.get("code")!;
  const res = await exchange(t, code);
  expect(res.status).toBe(200);
  const s = await res.json();
  expect(s).toMatchObject({ tokenType: "Session-Token", login: "pclk" });
  expect(s.token).toMatch(/^pss_/);
  expect(Date.parse(s.expiresAt) - Date.now()).toBeGreaterThan(29 * 86_400_000);
  // Only a hash is stored.
  expect(JSON.stringify(t.room.sql.exec("select * from native_session").toArray())).not.toContain(s.token);

  const status = await t.fetch("/api/status", { headers: { authorization: `Session-Token ${s.token}` } });
  expect(await status.json()).toMatchObject({ authed: true, login: "pclk" });
  expect((await t.fetch("/api/prefs", { headers: { authorization: `Session-Token ${s.token}` } })).status).toBe(200);
});

it("refuses a replayed code, a wrong verifier, a wrong callback and an expired code", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const first = (await signInThroughGitHub(t)).location.searchParams.get("code")!;
  expect((await exchange(t, first, "w".repeat(50))).status).toBe(400);
  // A failed attempt uses the code up: an intercepted code can't be tried until it works.
  expect((await exchange(t, first)).status).toBe(400);

  const second = (await signInThroughGitHub(t)).location.searchParams.get("code")!;
  expect((await t.fetch("/api/auth/native/exchange", { method: "POST", body: JSON.stringify({ code: second, verifier: VERIFIER, redirect_uri: "https://evil.example/cb" }) })).status).toBe(400);

  const third = (await signInThroughGitHub(t)).location.searchParams.get("code")!;
  t.setNow(Date.now() + 61_000);
  expect((await exchange(t, third)).status).toBe(400);
});

it("gives one session to two redemptions racing", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const code = (await signInThroughGitHub(t)).location.searchParams.get("code")!;
  const results = await Promise.all([exchange(t, code), exchange(t, code)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 400]);
});

it("refuses another GitHub account, a mismatched state, and a callback without its cookie", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const other = await signInThroughGitHub(t, { login: "someone" });
  expect(other.location.searchParams.get("error")).toContain("@someone is not allowed");
  expect(other.location.searchParams.has("code")).toBe(false);

  const { txn } = await signInThroughGitHub(t);
  github();
  expect((await t.fetch(`/api/auth/github/callback?code=c&state=native.forged`, { headers: { cookie: txn } })).status).toBe(400);
  const fresh = await signInThroughGitHub(t);
  expect((await t.fetch(`/api/auth/github/callback?code=c&state=${fresh.oauthState}`)).status).toBe(400);
  // The transaction is used once: the same callback again is refused.
  expect((await t.fetch(`/api/auth/github/callback?code=c&state=${fresh.oauthState}`, { headers: { cookie: fresh.txn } })).status).toBe(400);
});

it("checks the start request", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const ok = await sha256(VERIFIER);
  expect((await t.fetch(`/api/auth/native/start?code_challenge=${ok}&code_challenge_method=plain&state=${STATE}&redirect_uri=padsync://auth`)).status).toBe(400);
  expect((await t.fetch(`/api/auth/native/start?code_challenge=${ok}&code_challenge_method=S256&state=short&redirect_uri=padsync://auth`)).status).toBe(400);
  expect((await t.fetch(`/api/auth/native/start?code_challenge=${ok}&code_challenge_method=S256&state=${STATE}&redirect_uri=https://evil.example`)).status).toBe(400);
});

it("keeps credentials apart: no cookie with a token, no fallback from an unknown scheme", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const s = await signedIn(t);
  const both = await t.fetch("/api/prefs", { as: "session", headers: { authorization: `Session-Token ${s.token}` } });
  expect(both.status).toBe(400);
  // An unknown Authorization never quietly uses the cookie beside it.
  expect((await t.fetch("/api/prefs", { as: "session", headers: { authorization: "Basic abc" } })).status).toBe(401);
  expect((await t.fetch("/api/prefs", { headers: { authorization: "Session-Token pss_notarealtoken0000000000000000000000000000" } })).status).toBe(401);
  // A native session is no device token: the bridge's routes refuse it.
  expect((await t.fetch("/api/bridge/whoami", { headers: { authorization: `Session-Token ${s.token}` } })).status).toBe(401);
});

it("lists sessions, revokes one, closes its sockets and stops its tickets", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const ipad = await signedIn(t);
  const phone = await signedIn(t);
  const auth = (token: string) => ({ authorization: `Session-Token ${token}` });

  const list = await (await t.fetch("/api/auth/native/sessions", { headers: auth(ipad.token) })).json();
  expect(list.sessions).toHaveLength(2);
  expect(list.sessions.find((x: { current: boolean }) => x.current).id).toBe(ipad.sessionId);
  // The browser on the Mac sees them too, to revoke a lost device.
  expect((await (await t.fetch("/api/auth/native/sessions", { as: "session" })).json()).sessions).toHaveLength(2);

  const ticket = await (await t.fetch("/api/sync/ticket", { method: "POST", headers: auth(ipad.token) })).json();
  expect(await ticketSession(ticket.ticket, t.env.SYNC_SECRET)).toBe(ipad.sessionId);
  const ws = t.connect("device", [sessionTag(ipad.sessionId)]);
  const other = t.connect("device", [sessionTag(phone.sessionId)]);

  expect(await (await t.fetch("/api/auth/native/revoke", { method: "POST", as: "session", body: JSON.stringify({ sessionId: ipad.sessionId }) })).json()).toEqual({ revoked: true });
  expect(ws.closed).toBe(4001);
  expect(other.closed).toBeUndefined();
  expect((await t.fetch("/api/prefs", { headers: auth(ipad.token) })).status).toBe(401);
  // A ticket issued before the sign-out can't open a socket after it.
  const upgrade = await t.worker("/ws", { headers: { upgrade: "websocket", "sec-websocket-protocol": `padsync.v1, ticket.${ticket.ticket}` } });
  expect(upgrade.status).toBe(401);

  // The app signs itself out with no session id.
  expect(await (await t.fetch("/api/auth/native/revoke", { method: "POST", headers: auth(phone.token) })).json()).toEqual({ revoked: true });
  expect((await t.fetch("/api/status", { headers: auth(phone.token) })).status).toBe(200);
  expect((await (await t.fetch("/api/status", { headers: auth(phone.token) })).json()).authed).toBe(false);
});

it("expires sessions after 30 days", async () => {
  const t = testRoom({ GITHUB_CLIENT_ID: "id", GITHUB_CLIENT_SECRET: "s" });
  const s = await signedIn(t);
  t.setNow(Date.now() + 31 * 86_400_000);
  expect((await t.fetch("/api/prefs", { headers: { authorization: `Session-Token ${s.token}` } })).status).toBe(401);
});

it("refuses a cross-site sign-out of the browser", async () => {
  const t = testRoom();
  expect((await t.fetch("/api/auth/logout", { method: "POST", headers: { origin: "https://evil.example" } })).status).toBe(403);
  expect((await t.fetch("/api/auth/logout", { method: "POST", headers: { origin: "https://p.siew.dev" } })).status).toBe(204);
});
