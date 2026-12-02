import { DatabaseSync } from "node:sqlite";
import { AREAS } from "../../worker/src/api/areas";
import { createSession, handleApi } from "../../worker/src/api/router";
import type { Env, RoomContext } from "../../worker/src/api/types";
import { parseSnapshot, parseSync, SyncStore, type Sql, type SqlValue } from "../../worker/src/core";

// The Worker's API in-process: the real router and areas, with the room's SQLite on node:sqlite and
// its RPC replaced by a direct call. Ops get structured-cloned arguments and results, as over RPC.

/** A Response whose json() is loosely typed (the Workers types make it unknown), for brief assertions. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TestResponse = Omit<Response, "json"> & { json<T = any>(): Promise<T> };

export interface TestRoom {
  env: Env;
  room: RoomContext;
  /** Frames sent to device and bridge sockets. */
  sent: { devices: unknown[]; bridges: unknown[] };
  /** Background work routes queued with ctx.waitUntil. */
  pending: Promise<unknown>[];
  /** A request through handleApi; `as: "session"` adds a valid session cookie. */
  fetch(path: string, init?: RequestInit & { as?: "session" | "none"; bearer?: string }): Promise<TestResponse>;
  /** Calls one op directly, as a route's ctx.room does. */
  op<T = unknown>(area: string, name: string, args?: unknown): Promise<T>;
  /** Moves the room's clock (ops read room.now()). */
  setNow(ms: number): void;
}

export function testRoom(envOverrides: Partial<Env> = {}): TestRoom {
  const db = new DatabaseSync(":memory:");
  const sql: Sql = {
    exec<T>(query: string, ...binds: SqlValue[]) {
      const stmt = db.prepare(query);
      const rows = stmt.columns().length ? (stmt.all(...binds) as T[]) : (stmt.run(...binds), [] as T[]);
      return { toArray: () => rows.map(r => ({ ...r })) as T[] };
    },
  };
  let now: number | undefined;
  const sent = { devices: [] as unknown[], bridges: [] as unknown[] };
  const env = { SYNC_SECRET: "test-sync-secret", SESSION_SECRET: "test-session-secret", ALLOWED_GITHUB_LOGIN: "pclk", ...envOverrides } as Env;
  const room: RoomContext = {
    sql, env,
    transaction<T>(fn: () => T): T {
      db.exec("savepoint t");
      try { const out = fn(); db.exec("release t"); return out; } catch (e) { db.exec("rollback to t"); db.exec("release t"); throw e; }
    },
    sendDevices: f => (sent.devices.push(f), 1),
    sendBridges: f => (sent.bridges.push(f), 1),
    now: () => now ?? Date.now(),
  };
  for (const area of AREAS) for (const s of area.schema ?? []) sql.exec(s);
  const op = async (area: string, name: string, args?: unknown) => {
    const fn = AREAS.find(a => a.name === area)?.ops?.[name];
    if (!fn) throw new Error(`no op ${area}.${name}`);
    return structuredClone(await fn(room, structuredClone(args)));
  };
  // The room's own HTTP paths, as far as the API uses them (worker/src/index.ts SyncRoom.fetch).
  const store = new SyncStore(sql, room.transaction);
  const roomFetch = async (req: Request) => {
    const path = new URL(req.url).pathname;
    if (path === "/snapshot") {
      const parsed = parseSnapshot(await req.json().catch(() => null));
      if (!parsed.success) return Response.json({ error: parsed.error.issues.slice(0, 5) }, { status: 400 });
      return new Response(store.snapshot(parsed.data), { headers: { "content-type": "application/json" } });
    }
    if (path !== "/sync") return Response.json({ error: "not found" }, { status: 404 });
    const parsed = parseSync(await req.json().catch(() => null));
    if (!parsed.success) return Response.json({ error: parsed.error.issues.slice(0, 5) }, { status: 400 });
    const { result, broadcast } = store.sync(parsed.data);
    if (broadcast) room.sendDevices({ t: "rows", ...broadcast });
    return Response.json(result);
  };
  (env as { SYNC: unknown }).SYNC = { idFromName: (n: string) => n, get: () => ({ op, fetch: roomFetch }) };
  const pending: Promise<unknown>[] = [];
  return {
    env, room, sent, pending,
    op: op as TestRoom["op"],
    setNow: ms => { now = ms; },
    async fetch(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.as === "session") headers.set("cookie", `padsync_session=${await createSession("pclk", env)}`);
      if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
      const req = new Request(new URL(path, "https://p.siew.dev"), { ...init, headers });
      return handleApi(req, env, { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
    },
  };
}
