import type { TestRoom } from "./room";

// Shortcuts for the Worker API tests (tests/worker-api-*.test.ts) on top of testRoom().

export const PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Json = any;

/** A request as the signed-in browser (or the bridge, with `bearer`; or nobody, with `bearer: ""`),
 * with a JSON body; returns the status and parsed body. */
export async function call(t: TestRoom, method: string, path: string, body?: unknown, init: { bearer?: string; headers?: Record<string, string> } = {}) {
  const res = await t.fetch(path, {
    method,
    ...(init.bearer !== undefined ? { bearer: init.bearer } : { as: "session" as const }),
    headers: init.headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Json, headers: res.headers };
}

/** A device token for a bridge: its plaintext and id. */
export async function bridgeToken(t: TestRoom, name = "Mac") {
  const { body } = await call(t, "POST", "/api/tokens", { name });
  return { token: body.token as string, id: body.record.id as string };
}

/** Moves a job's updated_at back, as if its bridge had gone quiet. */
export function age(t: TestRoom, id: string, ms: number) {
  t.room.sql.exec("update jobs set updated_at = updated_at - ? where id = ?", ms, id);
}
