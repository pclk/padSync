import { z } from "zod";
import { DEVICE_SETTING_KEYS } from "../../../src/lib/device-setting-keys";
import { normalizeSyncConfig, SYNC_FIELDS, validSyncField, type SyncConfig } from "../../../src/lib/sync-policy";
import { base64url, isAdmin, makeToken } from "../auth";
import { allowedLogin, cookie, createSession, roomForLogin, SESSION_COOKIE } from "./router";
import { completeNativeSignIn } from "./native-auth";
import { hasBearerScheme } from "./tokens";
import { error, json, type ApiContext, type Area, type RoomContext } from "./types";

// The signed-in user's side of the API: GitHub sign-in, status, synced preferences, sync timing,
// the Canvas check, and the sync routes (ports of src/app/api/{auth,status,prefs,sync-config,
// canvas,sync}). The Worker's own secret signs the session cookie, so moving here signs devices out once.

const STATE_COOKIE = "padsync_oauth_state";
const SESSION_DAYS = 365;

function setCookie(name: string, value: string, url: URL, maxAgeSec: number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${url.protocol === "https:" ? "; Secure" : ""}`;
}
/** Only same-site relative paths, so sign-in can't become an open redirect. */
const safeNext = (next: string | null) => (next && next.startsWith("/") && !next.startsWith("//") ? next : "/");
function redirect(url: URL, path: string, ...cookies: string[]) {
  const headers = new Headers({ location: new URL(path, url.origin).toString() });
  cookies.forEach(c => headers.append("set-cookie", c));
  return new Response(null, { status: 302, headers });
}
/** Swaps GitHub's code for a token and reads who signed in; the token is discarded. */
async function githubLogin(ctx: ApiContext, code: string): Promise<{ login?: string; error?: string }> {
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ client_id: ctx.env.GITHUB_CLIENT_ID, client_secret: ctx.env.GITHUB_CLIENT_SECRET, code, redirect_uri: `${ctx.url.origin}/api/auth/github/callback` }),
  });
  const token = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!token.access_token) return { error: token.error_description ?? "GitHub did not return a token" };
  const userRes = await fetch("https://api.github.com/user", { headers: { authorization: `Bearer ${token.access_token}`, accept: "application/vnd.github+json", "user-agent": "padSync" } });
  const user = (await userRes.json().catch(() => ({}))) as { login?: string };
  return user.login ? { login: user.login } : { error: "Could not read your GitHub account" };
}

const authConfigured = (ctx: ApiContext) => !!(ctx.env.GITHUB_CLIENT_ID && ctx.env.GITHUB_CLIENT_SECRET && ctx.env.SESSION_SECRET);

// Prefs: same schemas as src/server/prefs.ts. The model choice repeats jobs' agent list and options.
const AGENTS = ["claude", "codex", "antigravity"] as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
const deviceSettings = z.partialRecord(z.enum(DEVICE_SETTING_KEYS), z.object({ v: z.string().max(100_000), at: z.number().nonnegative() }).strict()).nullable();
const modelChoice = z.object({
  agent: z.enum(AGENTS),
  options: z.object({
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/).optional(),
    effort: z.enum(EFFORTS).optional(),
    account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/).optional(),
  }).strict(),
}).strict().nullable();
const pipelineId = z.string().regex(/^(claude|codex|antigravity):[A-Za-z0-9][A-Za-z0-9_-]{0,39}:[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/);
const pipelineEffort = z.enum([...EFFORTS, ""]).optional();
const taskChoice = z.object({
  model: pipelineId.or(z.literal("")).optional(), effort: pipelineEffort,
  fallback: pipelineId.or(z.literal("")).optional(), fallbackEffort: pipelineEffort,
}).strict();
const pipelineChoice = modelChoice.unwrap().extend({
  tasks: z.object({
    roles: z.partialRecord(z.enum(["planner", "reader", "maths", "writer", "reviewer"]), taskChoice),
    fallbacks: z.array(z.object({ model: pipelineId, effort: pipelineEffort }).strict()).max(100),
    escalate: z.boolean(),
  }).strict().optional(),
}).strict().nullable();
const consultationSettings = z.object({
  enabled: z.boolean(),
  models: z.record(
    z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/),
    z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/), z.object({ min: z.enum(EFFORTS), max: z.enum(EFFORTS) }).strict()),
  ),
  maxRunning: z.number().int().min(1).max(6).optional(),
  maxPerTurn: z.number().int().min(1).max(12).optional(),
}).strict();
const PREF_SCHEMAS = {
  "chat.defaultModel": modelChoice,
  // The model each AI job outside the chat runs on (src/lib/task-models.ts).
  "ai.pipeline": pipelineChoice,
  "ai.studyRecord": modelChoice,
  "chat.disabledModels": z.record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/), z.array(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/)).max(100)).nullable(),
  // A pipeline must have explicit permission and a model list. Chat has its own defaults.
  "ai.pipelineSubagents": consultationSettings.nullable(),
  "ai.subagents": consultationSettings.partial().extend({
    library: z.boolean().optional(),
    warm: z.boolean().optional(),
    autoRoute: z.boolean().optional(),
    verify: z.boolean().optional(),
    python: z.boolean().optional(),
  }).strict().nullable(),
  "device.ipad": deviceSettings,
  "device.desktop": deviceSettings,
  // The native iPhone app (plan D7): its own settings, never the iPad's or the Mac's.
  "device.phone": deviceSettings,
} as const;
type PrefKey = keyof typeof PREF_SCHEMAS;
const isPrefKey = (k: string): k is PrefKey => Object.hasOwn(PREF_SCHEMAS, k);

type DeviceEntries = Record<string, { v: string; at: number }>;
/** Per setting, the entry changed last (a tie goes to the incoming one); settings only stored stay. */
export function mergeDeviceSettings(stored: DeviceEntries, incoming: DeviceEntries): DeviceEntries {
  const out: DeviceEntries = { ...(stored && typeof stored === "object" ? stored : {}) };
  for (const [k, entry] of Object.entries(incoming)) {
    const old = out[k];
    if (!old || typeof old.at !== "number" || entry.at >= old.at) out[k] = entry;
  }
  return out;
}

function readPrefs(room: RoomContext, login: string) {
  const prefs: Record<string, unknown> = {};
  const updatedAt: Record<string, string> = {};
  for (const r of room.sql.exec<{ key: string; value: string; updated_at: number }>("select key, value, updated_at from user_prefs where login = ?", login.toLowerCase()).toArray()) {
    if (!isPrefKey(r.key)) continue;
    const parsed = PREF_SCHEMAS[r.key].safeParse(JSON.parse(r.value));
    if (!parsed.success) continue;
    prefs[r.key] = parsed.data;
    updatedAt[r.key] = new Date(r.updated_at).toISOString();
  }
  return { prefs, updatedAt };
}

// Sync timing is one JSON row (sync_settings), so a new field needs no column. Rooms from before it
// still have their four fields in sync_config, read when sync_settings has no row yet.
function readSyncConfig(room: RoomContext): SyncConfig {
  const json = room.sql.exec<{ value: string }>("select value from sync_settings where id = 1").toArray()[0];
  if (json) return normalizeSyncConfig(JSON.parse(json.value));
  const r = room.sql.exec<{ debounce_ms: number; visible_poll_ms: number; hidden_poll_ms: number; retry_base_ms: number }>("select debounce_ms, visible_poll_ms, hidden_poll_ms, retry_base_ms from sync_config where id = 1").toArray()[0];
  return normalizeSyncConfig({ debounceMs: r?.debounce_ms, visiblePollMs: r?.visible_poll_ms, hiddenPollMs: r?.hidden_poll_ms, retryBaseMs: r?.retry_base_ms });
}

export const account: Area = {
  name: "account",
  schema: [
    "create table if not exists user_prefs (login text not null, key text not null, value text not null, updated_at integer not null, primary key (login, key))",
    "create table if not exists sync_config (id integer primary key check (id = 1), debounce_ms integer, visible_poll_ms integer, hidden_poll_ms integer, retry_base_ms integer)",
    "create table if not exists sync_settings (id integer primary key check (id = 1), value text not null)",
  ],
  ops: {
    prefs: (room, a: { login: string }) => readPrefs(room, a.login),
    /** Stores one preference (already validated); null clears it. */
    setPref(room, a: { login: string; key: string; value: unknown }) {
      const login = a.login.toLowerCase();
      if (a.value === null) {
        room.sql.exec("delete from user_prefs where login = ? and key = ?", login, a.key);
        return readPrefs(room, a.login);
      }
      room.transaction(() => {
        let value = a.value;
        // A device's settings are many settings, each with when it changed: merged one by one, so a
        // copy sent with a stale value for one key can't undo another device's newer change to it.
        if (a.key === "device.ipad" || a.key === "device.desktop" || a.key === "device.phone") {
          const stored = room.sql.exec<{ value: string }>("select value from user_prefs where login = ? and key = ?", login, a.key).toArray()[0];
          value = mergeDeviceSettings(stored ? JSON.parse(stored.value) : {}, a.value as DeviceEntries);
        }
        room.sql.exec(
          "insert into user_prefs (login, key, value, updated_at) values (?, ?, ?, ?) on conflict (login, key) do update set value = excluded.value, updated_at = excluded.updated_at",
          login, a.key, JSON.stringify(value), room.now(),
        );
      });
      return readPrefs(room, a.login);
    },
    syncConfig: room => readSyncConfig(room),
    /** Rows copied from Postgres (worker/scripts/migrate-from-neon.mjs), the source until the cutover: they overwrite. */
    importRows(room, a: { prefs: { login: string; key: string; value: string; updated_at: number }[]; syncConfig?: Partial<SyncConfig> }) {
      for (const p of a.prefs) room.sql.exec("insert into user_prefs (login, key, value, updated_at) values (?, ?, ?, ?) on conflict (login, key) do update set value = excluded.value, updated_at = excluded.updated_at", p.login, p.key, p.value, p.updated_at);
      if (a.syncConfig) account.ops!.setSyncConfig(room, a.syncConfig);
      return { prefs: room.sql.exec<{ n: number }>("select count(*) as n from user_prefs").toArray()[0].n, syncConfig: readSyncConfig(room) };
    },
    /** Partial update: fields left out keep their value, so older clients don't overwrite newer controls. */
    setSyncConfig(room, a: Partial<SyncConfig>) {
      const next = normalizeSyncConfig({ ...readSyncConfig(room), ...a });
      room.sql.exec("insert into sync_settings (id, value) values (1, ?) on conflict (id) do update set value = excluded.value", JSON.stringify(next));
      // Open devices take it at once rather than at their next config check.
      room.sendDevices({ t: "config", config: next });
      return next;
    },
  },
  routes: [
    // Step 1: off to GitHub with a one-time state bound to this browser by cookie.
    {
      method: "GET", path: "/api/auth/github", auth: "none",
      handler(ctx) {
        if (!authConfigured(ctx)) return new Response("GitHub sign-in is not configured on the server.", { status: 503 });
        const state = base64url(crypto.getRandomValues(new Uint8Array(16)));
        const gh = new URL("https://github.com/login/oauth/authorize");
        gh.searchParams.set("client_id", ctx.env.GITHUB_CLIENT_ID!);
        gh.searchParams.set("redirect_uri", `${ctx.url.origin}/api/auth/github/callback`);
        gh.searchParams.set("state", state);
        gh.searchParams.set("scope", "read:user");
        gh.searchParams.set("allow_signup", "false");
        const value = base64url(new TextEncoder().encode(JSON.stringify({ state, next: safeNext(ctx.url.searchParams.get("next")) })));
        return new Response(null, { status: 302, headers: { location: gh.toString(), "set-cookie": setCookie(STATE_COOKIE, value, ctx.url, 600) } });
      },
    },
    // Step 2: check state, swap the code for a token, read the user, and only sign in the allowed
    // login. The GitHub token is discarded.
    {
      method: "GET", path: "/api/auth/github/callback", auth: "none",
      async handler(ctx) {
        if (!authConfigured(ctx)) return new Response("GitHub sign-in is not configured on the server.", { status: 503 });
        const code0 = ctx.url.searchParams.get("code"), state0 = ctx.url.searchParams.get("state");
        // The native app's sign-in (native-auth.ts) comes back through the same registered callback.
        if (state0?.startsWith("native.")) {
          if (!code0) return completeNativeSignIn(ctx, state0, null, ctx.url.searchParams.get("error_description") ?? "Sign-in was cancelled");
          const login = await githubLogin(ctx, code0);
          return completeNativeSignIn(ctx, state0, login.login ?? null, login.error ?? null);
        }
        const clear = setCookie(STATE_COOKIE, "", ctx.url, 0);
        const fail = (reason: string) => redirect(ctx.url, `/settings?auth_error=${encodeURIComponent(reason)}`, clear);
        let saved: { state?: string; next?: string } = {};
        try { saved = JSON.parse(atob((cookie(ctx.req, STATE_COOKIE) ?? "").replace(/-/g, "+").replace(/_/g, "/")) || "{}"); } catch { /* no state */ }
        const code = ctx.url.searchParams.get("code"), state = ctx.url.searchParams.get("state");
        if (!code || !state || !saved.state || state !== saved.state) return fail("Sign-in expired, try again");
        const user = await githubLogin(ctx, code);
        if (user.error || !user.login) return fail(user.error ?? "Could not read your GitHub account");
        if (user.login.toLowerCase() !== allowedLogin(ctx.env)) return fail(`@${user.login} is not allowed to use this padSync`);
        return redirect(ctx.url, safeNext(saved.next ?? null), clear, setCookie(SESSION_COOKIE, await createSession(user.login, ctx.env, SESSION_DAYS), ctx.url, SESSION_DAYS * 86_400));
      },
    },
    {
      method: "POST", path: "/api/auth/logout", auth: "none",
      handler(ctx) {
        // Another site can't sign this browser out.
        const origin = ctx.req.headers.get("origin");
        if (origin && origin !== ctx.url.origin) return error(403, "cross-origin request refused");
        return new Response(null, { status: 204, headers: { "set-cookie": setCookie(SESSION_COOKIE, "", ctx.url, 0) } });
      },
    },
    {
      method: "GET", path: "/api/status", auth: "optional",
      async handler(ctx) {
        const login = ctx.caller?.kind === "session" ? ctx.caller.login : null;
        // Bridge liveness is only shown to the signed-in user.
        const bridgeSeenAt = login ? await ctx.room<string | null>("tokens", "lastActivity").catch(() => null) : null;
        return json({
          db: true, auth: authConfigured(ctx), authed: login !== null, login, admin: isAdmin(login, ctx.env), allowed: allowedLogin(ctx.env), bridgeSeenAt,
          canvas: { configured: !!ctx.env.CANVAS_TOKEN, expiresAt: ctx.env.CANVAS_TOKEN_EXPIRES ?? null },
        });
      },
    },
    { method: "GET", path: "/api/prefs", auth: "session", handler: async ctx => json(await ctx.room("account", "prefs", { login: ctx.caller!.login })) },
    {
      method: "PUT", path: "/api/prefs", auth: "session",
      async handler(ctx) {
        const body = (await ctx.req.json().catch(() => null)) as { key?: unknown; value?: unknown } | null;
        if (!body || typeof body.key !== "string" || !isPrefKey(body.key) || !("value" in body)) return error(400, "Send {key, value} for a known preference.");
        const parsed = PREF_SCHEMAS[body.key].safeParse(body.value);
        if (!parsed.success) return error(400, parsed.error.message);
        return json(await ctx.room("account", "setPref", { login: ctx.caller!.login, key: body.key, value: parsed.data }));
      },
    },
    { method: "GET", path: "/api/sync-config", auth: "session", handler: async ctx => json({ ...(await ctx.room<SyncConfig>("account", "syncConfig")), admin: isAdmin(ctx.caller!.login, ctx.env) }) },
    {
      method: "PUT", path: "/api/sync-config", auth: "session",
      async handler(ctx) {
        if (!isAdmin(ctx.caller!.login, ctx.env)) return error(403, "Admin required");
        const body = await ctx.req.json().catch(() => null);
        if (!body || typeof body !== "object" || Array.isArray(body) || !Object.keys(body).length
          || Object.keys(body).some(key => !Object.hasOwn(SYNC_FIELDS, key) || !validSyncField(key as keyof SyncConfig, (body as Record<string, unknown>)[key])))
          return error(400, "Provide valid integer milliseconds for sync timing fields.");
        return json(await ctx.room("account", "setSyncConfig", body));
      },
    },
    {
      method: "POST", path: "/api/canvas/status", auth: "optional",
      async handler(ctx) {
        if (hasBearerScheme(ctx.req.headers)) return error(403, "device tokens cannot use this endpoint");
        if (!ctx.caller) return json({ ok: false, error: "Sign in first" }, 401);
        const token = ctx.env.CANVAS_TOKEN, base = ctx.env.CANVAS_BASE_URL ?? "https://canvas.nus.edu.sg";
        if (!token) return json({ ok: false, error: "CANVAS_TOKEN not set" });
        const res = await fetch(`${base}/api/v1/users/self`, { headers: { authorization: `Bearer ${token}` } }).catch(() => null);
        if (!res) return json({ ok: false, error: "Could not reach Canvas" });
        if (res.status === 401) return json({ ok: false, error: "Token rejected: expired or revoked" });
        if (!res.ok) return json({ ok: false, error: `Canvas returned ${res.status}` });
        return json({ ok: true, name: ((await res.json()) as { name?: string }).name ?? "unknown" });
      },
    },
    // Sync: the socket is on this same host now, so a ticket only needs the session.
    {
      method: "POST", path: "/api/sync/ticket", auth: "session",
      async handler(ctx) {
        // A native session's ticket names it (so revoking closes the socket) and never outlives it.
        const caller = ctx.caller as { login: string; sessionId?: string; sessionExpiresAt?: number };
        const exp = Math.min(Date.now() + 2 * 60_000, caller.sessionExpiresAt ?? Infinity);
        const ticket = await makeToken({ ws: caller.login.toLowerCase(), exp, ...(caller.sessionId ? { sid: caller.sessionId } : {}) }, ctx.env.SYNC_SECRET);
        return json({ enabled: true, url: `${ctx.url.protocol === "https:" ? "wss" : "ws"}://${ctx.url.host}/ws`, ticket });
      },
    },
    // A device without a socket still syncs over HTTP, in the same room.
    {
      method: "POST", path: "/api/sync", auth: "session",
      async handler(ctx) {
        const res = await roomForLogin(ctx.env, ctx.caller!.login).fetch(new Request("https://room/sync", { method: "POST", body: await ctx.req.text() }));
        return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "Cache-Control": "no-store" } });
      },
    },
    // A device starting empty, or far behind, catches up from a few large gzipped replies instead
    // of thousands of 3 MB pages (SyncStore.snapshot). ?after=&upto=&fresh=1&kinds=card,cardstate
    {
      method: "GET", path: "/api/sync/snapshot", auth: "session",
      async handler(ctx) {
        const q = ctx.url.searchParams, num = (k: string) => (q.has(k) ? Number(q.get(k)) : undefined);
        const kinds = q.get("kinds")?.split(",").filter(Boolean);
        const body = { after: num("after") ?? 0, upto: num("upto"), fresh: q.get("fresh") === "1", ...(kinds?.length ? { kinds } : {}) };
        const res = await roomForLogin(ctx.env, ctx.caller!.login).fetch(new Request("https://room/snapshot", { method: "POST", body: JSON.stringify(body) }));
        // The runtime gzips the body for this header; browsers and URLSession undo it.
        const headers: Record<string, string> = { "content-type": "application/json", "Cache-Control": "no-store" };
        if (res.ok) headers["Content-Encoding"] = "gzip";
        return new Response(res.body, { status: res.status, headers });
      },
    },
    // Neon Realtime hints are gone; the socket carries changes now.
    { method: "POST", path: "/api/sync/live", auth: "session", handler: () => json({ enabled: false }) },
  ],
};

