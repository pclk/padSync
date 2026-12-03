import { DurableObject } from "cloudflare:workers";
import { AREAS } from "./api/areas";
import { sweepPdfs } from "./api/files";
import { handleApi } from "./api/router";
import type { Env, RoomContext } from "./api/types";
import { offeredTicket, PROTOCOL, sessionHeader, tokenLogin } from "./auth";
import { parseImport, parseSnapshot, parseSync, SyncStore, type Broadcast, type Sql, type SyncBody } from "./core";

// padSync's sync server. Each user's notes live in one Durable Object (SyncRoom) with its own SQLite
// database. Devices keep a WebSocket open to it: a push goes up the socket, and the rows it wrote go
// straight down every other socket, so nobody polls. POST /api/sync is the same exchange over HTTP,
// for a device without a socket (worker/src/api/account.ts passes it to the room's /sync).
//
// Wire messages, as JSON text:
//   client → room  {t: "sync", id, body}        body as POST /api/sync always took: {since, changes, events}
//   room → client  {t: "sync", id, ...result}   {changes, cursor, more}, or {error, status}
//   room → client  {t: "rows", from, to, changes}  everything in (from, to], after another device's push
//   room → bridge  {t: "jobs"}                  a job was queued (worker/src/api/jobs.ts wakeBridge)
//   client → room  {t: "ink", ...}              a stroke still being drawn; passed to the other devices
//   client → room  {t: "view", ...}             where the iPad is scrolled to, while it scrolls; passed on too
//   client → room  {t: "dialogue", ...}         dialogue mode's status and subtitle (src/lib/dialogue.ts); passed on too
//                                               as is and never stored (src/lib/live-ink.ts)
// "ping" is answered "pong" by the runtime without waking the room. Device sockets (/ws) and the Mac
// bridge's (/bridge) are told apart by their hibernation tags; a bridge socket can't sync.

export type { Env };
const PRODUCTION_ORIGIN = "https://p.siew.dev";
/** Hibernation tags: a device that syncs, or the Mac bridge waiting for jobs. */
const DEVICE = "device", BRIDGE = "bridge";
/** A live ink frame carries a few dozen points; anything bigger is not one. */
const MAX_INK_FRAME = 64 * 1024;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

function allowedOrigin(env: Env, origin: string | null) {
  // Native clients send no Origin. A page on any other site must not ride the user's ticket.
  if (!origin) return true;
  return [PRODUCTION_ORIGIN, ...(env.ALLOWED_ORIGINS ?? "").split(",").map(s => s.trim()).filter(Boolean)].includes(origin);
}

export default {
  async fetch(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/health") return json({ ok: true });
    // The app's API (worker/src/api), and the static frontend for everything else that isn't sync.
    if (url.pathname.startsWith("/api/")) return handleApi(req, env, exec);
    // AI import (and the prompt page before it) was removed; old links land in the library.
    if (url.pathname === "/import" || url.pathname === "/prompt") return Response.redirect(new URL("/", url).href, 307);
    const syncPaths = ["/ws", "/bridge", "/admin/import", "/admin/verify", "/admin/op", "/admin/object"];
    if (env.ASSETS && !syncPaths.includes(url.pathname)) return env.ASSETS.fetch(req);
    if (!allowedOrigin(env, req.headers.get("origin"))) return json({ error: "origin not allowed" }, 403);

    const allowed = env.ALLOWED_GITHUB_LOGIN ?? "pclk";
    const upgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket";
    const ticket = offeredTicket(req.headers.get("sec-websocket-protocol"));
    const login = upgrade
      ? await tokenLogin(ticket, url.pathname === "/bridge" ? "bridge" : "ticket", env.SYNC_SECRET, allowed)
      : await tokenLogin(sessionHeader(req.headers.get("authorization")), "session", env.SYNC_SECRET, allowed);
    if (!login) return json({ error: "unauthorized" }, 401);

    const route = `${req.method} ${url.pathname}`;
    // One R2 object, for migration scripts holding a server token (worker/scripts/migrate-pdfs.mjs).
    if (url.pathname === "/admin/object" && env.FILES && !upgrade) {
      const key = url.searchParams.get("key");
      if (!key?.startsWith("pdfs/")) return json({ error: "key must be under pdfs/" }, 400);
      if (req.method === "PUT") {
        const put = await env.FILES.put(key, req.body, { httpMetadata: { contentType: "application/pdf" }, customMetadata: { sha256: req.headers.get("x-sha256") ?? "" } });
        return json({ size: put?.size ?? 0 });
      }
      if (req.method === "GET" || req.method === "HEAD") {
        const obj = req.method === "GET" ? await env.FILES.get(key) : await env.FILES.head(key);
        if (!obj) return json({ error: "not found" }, 404);
        const headers = { "content-length": String(obj.size), "x-sha256": obj.customMetadata?.sha256 ?? "" };
        return new Response(req.method === "GET" ? (obj as R2ObjectBody).body : null, { headers });
      }
    }
    const known = upgrade ? url.pathname === "/ws" || url.pathname === "/bridge" : ["POST /admin/import", "GET /admin/verify", "POST /admin/op"].includes(route);
    if (!known) return json({ error: "not found" }, 404);
    // One room per user, placed in Asia-Pacific when it is first created (the devices are in Singapore).
    const room = env.SYNC.get(env.SYNC.idFromName(login), { locationHint: "apac" });
    return room.fetch(req);
  },
} satisfies ExportedHandler<Env>;

