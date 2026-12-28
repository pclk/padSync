import { z } from "zod";
import { base64url } from "../auth";
import { error, json, type Area, type RoomContext } from "./types";

// Device tokens let the Mac bridge call padSync without a GitHub session.
// - The plaintext token is shown once at creation; only its SHA-256 is stored.
// - 256 random bits, so a plain hash is enough and lookup is one indexed equality.
// - Scoped to /api/bridge/*: no sync or token management. The user grants course tools separately.
// - Revocation is immediate: every request re-checks revoked_at.

export const TOKEN_PREFIX = "psd_";
const TOKEN_RE = /^psd_[A-Za-z0-9_-]{43}$/;
const LAST_USED_RESOLUTION_MS = 15_000;

export interface DeviceToken {
  id: string;
  name: string;
  hint: string;
  createdBy: string;
  createdAt: string;
  lastUsedAt: string | null;
  lastSeenInfo: Record<string, unknown> | null;
  revokedAt: string | null;
  courseAccess?: string;
}

interface Row extends Record<string, string | number | null> {
  course_access: string; id: string; name: string; hint: string; created_by: string; created_at: number;
  last_used_at: number | null; last_seen_info: string | null; revoked_at: number | null;
}

const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
const COLS = "id, name, hint, created_by, created_at, last_used_at, last_seen_info, revoked_at, course_access";
const toToken = (r: Row): DeviceToken => ({
  ...(r.course_access !== "off" ? { courseAccess: r.course_access } : {}),
  id: r.id, name: r.name, hint: r.hint, createdBy: r.created_by, createdAt: iso(r.created_at)!,
  lastUsedAt: iso(r.last_used_at), lastSeenInfo: r.last_seen_info ? JSON.parse(r.last_seen_info) : null, revokedAt: iso(r.revoked_at),
});

export async function hashToken(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("");
}

export function bearerToken(headers: Headers): string | null {
  const m = headers.get("authorization")?.match(/^Bearer\s+(\S+)\s*$/i);
  return m ? m[1] : null;
}

/** True for any Bearer header, well-formed or not: such callers never get session access. */
export function hasBearerScheme(headers: Headers) {
  return /^Bearer(?:\s|$)/i.test(headers.get("authorization") ?? "");
}

const randomId = (prefix: string, bytes: number) => prefix + base64url(crypto.getRandomValues(new Uint8Array(bytes)));

export const tokens: Area = {
  name: "tokens",
  schema: [
    `create table if not exists device_tokens (id text primary key, name text not null, token_hash text not null unique,
       hint text not null, created_by text not null, created_at integer not null, last_used_at integer,
       last_seen_info text, revoked_at integer, catalog text, catalog_at integer)`,
  ],
  ops: {
    /** Hashing happens in the Worker; the room only stores. */
    create(room: RoomContext, a: { id: string; name: string; hash: string; hint: string; createdBy: string }) {
      room.sql.exec("insert into device_tokens (id, name, token_hash, hint, created_by, created_at) values (?, ?, ?, ?, ?, ?)", a.id, a.name, a.hash, a.hint, a.createdBy, room.now());
      return toToken(room.sql.exec<Row>(`select ${COLS} from device_tokens where id = ?`, a.id).toArray()[0]);
    },
    list(room: RoomContext) {
      return room.sql.exec<Row>(`select ${COLS} from device_tokens order by created_at desc`).toArray().map(toToken);
    },
    revoke(room: RoomContext, a: { id: string }) {
      return room.sql.exec<{ id: string }>("update device_tokens set revoked_at = ? where id = ? and revoked_at is null returning id", room.now(), a.id).toArray().length > 0;
    },
    /** The active token with this hash, refreshing last_used_at at most every few seconds. */
    verify(room: RoomContext, a: { hash: string; seenInfo?: Record<string, unknown> }) {
      const row = room.sql.exec<Row>(`select ${COLS} from device_tokens where token_hash = ? and revoked_at is null`, a.hash).toArray()[0];
      if (!row) return null;
      const now = room.now();
      if (a.seenInfo || row.last_used_at == null || row.last_used_at < now - LAST_USED_RESOLUTION_MS) {
        room.sql.exec("update device_tokens set last_used_at = ?, last_seen_info = coalesce(?, last_seen_info) where id = ?", now, a.seenInfo ? JSON.stringify(a.seenInfo) : null, row.id);
      }
      return toToken(row);
    },
    /** Rows copied from Postgres (worker/scripts/migrate-from-neon.mjs), which stays the source until the cutover, so
     *  a row already here is overwritten. Ids and hashes are kept, so tokens keep working. */
    importRows(room: RoomContext, a: { rows: Record<string, string | number | null>[] }) {
      for (const r of a.rows) room.sql.exec(
        `insert into device_tokens (id, name, token_hash, hint, created_by, created_at, last_used_at, last_seen_info, revoked_at, catalog, catalog_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict (id) do update set name = excluded.name, last_used_at = excluded.last_used_at,
           last_seen_info = excluded.last_seen_info, revoked_at = excluded.revoked_at, catalog = excluded.catalog, catalog_at = excluded.catalog_at`,
        r.id, r.name, r.token_hash, r.hint, r.created_by, r.created_at, r.last_used_at, r.last_seen_info, r.revoked_at, r.catalog, r.catalog_at,
      );
      return room.sql.exec<{ n: number }>("select count(*) as n from device_tokens").toArray()[0].n;
    },
    /** When any active token was last used: the bridge counts as online if this is recent. */
    lastActivity(room: RoomContext) {
      return iso(room.sql.exec<{ at: number | null }>("select max(last_used_at) as at from device_tokens where revoked_at is null").toArray()[0]?.at ?? null);
    },
  },
  routes: [
    { method: "GET", path: "/api/tokens", auth: "session", handler: async ctx => json({ tokens: await ctx.room("tokens", "list") }) },
    {
      method: "POST", path: "/api/tokens", auth: "session",
      async handler(ctx) {
        const parsed = z.object({ name: z.string().trim().min(1).max(60) }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "name is required (1–60 chars)");
        const token = randomId(TOKEN_PREFIX, 32);
        const record = await ctx.room("tokens", "create", {
          id: randomId("dt_", 9), name: parsed.data.name, hash: await hashToken(token),
          hint: token.slice(TOKEN_PREFIX.length, TOKEN_PREFIX.length + 4), createdBy: ctx.caller!.login,
        });
        // The plaintext is in this response only; it is never stored.
        return json({ token, record }, 201);
      },
    },
    {
      method: "DELETE", path: "/api/tokens/:id", auth: "session",
      async handler(ctx) {
        return (await ctx.room<boolean>("tokens", "revoke", { id: ctx.params.id })) ? new Response(null, { status: 204 }) : error(404, "not found or already revoked");
      },
    },
  ],
};

export const isWellFormedToken = (token: string) => TOKEN_RE.test(token);
