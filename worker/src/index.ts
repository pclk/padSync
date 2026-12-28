import { DurableObject } from "cloudflare:workers";
import type { Env } from "./api/types";
import { waitingTools } from "./api/course-tools";
import { pendingCourses } from "./api/jobs";
import { MAC, PAD, nearbyRole, notifyNearby } from "./nearby";
import { PROTOCOL } from "./auth";
import { BRIDGE, DEVICE, handleWorkerRequest, RoomCore, SESSION_HEADER, sessionTag } from "./room";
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
//   bridge → room  {t: "page_callout", ...}     a card over the student's open page (bridge/harness.ts); passed on too
//                                               as is and never stored (src/lib/live-ink.ts)
// "ping" is answered "pong" by the runtime without waking the room. Device sockets (/ws) and the Mac
// bridge's (/bridge) are told apart by their hibernation tags; a bridge socket can't sync.

export type { Env };

export default {
  fetch: (req: Request, env: Env, exec: ExecutionContext) => handleWorkerRequest(req, env, exec),
} satisfies ExportedHandler<Env>;

/** The Durable Object: the Cloudflare runtime around RoomCore (worker/src/room.ts), which holds the logic. */
export class SyncRoom extends DurableObject<Env> {
  private core: RoomCore<WebSocket>;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const refreshNearby = () => this.refreshNearby(true);
    this.core = new RoomCore<WebSocket>({
      sql: ctx.storage.sql as never,
      transaction: fn => ctx.storage.transactionSync(fn),
      env,
      now: () => Date.now(),
      waitUntil: p => ctx.waitUntil(p),
      send(tag, text, except) {
        const sockets = ctx.getWebSockets(tag);
        let n = 0;
        for (const ws of sockets) {
          if (ws === except) continue;
          try { ws.send(text); n++; } catch { /* it catches up when it reconnects */ }
        }
        return n;
      },
      tags: ws => ctx.getTags(ws),
      close(tag, code, reason) {
        const sockets = ctx.getWebSockets(tag);
        for (const ws of sockets) { try { ws.close(code, reason); } catch { /* already closed */ } }
        if (sockets.length) refreshNearby();
        return sockets.length;
      },
    });
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** One API op (worker/src/api/areas.ts), called over RPC by the Worker's routes. */
  async op(area: string, name: string, args?: unknown): Promise<unknown> {
    return this.core.op(area, name, args);
  }

  async fetch(req: Request): Promise<Response> {
    if (req.headers.get("upgrade")?.toLowerCase() === "websocket") {
      const [client, server] = Object.values(new WebSocketPair());
      // Hibernation: the room can be evicted between messages while sockets stay open.
      // A native session's socket also carries its session (set by the front door), so a sign-out closes it.
      const sid = req.headers.get(SESSION_HEADER);
      const role = nearbyRole(req);
      const tag = new URL(req.url).pathname === "/bridge" ? BRIDGE : DEVICE;
      this.ctx.acceptWebSocket(server, [tag, ...(sid ? [sessionTag(sid)] : []), ...(role ? [role] : [])]);
      if (tag === DEVICE) this.refreshNearby(!!role);
      // A request may have arrived while the desktop or its bridge was asleep.
      for (const target of new Set([...pendingCourses(this.core.api), ...waitingTools(this.core.api)].map(r => r.target))) {
        if (tag === DEVICE) server.send(JSON.stringify({ t: "job", courseRequest: target }));
        else if (target === "mac") server.send(JSON.stringify({ t: "course" }));
      }
      return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": PROTOCOL } });
    }
    return this.core.fetch(req);
  }

  webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    this.core.webSocketMessage(ws, message);
  }

  private refreshNearby(pairChanged: boolean, closed?: WebSocket) {
    const active = (tag: string) => this.ctx.getWebSockets(tag).filter(s => s !== closed && s.readyState === WebSocket.OPEN);
    notifyNearby(active(PAD), active(MAC), active(DEVICE).length, pairChanged);
  }

  webSocketClose(ws: WebSocket, code: number) {
    const tags = this.ctx.getTags(ws);
    if (tags.includes(DEVICE)) this.refreshNearby(tags.includes(MAC) || tags.includes(PAD), ws);
    try { ws.close(code === 1005 ? 1000 : code); } catch { /* already closed */ }
  }
}