export class SyncRoom extends DurableObject<Env> {
  private store: SyncStore;
  private api: RoomContext;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const sql = ctx.storage.sql as unknown as Sql;
    const transaction = <T>(fn: () => T) => ctx.storage.transactionSync(fn);
    this.store = new SyncStore(sql, transaction);
    const send = (tag: string, frame: unknown) => {
      const text = JSON.stringify(frame);
      const sockets = ctx.getWebSockets(tag);
      for (const ws of sockets) {
        try { ws.send(text); } catch { /* it catches up when it reconnects */ }
      }
      return sockets.length;
    };
    this.api = { sql, transaction, env, now: () => Date.now(), sendDevices: f => send(DEVICE, f), sendBridges: f => send(BRIDGE, f) };
    for (const area of AREAS) for (const statement of area.schema ?? []) sql.exec(statement);
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** One API op (worker/src/api/areas.ts), called over RPC by the Worker's routes. */
  async op(area: string, name: string, args?: unknown): Promise<unknown> {
    const op = AREAS.find(a => a.name === area)?.ops?.[name];
    if (!op) throw new Error(`no op ${area}.${name}`);
    return op(this.api, args);
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      // Hibernation: the room can be evicted between messages while sockets stay open.
      this.ctx.acceptWebSocket(server, [url.pathname === "/bridge" ? BRIDGE : DEVICE]);
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": PROTOCOL } });
    }
    const body = await req.json().catch(() => null);
    switch (url.pathname) {
      case "/sync": {
        const parsed = parseSync(body);
        if (!parsed.success) return json({ error: parsed.error.issues.slice(0, 5) }, 400);
        const { result, broadcast } = this.store.sync(parsed.data);
        this.broadcast(broadcast);
        this.afterSync(parsed.data);
        return json(result);
      }
      // A device starting empty, or far behind, catches up from this (worker/src/api/account.ts).
      case "/snapshot": {
        const parsed = parseSnapshot(body);
        if (!parsed.success) return json({ error: parsed.error.issues.slice(0, 5) }, 400);
        return new Response(this.store.snapshot(parsed.data), { headers: { "content-type": "application/json", "Cache-Control": "no-store" } });
      }
      case "/admin/import": {
        const parsed = parseImport(body);
        if (!parsed.success) return json({ error: parsed.error.issues.slice(0, 5) }, 400);
        return json(this.store.importRows(parsed.data));
      }
      case "/admin/verify":
        return json(await this.store.verify());
      // Any area op, for scripts holding a server token (worker/scripts/migrate-from-neon.mjs).
      case "/admin/op": {
        const { area, op, args } = (body ?? {}) as { area?: string; op?: string; args?: unknown };
        if (!area || !op) return json({ error: "area and op are required" }, 400);
        try { return json(await this.op(area, op, args)); } catch (e) { return json({ error: (e as Error).message }, 400); }
      }
    }
    return json({ error: "not found" }, 404);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string" || this.ctx.getTags(ws).includes(BRIDGE)) return;
    let msg: { t?: unknown; id?: unknown; body?: unknown };
    try { msg = JSON.parse(message); } catch { return ws.send(JSON.stringify({ t: "error", error: "bad json" })); }
    if (msg.t === "ink" || msg.t === "view" || msg.t === "dialogue" || msg.t === "cards") {
      if (message.length <= MAX_INK_FRAME) this.relay(message, ws);
      return;
    }
    if (msg.t !== "sync") return;
    const parsed = parseSync(msg.body);
    if (!parsed.success) return ws.send(JSON.stringify({ t: "sync", id: msg.id, status: 400, error: parsed.error.issues.slice(0, 5) }));
    const { result, broadcast } = this.store.sync(parsed.data);
    // The reply goes first: the pusher must see its own cursor move before anything after it.
    // `now` lets each device line its clock up with the room's, to time live frames between devices.
    ws.send(JSON.stringify({ t: "sync", id: msg.id, ...result, now: Date.now() }));
    this.broadcast(broadcast, ws);
    this.afterSync(parsed.data);
  }

  /** A notebook tombstone frees its stored PDF; the sweep removes it after the reply. */
  private afterSync(body: SyncBody) {
    const bucket = this.env.FILES;
    if (!bucket || !body.changes.some(c => c.kind === "notebook" && c.deleted === 1)) return;
    this.ctx.waitUntil(sweepPdfs(bucket, (op, args) => this.op("files", op, args) as never).catch(e => console.warn("PDF sweep failed", e)));
  }

  webSocketClose(ws: WebSocket, code: number) {
    try { ws.close(code === 1005 ? 1000 : code); } catch { /* already closed */ }
  }

  /** A frame for every other device, as it came: live ink is only drawn, never stored. */
  private relay(frame: string, from: WebSocket) {
    for (const ws of this.ctx.getWebSockets(DEVICE)) {
      if (ws === from) continue;
      try { ws.send(frame); } catch { /* a closing socket misses a preview, not a stroke */ }
    }
  }

  private broadcast(b: Broadcast | null, except?: WebSocket) {
    if (!b) return;
    const frame = JSON.stringify({ t: "rows", ...b });
    for (const ws of this.ctx.getWebSockets(DEVICE)) {
      if (ws === except) continue;
      try { ws.send(frame); } catch { /* a closing socket catches up when it reconnects */ }
    }
  }
}
