import { DatabaseSync } from "node:sqlite";
import { createSession, handleApi } from "../../worker/src/api/router";
import type { Env, RoomContext } from "../../worker/src/api/types";
import type { Sql, SqlValue } from "../../worker/src/core";
import { BRIDGE, DEVICE, handleWorkerRequest, RoomCore } from "../../worker/src/room";

// The Worker in-process: the production room (worker/src/room.ts RoomCore: schema, ops, sync paths,
// sockets, the PDF sweep after a sync, housekeeping) and the production front door
// (handleWorkerRequest), with the room's SQLite on node:sqlite and its RPC replaced by a direct
// call. Ops get structured-cloned arguments and results, as over RPC.

/** A connected socket: what the room sent it, as parsed frames. */
export interface TestSocket { tag: string; frames: unknown[]; send(text: string): void; extraTags?: string[]; closed?: number }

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
  /** The production room itself. */
  core: RoomCore<TestSocket>;
  /** The node:sqlite database under the room, for counting statements and the like. */
  db: DatabaseSync;
  /** A request through the Worker's own fetch handler (health, redirects, origins, /ws, /admin). */
  worker(path: string, init?: RequestInit): Promise<TestResponse>;
  /** Opens a device (or bridge) socket to the room. */
  connect(tag?: typeof DEVICE | typeof BRIDGE, extraTags?: string[]): TestSocket;
  /** A text frame from a socket, as the runtime hands it to the room. */
  message(ws: TestSocket, text: string): void;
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
  const pending: Promise<unknown>[] = [];
  const sockets: TestSocket[] = [];
  const transaction = <T>(fn: () => T): T => {
    db.exec("savepoint t");
    try { const out = fn(); db.exec("release t"); return out; } catch (e) { db.exec("rollback to t"); db.exec("release t"); throw e; }
  };
  const core = new RoomCore<TestSocket>({
    sql, transaction, env,
    now: () => now ?? Date.now(),
    waitUntil: p => void pending.push(p),
    send(tag, text, except) {
      (tag === BRIDGE ? sent.bridges : sent.devices).push(JSON.parse(text));
      const to = sockets.filter(ws => ws.tag === tag && ws !== except);
      for (const ws of to) ws.send(text);
      return Math.max(1, to.length);
    },
    tags: ws => [ws.tag, ...(ws.extraTags ?? [])],
    close(tag, code) {
      const hit = sockets.filter(ws => ws.tag === tag || ws.extraTags?.includes(tag));
      for (const ws of hit) { ws.closed = code; sockets.splice(sockets.indexOf(ws), 1); }
      return hit.length;
    },
  });
  const room = core.api;
  const op = async (area: string, name: string, args?: unknown) => structuredClone(await core.op(area, name, structuredClone(args)));
  (env as { SYNC: unknown }).SYNC = { idFromName: (n: string) => n, get: () => ({ op, fetch: (req: Request) => core.fetch(req) }) };
  const exec = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  return {
    env, room, sent, pending, core, db,
    op: op as TestRoom["op"],
    setNow: ms => { now = ms; },
    worker: (path, init) => handleWorkerRequest(new Request(new URL(path, "https://p.siew.dev"), init), env, exec),
    connect(tag = DEVICE, extraTags?: string[]) {
      const ws: TestSocket = { tag, extraTags, frames: [], send(text) { this.frames.push(JSON.parse(text)); } };
      sockets.push(ws);
      return ws;
    },
    message: (ws, text) => core.webSocketMessage(ws, text),
    async fetch(path, init = {}) {
      const headers = new Headers(init.headers);
      if (init.as === "session") headers.set("cookie", `padsync_session=${await createSession("pclk", env)}`);
      if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
      const req = new Request(new URL(path, "https://p.siew.dev"), { ...init, headers });
      return handleApi(req, env, exec);
    },
  };
}
