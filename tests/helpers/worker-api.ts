// The Worker's API in-process (tests/helpers/room.ts), for tests of the app and the bridge, which
// are typed against the DOM rather than the Workers runtime. The import path is a variable so tsc
// doesn't follow it into worker/ under this tsconfig; vitest loads it as usual.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;
type SqlValue = string | number | null;

export interface WorkerApi {
  /** A request through the Worker's router; `as: "session"` adds the signed-in user's cookie. */
  fetch(path: string, init?: RequestInit & { as?: "session" | "none"; bearer?: string }): Promise<Response>;
  /** As the signed-in user (or the bridge, with `bearer`), with a JSON body; the status and parsed body. */
  call(method: string, path: string, body?: unknown, init?: { bearer?: string; headers?: Record<string, string> }): Promise<{ status: number; body: Json; headers: Headers }>;
  /** A device token for a bridge. */
  token(name?: string): Promise<{ token: string; id: string }>;
  /** The room's SQLite, for arranging state a test needs. */
  sql<T = Record<string, SqlValue>>(query: string, ...binds: SqlValue[]): T[];
  /** Frames the room sent to bridge and device sockets. */
  sent: { devices: unknown[]; bridges: unknown[] };
}

export async function workerApi(env: Record<string, unknown> = {}): Promise<WorkerApi> {
  const roomPath = "./room";
  const apiPath = "./room-api";
  const [{ testRoom }, { call, bridgeToken }] = await Promise.all([import(/* @vite-ignore */ roomPath), import(/* @vite-ignore */ apiPath)]);
  const t = testRoom(env);
  return {
    fetch: (path, init) => t.fetch(path, init),
    call: (method, path, body, init) => call(t, method, path, body, init),
    token: (name) => bridgeToken(t, name),
    sql: (query, ...binds) => t.room.sql.exec(query, ...binds).toArray(),
    sent: t.sent,
  };
}

export const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
