import { base64url } from "../auth";
import { error, json, type ApiContext, type Area, type Env, type RoomContext } from "./types";

// Not imported from router.ts: the router imports this module (and areas.ts both), so importing it
// back would leave this area undefined in AREAS.
const allowedLogin = (env: Env) => (env.ALLOWED_GITHUB_LOGIN ?? "pclk").toLowerCase();
function cookie(req: Request, name: string) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

// Sign-in for the native iOS app (docs/native-app-plan.md §7.13). The app can't read the browser's
// cookie, so it signs in with ASWebAuthenticationSession and PKCE:
//
//   1. GET /api/auth/native/start?code_challenge=&code_challenge_method=S256&state=&redirect_uri=padsync://auth
//      stores a 10-minute transaction (the challenge, the app's state) bound to this browser by an
//      HttpOnly cookie, and sends the browser to GitHub with a "native." state.
//   2. GitHub returns to the usual /api/auth/github/callback (account.ts hands "native." states to
//      `completeNativeSignIn`): the transaction is used up, the allowed login checked, and a one-time
//      exchange code (60 s, hash-only) is sent to padsync://auth?code=&state=. No GitHub code or
//      session ever appears in that URL.
//   3. POST /api/auth/native/exchange {code, verifier, redirect_uri} checks the verifier against the
//      challenge and, in one transaction, uses up the code and creates a **native session**: a random
//      token (only its SHA-256 is stored), 30 days, revocable. The app sends it as
//      `Authorization: Session-Token <token>` (router.ts).
//   4. GET /api/auth/native/sessions lists them (the Mac's Settings), POST /api/auth/native/revoke ends
//      one; its sockets close at once (`room.closeSession`).

export const NATIVE_REDIRECT = "padsync://auth";
export const NATIVE_TXN_COOKIE = "padsync_native_txn";
const TXN_MS = 10 * 60_000;
const GRANT_MS = 60_000;
export const NATIVE_SESSION_DAYS = 30;
/** How stale "last used" may get before a request writes it again (one write per use is too many). */
const LAST_USED_EVERY_MS = 10 * 60_000;
const B64URL = /^[A-Za-z0-9_-]+$/;

export async function sha256(text: string) {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))));
}
const random = (bytes = 32) => base64url(crypto.getRandomValues(new Uint8Array(bytes)));

/** A native session as a session caller sees it. */
export interface NativeSession { sessionId: string; login: string; expiresAt: number }

type SessionRow = { id: string; login: string; label: string; created_at: number; last_used_at: number; expires_at: number; revoked_at: number | null };

const noStore = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/** Where a sign-in step ends up: the app's callback with the code or an error, and the app's state. */
function toApp(params: Record<string, string>, extraHeaders: Record<string, string> = {}) {
  const target = new URL(NATIVE_REDIRECT);
  for (const [k, v] of Object.entries(params)) target.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: target.toString(), ...noStore, ...extraHeaders } });
}

function txnCookie(url: URL, value: string, maxAgeSec: number) {
  return `${NATIVE_TXN_COOKIE}=${value}; Path=/api/auth; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${url.protocol === "https:" ? "; Secure" : ""}`;
}

/**
 * Step 2, called by the GitHub callback for a "native." state once GitHub has named the user:
 * the transaction is used up and a one-time code goes to the app.
 */
export async function completeNativeSignIn(ctx: ApiContext, state: string, githubLogin: string | null, failure: string | null) {
  const clear = txnCookie(ctx.url, "", 0);
  const nonce = cookie(ctx.req, NATIVE_TXN_COOKIE);
  const txn = nonce
    ? await ctx.room<{ appState: string; challenge: string; redirect: string } | null>("nativeAuth", "takeTransaction", { id: await sha256(nonce), oauthState: await sha256(state) })
    : null;
  if (!txn) return new Response("This sign-in has expired. Go back to padSync and sign in again.", { status: 400, headers: { "set-cookie": clear, ...noStore } });
  if (failure || !githubLogin) return toApp({ error: failure ?? "GitHub did not name an account", state: txn.appState }, { "set-cookie": clear });
  if (githubLogin.toLowerCase() !== allowedLogin(ctx.env)) return toApp({ error: `@${githubLogin} is not allowed to use this padSync`, state: txn.appState }, { "set-cookie": clear });
  const code = random();
  await ctx.room("nativeAuth", "addGrant", { hash: await sha256(code), login: githubLogin.toLowerCase(), challenge: txn.challenge, redirect: txn.redirect });
  return toApp({ code, state: txn.appState }, { "set-cookie": clear });
}

/** The native session a `Session-Token` names, if it's live (router.ts). */
export async function verifyNativeSession(ctx: Pick<ApiContext, "room">, token: string): Promise<NativeSession | null> {
  if (token.length < 40 || token.length > 100 || !B64URL.test(token.replace(/^pss_/, ""))) return null;
  return ctx.room<NativeSession | null>("nativeAuth", "verify", { hash: await sha256(token) });
}

