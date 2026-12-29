import type { Sql } from "../core";

// The shape every API area (worker/src/api/<area>.ts) is written against. An area brings its tables
// (`schema`), the operations that run inside the user's room against them (`ops`), and its HTTP routes
// (`routes`); worker/src/api/areas.ts lists the areas. A route runs in the Worker, checks the caller,
// and calls into the room with `ctx.room(area, op, args)`; the op runs there, one at a time, so a
// read-then-write in one op needs no lock.

export interface Env {
  SYNC: DurableObjectNamespace<import("../index").SyncRoom>;
  SYNC_SECRET: string;
  /** Signs the session cookie (padsync_session) once the Worker serves p.siew.dev. */
  SESSION_SECRET?: string;
  ALLOWED_GITHUB_LOGIN?: string;
  ALLOWED_ORIGINS?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
  /** The Canvas check (/api/canvas/status). */
  CANVAS_TOKEN?: string;
  CANVAS_TOKEN_EXPIRES?: string;
  CANVAS_BASE_URL?: string;
  /** PDFs and uploaded file parts (worker/src/api/files.ts). */
  FILES?: R2Bucket;
  /** The static frontend (`npm run build` at the repo root: out/). */
  ASSETS?: Fetcher;
  /** Test-only flag ("1"): enables isolated test-* rooms, localhost WS origins, and /api/__test/*. Never set in cloudflare.config.ts. */
  TEST_MULTI_ROOM?: string;
}

/** What an op gets: the room's database and its sockets. */
export interface RoomContext {
  sql: Sql;
  /** Runs `fn` in one SQLite transaction. */
  transaction<T>(fn: () => T): T;
  /** Sends a frame to every device socket (they sync); returns how many got it. */
  sendDevices(frame: unknown): number;
  /** Sends a frame to the Mac bridge's sockets; returns how many got it. */
  sendBridges(frame: unknown): number;
  /** Closes the sockets a native session opened (it was revoked); returns how many. */
  closeSession(sessionId: string): number;
  env: Env;
  now(): number;
}

// Ops take and return structured-clonable values (they cross the Worker → room RPC boundary).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RoomOp = (room: RoomContext, args: any) => unknown;

/** Who is calling. A device token is the Mac bridge: it may only use /api/bridge/*. */
export type Caller =
  // A browser's cookie, or the native app's `Session-Token` (worker/src/api/native-auth.ts), which
  // also names its session.
  | { kind: "session"; login: string; transport?: "cookie" | "native"; sessionId?: string; sessionExpiresAt?: number }
  | { kind: "device"; login: string; deviceId: string; deviceName: string };

export interface ApiContext {
  req: Request;
  url: URL;
  /** `:name` segments of the route's path. */
  params: Record<string, string>;
  env: Env;
  /** Null only on routes with auth "none" or "optional". */
  caller: Caller | null;
  /** Runs `area.ops[op](args)` inside the user's room and returns its result. */
  room<T = unknown>(area: string, op: string, args?: unknown): Promise<T>;
  /** Work to finish after the response (like Next's after()). */
  waitUntil(p: Promise<unknown>): void;
}

export interface Route {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Like "/api/jobs/:id/cancel". */
  path: string;
  /** "session": signed-in browser or iPad; "device": the bridge's bearer token; "optional": either or nobody. */
  auth: "session" | "device" | "none" | "optional";
  handler(ctx: ApiContext): Response | Promise<Response>;
}

export interface Area {
  name: string;
  /**
   * The area's tables and indexes as of schema v1 (`create … if not exists`, DDL only). Live rooms
   * already have them: change a table with a new step in worker/src/schema.ts MIGRATIONS.
   */
  schema?: string[];
  /** Retention work (deletes, expiries), run every few hours by worker/src/schema.ts runHousekeeping. */
  housekeeping?(room: RoomContext): void;
  ops?: Record<string, RoomOp>;
  routes?: Route[];
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
export const error = (status: number, message: string) => json({ error: message }, status);

/** The bytes of a base64 string; throws on anything else. */
export const fromBase64 = (s: string) => {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};
