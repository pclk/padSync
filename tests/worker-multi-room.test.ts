import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createSession, handleApi } from "../worker/src/api/router";
import type { Env } from "../worker/src/api/types";
import { makeToken } from "../worker/src/auth";
import { DEVICE, handleWorkerRequest } from "../worker/src/room";
import { testRoom, type TestResponse, type TestRoom } from "./helpers/room";

function multiRoomCluster(testMultiRoom: boolean) {
  const rooms = new Map<string, TestRoom>();
  const objects = new Map<string, { bytes: Uint8Array; httpEtag: string; contentType: string }>();
  const uploads = new Map<string, { key: string; parts: Map<number, { bytes: Uint8Array; etag: string }> }>();
  const pending: Promise<unknown>[] = [];
  const exec = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
  let uploadSeq = 0;

  const bucket = {
    async createMultipartUpload(key: string) {
      const uploadId = `u-${++uploadSeq}`;
      uploads.set(uploadId, { key, parts: new Map() });
      return {
        uploadId,
        async abort() { uploads.delete(uploadId); },
      };
    },
    resumeMultipartUpload(key: string, uploadId: string) {
      return {
        async uploadPart(partNumber: number, data: ArrayBuffer | Uint8Array) {
          const u = uploads.get(uploadId);
          if (!u || u.key !== key) throw new Error("missing upload");
          const bytes = data instanceof Uint8Array ? data.slice() : new Uint8Array(data.slice(0));
          const etag = `etag-${partNumber}-${bytes.byteLength}`;
          u.parts.set(partNumber, { bytes, etag });
          return { partNumber, etag };
        },
        async complete(parts: { partNumber: number; etag: string }[]) {
          const u = uploads.get(uploadId);
          if (!u || u.key !== key) throw new Error("missing upload");
          const ordered = parts.map((p) => u.parts.get(p.partNumber)!.bytes);
          const total = ordered.reduce((n, b) => n + b.byteLength, 0);
          const out = new Uint8Array(total);
          let off = 0;
          for (const b of ordered) { out.set(b, off); off += b.byteLength; }
          const httpEtag = `"obj-${total}"`;
          objects.set(key, { bytes: out, httpEtag, contentType: "application/pdf" });
          uploads.delete(uploadId);
          return { key, size: total, httpEtag };
        },
        async abort() { uploads.delete(uploadId); },
      };
    },
    async head(key: string) {
      const o = objects.get(key);
      return o ? { key, size: o.bytes.byteLength, httpEtag: o.httpEtag, customMetadata: {} } : null;
    },
    async get(key: string, opts?: { range?: { offset: number; length: number } }) {
      const o = objects.get(key);
      if (!o) return null;
      const slice = opts?.range && "offset" in opts.range ? o.bytes.slice(opts.range.offset, opts.range.offset + opts.range.length) : o.bytes;
      return {
        key,
        size: o.bytes.byteLength,
        httpEtag: o.httpEtag,
        body: slice,
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    },
    async delete(key: string) { objects.delete(key); },
  } as unknown as R2Bucket;

  const getRoom = (name: string) => {
    let r = rooms.get(name);
    if (!r) {
      r = testRoom(env);
      rooms.set(name, r);
    }
    return r;
  };

  const env = {
    SYNC_SECRET: "test-sync-secret",
    SESSION_SECRET: "test-session-secret",
    ALLOWED_GITHUB_LOGIN: "pclk",
    ALLOWED_ORIGINS: "http://localhost:3000",
    FILES: bucket,
    ...(testMultiRoom ? { TEST_MULTI_ROOM: "1" } : {}),
    SYNC: {
      idFromName: (name: string) => name,
      get: (name: string) => {
        const r = getRoom(name);
        return { op: r.op, fetch: (req: Request) => r.core.fetch(req) };
      },
    },
  } as unknown as Env;

  async function api(path: string, init: RequestInit & { login?: string; bearer?: string; testRoom?: string } = {}): Promise<TestResponse> {
    const headers = new Headers(init.headers);
    if (init.login) headers.set("cookie", `padsync_session=${await createSession(init.login, env)}`);
    if (init.bearer) headers.set("authorization", `Bearer ${init.bearer}`);
    if (init.testRoom) headers.set("x-padsync-test-room", init.testRoom);
    const url = new URL(path, "http://localhost:8787");
    return handleApi(new Request(url, { ...init, headers }), env, exec) as Promise<TestResponse>;
  }

  async function worker(path: string, init: RequestInit = {}) {
    return handleWorkerRequest(new Request(new URL(path, "http://localhost:8787"), init), env, exec);
  }

  return { env, api, worker, getRoom, rooms, objects };
}

const pdfBytes = (label: string) => Buffer.from(`%PDF-1.4\n% ${label}\n%%EOF\n`, "latin1");
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("multi-room test isolation", () => {
  it("isolates entities, sync-config, bridge jobs, and signed PDFs across test-* rooms", async () => {
    const c = multiRoomCluster(true);
    const t = Date.now();

    // Status marks test-* rooms as admin when TEST_MULTI_ROOM=1.
    const statusA = await (await c.api("/api/status", { login: "test-alpha" })).json();
    expect(statusA.authed).toBe(true);
    expect(statusA.admin).toBe(true);
    expect(statusA.login).toBe("test-alpha");

    // 1. Entities isolated between test-alpha and test-beta.
    const syncA = await c.api("/api/sync", {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        since: 0,
        events: [],
        changes: [{ id: "nb-alpha", kind: "notebook", notebookId: "nb-alpha", parentId: "", deleted: 0, hlc: `${t}-0001-a`, data: { title: "Alpha" } }],
      }),
    });
    expect(syncA.status).toBe(200);
    const pullB = await (await c.api("/api/sync", {
      method: "POST",
      login: "test-beta",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ since: 0, events: [], changes: [] }),
    })).json();
    expect(pullB.changes).toEqual([]);

    // 2. Sync config isolated between rooms.
    expect((await c.api("/api/sync-config", {
      method: "PUT",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ followMs: 33 }),
    })).status).toBe(200);
    const cfgA = await (await c.api("/api/sync-config", { login: "test-alpha" })).json();
    const cfgB = await (await c.api("/api/sync-config", { login: "test-beta" })).json();
    expect(cfgA.followMs).toBe(33);
    expect(cfgB.followMs).not.toBe(33);

    // 3. Bridge tokens and jobs isolated via x-padsync-test-room.
    const { token: tokA } = await (await c.api("/api/tokens", {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Bridge A" }),
    })).json();
    const { thread } = await (await c.api("/api/chat/threads", {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notebookId: "nb-alpha", agent: "claude", title: "Alpha thread" }),
    })).json();
    const { turn } = await (await c.api(`/api/chat/threads/${thread.id}/turns`, {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Hello alpha?", files: [], uploads: [] }),
    })).json();
    // Token A rejected in room B, succeeds in room A.
    expect((await c.api("/api/bridge/claim", {
      method: "POST",
      bearer: tokA,
      testRoom: "test-beta",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agents: ["claude"], features: ["chat"] }),
    })).status).toBe(401);
    const claimA = await (await c.api("/api/bridge/claim", {
      method: "POST",
      bearer: tokA,
      testRoom: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ agents: ["claude"], features: ["chat"] }),
    })).json();
    expect(claimA.job?.id).toBe(turn.jobId);

    // Bridge live ticket is scoped to test-alpha and accepted on /bridge WS auth.
    const liveA = await (await c.api("/api/bridge/live", {
      method: "POST",
      bearer: tokA,
      testRoom: "test-alpha",
    })).json();
    expect(liveA.room.ticket).toBeTruthy();

    // 4. Signed PDF upload/download binds room into HMAC and rejects cross-room tampering.
    const bytes = pdfBytes("alpha-secret");
    const created = await (await c.api("/api/pdfs", {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "create", notebookId: "nb-alpha", name: "a.pdf", size: bytes.length, pageCount: 1, sha256: sha256(bytes) }),
    })).json();
    const partUrl = new URL(created.urls[0]);
    expect(partUrl.searchParams.get("room")).toBe("test-alpha");

    // Tampering ?room=test-beta or stripping ?room= fails HMAC verification (403).
    const tampered = new URL(partUrl.href);
    tampered.searchParams.set("room", "test-beta");
    expect((await c.api(tampered.pathname + tampered.search, { method: "PUT", body: bytes })).status).toBe(403);
    const stripped = new URL(partUrl.href);
    stripped.searchParams.delete("room");
    expect((await c.api(stripped.pathname + stripped.search, { method: "PUT", body: bytes })).status).toBe(403);

    // Proper signed URL uploads & completes, invisible to test-beta.
    expect((await c.api(partUrl.pathname + partUrl.search, { method: "PUT", body: bytes })).status).toBe(200);
    expect((await c.api("/api/pdfs", {
      method: "POST",
      login: "test-alpha",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "complete", id: created.id }),
    })).status).toBe(200);
    expect((await c.api(`/api/pdfs?id=${created.id}`, { login: "test-beta" })).status).toBe(404);
    const dlA = await (await c.api(`/api/pdfs?id=${created.id}`, { login: "test-alpha" })).json();
    const dlUrl = new URL(dlA.url);
    expect(dlUrl.searchParams.get("room")).toBe("test-alpha");
    const dlBad = new URL(dlUrl.href);
    dlBad.searchParams.set("room", "test-beta");
    expect((await c.api(dlBad.pathname + dlBad.search)).status).toBe(403);
    expect((await c.api(dlUrl.pathname + dlUrl.search)).status).toBe(200);

    // 5. Localhost WebSocket origins allowed in test multi-room mode, pricing avoids network.
    const wsTicket = await makeToken({ ws: "test-alpha", exp: Date.now() + 60_000 }, c.env.SYNC_SECRET);
    const wsRes = await c.worker("/ws", {
      headers: { upgrade: "websocket", origin: "http://127.0.0.1:54321", "sec-websocket-protocol": `padsync.v1, ticket.${wsTicket}` },
    });
    expect(wsRes.status).not.toBe(403);
    const pricing = await (await c.api("/api/chat/pricing", { login: "test-alpha" })).json();
    expect(pricing.source).toBe("builtin");
  });

  it("snapshots and restores a room atomically, rebuilding FTS5 and closing sockets", async () => {
    const c = multiRoomCluster(true);
    const t = Date.now();
    const r = c.getRoom("test-snap");
    const ws = r.connect(DEVICE);

    await c.api("/api/sync", {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        since: 0,
        events: [],
        changes: [{ id: "nb-before", kind: "notebook", notebookId: "nb-before", parentId: "", deleted: 0, hlc: `${t}-0001-s`, data: { title: "Before" } }],
      }),
    });
    const { thread } = await (await c.api("/api/chat/threads", {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ notebookId: "nb-before", agent: "claude", title: "Searchable" }),
    })).json();
    await c.api(`/api/chat/threads/${thread.id}/turns`, {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "eigenvalue decomposition", files: [], uploads: [] }),
    });

    const snap = await (await c.api("/api/__test/snapshot", { login: "test-snap" })).json();
    expect(snap.tables.entities.rows.length).toBe(1);

    // Mutate after snapshot.
    await c.api("/api/sync", {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        since: 1,
        events: [],
        changes: [{ id: "nb-after", kind: "notebook", notebookId: "nb-after", parentId: "", deleted: 0, hlc: `${t + 10}-0001-s`, data: { title: "After" } }],
      }),
    });
    await c.api(`/api/chat/threads/${thread.id}/turns`, {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "unwanted extra turn", files: [], uploads: [] }),
    });

    const restored = await (await c.api("/api/__test/restore", {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(snap),
    })).json();
    expect(restored.ok).toBe(true);
    expect(ws.closed).toBe(1012);

    const pulled = await (await c.api("/api/sync", {
      method: "POST",
      login: "test-snap",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ since: 0, events: [], changes: [] }),
    })).json();
    expect(pulled.changes.map((x: { id: string }) => x.id)).toEqual(["nb-before"]);
    expect(pulled.head).toBe(1);

    // FTS5 index still matches the restored turn and dropped the unwanted one.
    const hitBefore = await (await c.api("/api/chat/threads?q=eigenvalue", { login: "test-snap" })).json();
    const hitAfter = await (await c.api("/api/chat/threads?q=unwanted", { login: "test-snap" })).json();
    expect(hitBefore.threads.length).toBe(1);
    expect(hitAfter.threads.length).toBe(0);
  });

  it("rejects test-* rooms, ignores test headers, disables /api/__test/*, and blocks localhost origins when TEST_MULTI_ROOM is unset", async () => {
    const c = multiRoomCluster(false);

    // test-* cookies are rejected by session auth and show unauthed on /api/status.
    expect((await c.api("/api/prefs", { login: "test-alpha" })).status).toBe(401);
    const status = await (await c.api("/api/status", { login: "test-alpha" })).json();
    expect(status.authed).toBe(false);
    expect(status.admin).toBe(false);

    // x-padsync-test-room is ignored: a token created for pclk still resolves against pclk's room.
    const { token } = await (await c.api("/api/tokens", {
      method: "POST",
      login: "pclk",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Real bridge" }),
    })).json();
    expect((await c.api("/api/bridge/whoami", { bearer: token, testRoom: "test-alpha" })).status).toBe(200);
    expect(c.rooms.has("test-alpha")).toBe(false);

    // /api/__test/* returns 404 even for pclk.
    expect((await c.api("/api/__test/snapshot", { login: "pclk" })).status).toBe(404);
    expect((await c.api("/api/__test/restore", { method: "POST", login: "pclk", headers: { "content-type": "application/json" }, body: JSON.stringify({ tables: {} }) })).status).toBe(404);
    // And directly on RoomCore.
    expect((await c.getRoom("pclk").core.fetch(new Request("https://room/__test/snapshot"))).status).toBe(404);

    // Localhost WebSocket origins outside ALLOWED_ORIGINS are refused.
    const wsTicket = await makeToken({ ws: "pclk", exp: Date.now() + 60_000 }, c.env.SYNC_SECRET);
    const wsRes = await c.worker("/ws", {
      headers: { upgrade: "websocket", origin: "http://127.0.0.1:54321", "sec-websocket-protocol": `padsync.v1, ticket.${wsTicket}` },
    });
    expect(wsRes.status).toBe(403);
    const testTicket = await makeToken({ ws: "test-alpha", exp: Date.now() + 60_000 }, c.env.SYNC_SECRET);
    const wsTestRes = await c.worker("/ws", {
      headers: { upgrade: "websocket", origin: "http://localhost:3000", "sec-websocket-protocol": `padsync.v1, ticket.${testTicket}` },
    });
    expect(wsTestRes.status).toBe(401);
  });
});