function sessionView(r: SessionRow, current?: string) {
  return {
    id: r.id, label: r.label, createdAt: new Date(r.created_at).toISOString(), lastUsedAt: new Date(r.last_used_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(), revokedAt: r.revoked_at ? new Date(r.revoked_at).toISOString() : null,
    current: r.id === current,
  };
}

export const nativeAuth: Area = {
  name: "nativeAuth",
  schema: [
    "create table if not exists native_auth_txn (id text primary key, oauth_state text not null, challenge text not null, app_state text not null, redirect text not null, expires_at integer not null)",
    "create table if not exists native_auth_grant (hash text primary key, login text not null, challenge text not null, redirect text not null, expires_at integer not null)",
    "create table if not exists native_session (id text primary key, token_hash text not null unique, login text not null, label text not null, created_at integer not null, last_used_at integer not null, expires_at integer not null, revoked_at integer)",
  ],
  ops: {
    addTransaction(room, a: { id: string; oauthState: string; challenge: string; appState: string; redirect: string }) {
      room.sql.exec("delete from native_auth_txn where expires_at < ?", room.now());
      room.sql.exec("insert into native_auth_txn (id, oauth_state, challenge, app_state, redirect, expires_at) values (?, ?, ?, ?, ?, ?)",
        a.id, a.oauthState, a.challenge, a.appState, a.redirect, room.now() + TXN_MS);
    },
    /** Uses the transaction up (once only) if it's live and GitHub's state matches it. */
    takeTransaction(room, a: { id: string; oauthState: string }) {
      return room.transaction(() => {
        const t = room.sql.exec<{ oauth_state: string; challenge: string; app_state: string; redirect: string; expires_at: number }>(
          "select oauth_state, challenge, app_state, redirect, expires_at from native_auth_txn where id = ?", a.id).toArray()[0];
        room.sql.exec("delete from native_auth_txn where id = ?", a.id);
        if (!t || t.expires_at < room.now() || t.oauth_state !== a.oauthState) return null;
        return { appState: t.app_state, challenge: t.challenge, redirect: t.redirect };
      });
    },
    addGrant(room, a: { hash: string; login: string; challenge: string; redirect: string }) {
      room.sql.exec("delete from native_auth_grant where expires_at < ?", room.now());
      room.sql.exec("insert into native_auth_grant (hash, login, challenge, redirect, expires_at) values (?, ?, ?, ?, ?)",
        a.hash, a.login, a.challenge, a.redirect, room.now() + GRANT_MS);
    },
    /**
     * Uses the code up and makes a session, in one transaction: two redemptions racing get one
     * session between them. Null when the code is unknown, used, expired, for another callback or
     * the verifier doesn't match.
     */
    exchange(room, a: { codeHash: string; challenge: string; redirect: string; tokenHash: string; sessionId: string; label: string }) {
      return room.transaction(() => {
        const g = room.sql.exec<{ login: string; challenge: string; redirect: string; expires_at: number }>(
          "select login, challenge, redirect, expires_at from native_auth_grant where hash = ?", a.codeHash).toArray()[0];
        room.sql.exec("delete from native_auth_grant where hash = ?", a.codeHash);
        if (!g || g.expires_at < room.now() || g.redirect !== a.redirect || g.challenge !== a.challenge) return null;
        const now = room.now(), expires = now + NATIVE_SESSION_DAYS * 86_400_000;
        room.sql.exec("insert into native_session (id, token_hash, login, label, created_at, last_used_at, expires_at, revoked_at) values (?, ?, ?, ?, ?, ?, ?, null)",
          a.sessionId, a.tokenHash, g.login, a.label, now, now, expires);
        return { login: g.login, expiresAt: expires };
      });
    },
    /** The live session a token hash names; marks it used (at most every ten minutes). */
    verify(room, a: { hash: string }): NativeSession | null {
      const r = room.sql.exec<SessionRow>("select * from native_session where token_hash = ?", a.hash).toArray()[0];
      const now = room.now();
      if (!r || r.revoked_at !== null || r.expires_at <= now || r.login !== allowedLogin(room.env)) return null;
      if (now - r.last_used_at > LAST_USED_EVERY_MS) room.sql.exec("update native_session set last_used_at = ? where id = ?", now, r.id);
      return { sessionId: r.id, login: r.login, expiresAt: r.expires_at };
    },
    /** Whether a session id is still live (a socket's admission). */
    live(room, a: { sessionId: string }) {
      const r = room.sql.exec<SessionRow>("select * from native_session where id = ?", a.sessionId).toArray()[0];
      return !!r && r.revoked_at === null && r.expires_at > room.now() && r.login === allowedLogin(room.env);
    },
    list(room, a: { current?: string }) {
      const rows = room.sql.exec<SessionRow>("select * from native_session order by last_used_at desc").toArray();
      return rows.map(r => sessionView(r, a.current));
    },
    revoke(room, a: { sessionId: string }) {
      const done = room.sql.exec<{ id: string }>("update native_session set revoked_at = ? where id = ? and revoked_at is null returning id", room.now(), a.sessionId).toArray().length > 0;
      room.closeSession(a.sessionId);
      return done;
    },
  },
  housekeeping(room: RoomContext) {
    const now = room.now();
    room.sql.exec("delete from native_auth_txn where expires_at < ?", now);
    room.sql.exec("delete from native_auth_grant where expires_at < ?", now);
    // Ended sessions stay listed for 30 days, then go.
    room.sql.exec("delete from native_session where (revoked_at is not null and revoked_at < ?) or expires_at < ?", now - 30 * 86_400_000, now - 30 * 86_400_000);
  },
  routes: [
    {
      method: "GET", path: "/api/auth/native/start", auth: "none",
      async handler(ctx) {
        if (!(ctx.env.GITHUB_CLIENT_ID && ctx.env.GITHUB_CLIENT_SECRET && ctx.env.SESSION_SECRET)) return new Response("GitHub sign-in is not configured on the server.", { status: 503 });
        const q = ctx.url.searchParams;
        const challenge = q.get("code_challenge") ?? "", method = q.get("code_challenge_method"), appState = q.get("state") ?? "", redirect = q.get("redirect_uri");
        // S256 of a 43–128 character verifier is 43 base64url characters; the app's state is at least 128 bits.
        if (method !== "S256" || challenge.length !== 43 || !B64URL.test(challenge)) return error(400, "Send a PKCE S256 code_challenge.");
        if (appState.length < 22 || appState.length > 128 || !B64URL.test(appState)) return error(400, "Send a random state of 22–128 base64url characters.");
        if (redirect !== NATIVE_REDIRECT) return error(400, "Unknown redirect_uri.");
        const nonce = random(), oauthState = `native.${random(16)}`;
        await ctx.room("nativeAuth", "addTransaction", { id: await sha256(nonce), oauthState: await sha256(oauthState), challenge, appState, redirect });
        const gh = new URL("https://github.com/login/oauth/authorize");
        gh.searchParams.set("client_id", ctx.env.GITHUB_CLIENT_ID);
        gh.searchParams.set("redirect_uri", `${ctx.url.origin}/api/auth/github/callback`);
        gh.searchParams.set("state", oauthState);
        gh.searchParams.set("scope", "read:user");
        gh.searchParams.set("allow_signup", "false");
        return new Response(null, { status: 302, headers: { location: gh.toString(), "set-cookie": txnCookie(ctx.url, nonce, TXN_MS / 1000), ...noStore } });
      },
    },
    {
      method: "POST", path: "/api/auth/native/exchange", auth: "none",
      async handler(ctx) {
        const body = (await ctx.req.json().catch(() => null)) as { code?: unknown; verifier?: unknown; redirect_uri?: unknown; label?: unknown } | null;
        const code = typeof body?.code === "string" ? body.code : "", verifier = typeof body?.verifier === "string" ? body.verifier : "";
        if (!code || code.length > 100 || !B64URL.test(code)) return error(400, "Send the code from the sign-in.");
        if (verifier.length < 43 || verifier.length > 128 || !/^[A-Za-z0-9._~-]+$/.test(verifier)) return error(400, "Send the PKCE verifier.");
        if (body?.redirect_uri !== NATIVE_REDIRECT) return error(400, "Unknown redirect_uri.");
        const label = (typeof body.label === "string" ? body.label : "").replace(/[\u0000-\u001f]/g, "").slice(0, 80) || "padSync app";
        const token = `pss_${random()}`, sessionId = `ns_${random(12)}`;
        const made = await ctx.room<{ login: string; expiresAt: number } | null>("nativeAuth", "exchange", {
          codeHash: await sha256(code), challenge: await sha256(verifier), redirect: NATIVE_REDIRECT, tokenHash: await sha256(token), sessionId, label,
        });
        if (!made) return error(400, "This sign-in code is invalid, used or expired. Sign in again.");
        return json({ token, tokenType: "Session-Token", sessionId, login: made.login, expiresAt: new Date(made.expiresAt).toISOString() });
      },
    },
    {
      method: "GET", path: "/api/auth/native/sessions", auth: "session",
      async handler(ctx) {
        const current = ctx.caller?.kind === "session" ? ctx.caller.sessionId : undefined;
        return json({ sessions: await ctx.room("nativeAuth", "list", { current }) });
      },
    },
    {
      method: "POST", path: "/api/auth/native/revoke", auth: "session",
      async handler(ctx) {
        const body = (await ctx.req.json().catch(() => ({}))) as { sessionId?: unknown };
        const current = ctx.caller?.kind === "session" ? ctx.caller.sessionId : undefined;
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : current;
        if (!sessionId) return error(400, "Name the session to sign out.");
        return json({ revoked: await ctx.room<boolean>("nativeAuth", "revoke", { sessionId }) });
      },
    },
  ],
};
