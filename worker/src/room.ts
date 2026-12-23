import { AREAS } from "./api/areas";
import { sweepPdfs } from "./api/files";
import { handleApi } from "./api/router";
import type { Env, RoomContext } from "./api/types";
import { base64url, isTestMultiRoom, offeredTicket, sessionHeader, ticketSession, tokenLogin } from "./auth";
import { parseImport, parseSnapshot, parseSync, SyncStore, type Broadcast, type Sql, type SqlValue, type SyncBody } from "./core";
import { ensureRoomSchema, HOUSEKEEPING_INTERVAL_MS, lastHousekeeping, runHousekeeping } from "./schema";

// The sync room and the Worker's front door without the Cloudflare runtime: worker/src/index.ts
// wraps them in a Durable Object and a fetch handler, and tests/helpers/room.ts runs the very same
// code on node:sqlite. See index.ts for the wire messages.

const PRODUCTION_ORIGIN = "https://p.siew.dev";
/** Set by the front door on a /ws upgrade from a native session (never trusted from the client). */
export const SESSION_HEADER = "x-padsync-session";
/** Hibernation tags: a device that syncs, or the Mac bridge waiting for jobs. */
export const DEVICE = "device", BRIDGE = "bridge";
/** A live ink frame carries a few dozen points; anything bigger is not one. */
export const MAX_INK_FRAME = 64 * 1024;

/** Fast prefix check for canonical ephemeral frames: avoids JSON.parse on 60Hz live ink/view relays. */
const EPHEMERAL_PREFIX = /^\{"t":"(?:ink|view|dialogue|cards|page_callout)"[,}]/;
const CALLOUT_PREFIX = /^\{"t":"page_callout"[,}]/;

/** A page callout frame: {t: "page_callout", …} as JSON (src/lib/page-taps.ts shows it). */
function isPageCallout(message: string) {
  if (message.charCodeAt(0) === 123 && message.charCodeAt(message.length - 1) === 125 && CALLOUT_PREFIX.test(message)) return true;
  try {
    const m = JSON.parse(message) as { t?: unknown };
    return !!m && typeof m === "object" && m.t === "page_callout";
  } catch {
    return false;
  }
}
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Lazy O(1) lookup table for area ops (built once per isolate). */
let opsByArea: Map<string, Record<string, (room: RoomContext, args?: never) => unknown>> | undefined;
function getOp(area: string, name: string) {
  if (!opsByArea) {
    opsByArea = new Map();
    for (const a of AREAS) if (a.ops) opsByArea.set(a.name, a.ops as Record<string, (room: RoomContext, args?: never) => unknown>);
  }
  return opsByArea.get(area)?.[name];
}

/** A socket as the room sees it: it can be sent text. */
export interface RoomSocket { send(text: string): void }

export interface RoomDeps<S extends RoomSocket = RoomSocket> {
  sql: Sql;
  transaction<T>(fn: () => T): T;
  env: Env;
  now(): number;
  waitUntil(p: Promise<unknown>): void;
  /** Sends text to every socket with this tag except `except`; returns how many were sent to. */
  send(tag: string, text: string, except?: S): number;
  /** A socket's hibernation tags. */
  tags(ws: S): string[];
  /** Closes every socket with this tag (a revoked native session's); returns how many. */
  close?(tag: string, code: number, reason: string): number;
}

/** The hibernation tag naming a native session's sockets (worker/src/api/native-auth.ts). */
export const sessionTag = (sessionId: string) => `sid:${sessionId}`;

export class RoomCore<S extends RoomSocket = RoomSocket> {
  store: SyncStore;
  readonly api: RoomContext;
  /** When housekeeping is next due (loaded from the room once, on the first request). */
  private housekeepingDue: number | null = null;

  constructor(private deps: RoomDeps<S>) {
    // A woken room that is up to date reads one row here; nothing else runs at startup.
    ensureRoomSchema(deps.sql, deps.transaction, undefined, deps.now());
    this.store = new SyncStore(deps.sql, deps.transaction, { now: deps.now });
    this.api = {
      sql: deps.sql, transaction: deps.transaction, env: deps.env, now: deps.now,
      sendDevices: f => deps.send(DEVICE, JSON.stringify(f)),
      sendBridges: f => deps.send(BRIDGE, JSON.stringify(f)),
      closeSession: sessionId => deps.close?.(sessionTag(sessionId), 4001, "signed out") ?? 0,
    };
  }

  /** One API op (worker/src/api/areas.ts), called over RPC by the Worker's routes. */
  async op(area: string, name: string, args?: unknown): Promise<unknown> {
    const op = getOp(area, name);
    if (!op) throw new Error(`no op ${area}.${name}`);
    try { return await op(this.api, args as never); } finally { this.maybeHousekeep(); }
  }

  /** The room's HTTP paths (WebSocket upgrades are the runtime's, in index.ts). */
  async fetch(req: Request): Promise<Response> {
    try { return await this.route(req); } finally { this.maybeHousekeep(); }
  }

  private async route(req: Request): Promise<Response> {
    const url = new URL(req.url);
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
      case "/__test/snapshot": {
        if (!isTestMultiRoom(this.deps.env)) return json({ error: "not found" }, 404);
        if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
        return json(this.exportSnapshot());
      }
      case "/__test/restore": {
        if (!isTestMultiRoom(this.deps.env)) return json({ error: "not found" }, 404);
        if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
        try {
          const result = this.restoreSnapshot(body);
          return json(result);
        } catch (e) {
          return json({ error: (e as Error).message }, 400);
        }
      }
    }
    return json({ error: "not found" }, 404);
  }

  private exportSnapshot() {
    const virtualNames = new Set(
      this.deps.sql.exec<{ name: string }>("select name from sqlite_master where type = 'table' and upper(sql) like 'CREATE VIRTUAL TABLE%'").toArray().map(r => r.name),
    );
    const isShadow = (n: string) => virtualNames.has(n) || [...virtualNames].some(v => n.startsWith(v + "_"));
    const allTables = this.deps.sql.exec<{ name: string }>("select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name").toArray();
    const tables: Record<string, { columns: string[]; rows: unknown[][] }> = {};
    for (const t of allTables) {
      if (isShadow(t.name)) continue;
      const qt = `"${t.name.replace(/"/g, '""')}"`;
      const cols = this.deps.sql.exec<{ name: string }>(`pragma table_info(${qt})`).toArray().map(c => c.name);
      const colList = t.name === "jobs" ? ["rowid", ...cols] : cols;
      const qc = colList.map(c => `"${c.replace(/"/g, '""')}"`).join(", ");
      const rows = this.deps.sql.exec<Record<string, SqlValue>>(`select ${qc} from ${qt}`).toArray().map(r => colList.map(c => encodeSqlValue(r[c])));
      tables[t.name] = { columns: colList, rows };
    }
    return { tables };
  }

  private restoreSnapshot(body: unknown) {
    if (!body || typeof body !== "object" || !("tables" in body) || !body.tables || typeof body.tables !== "object") {
      throw new Error("snapshot must include tables object");
    }
    const incoming = (body as { tables: Record<string, { columns?: unknown; rows?: unknown }> }).tables;
    const virtualNames = new Set(
      this.deps.sql.exec<{ name: string }>("select name from sqlite_master where type = 'table' and upper(sql) like 'CREATE VIRTUAL TABLE%'").toArray().map(r => r.name),
    );
    const isShadow = (n: string) => virtualNames.has(n) || [...virtualNames].some(v => n.startsWith(v + "_"));
    const currentTables = new Set(
      this.deps.sql.exec<{ name: string }>("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'").toArray()
        .map(r => r.name).filter(n => !isShadow(n)),
    );
    const triggers = this.deps.sql.exec<{ name: string; sql: string }>("select name, sql from sqlite_master where type = 'trigger' and sql is not null").toArray();
    let restoredRows = 0;
    this.deps.transaction(() => {
      for (const tr of triggers) this.deps.sql.exec(`drop trigger if exists "${tr.name.replace(/"/g, '""')}"`);
      for (const name of currentTables) this.deps.sql.exec(`delete from "${name.replace(/"/g, '""')}"`);
      if (virtualNames.has("chat_search")) this.deps.sql.exec("delete from chat_search");
      for (const [name, table] of Object.entries(incoming)) {
        if (!currentTables.has(name)) continue;
        if (!Array.isArray(table?.columns) || !Array.isArray(table?.rows)) throw new Error(`invalid table payload: ${name}`);
        const cols = table.columns as string[];
        if (!cols.length || cols.some(c => typeof c !== "string")) throw new Error(`invalid columns for ${name}`);
        const qt = `"${name.replace(/"/g, '""')}"`;
        const qc = cols.map(c => `"${c.replace(/"/g, '""')}"`).join(", ");
        const ph = cols.map(() => "?").join(", ");
        for (const row of table.rows) {
          if (!Array.isArray(row) || row.length !== cols.length) throw new Error(`row length mismatch for ${name}`);
          this.deps.sql.exec(`insert into ${qt} (${qc}) values (${ph})`, ...row.map(decodeSqlValue));
          restoredRows++;
        }
      }
      if (virtualNames.has("chat_search")) {
        this.deps.sql.exec(
          `insert into chat_search (rowid, thread_id, job_id, text)
           select rowid, thread_id, id, question || char(10) || (case when status in ('uploading', 'queued', 'running') then '' else output end)
           from jobs where thread_id is not null`,
        );
      }
      for (const tr of triggers) this.deps.sql.exec(tr.sql);
    });
    // Reset in-memory caches (head, generation, housekeeping timer) and kick open sockets.
    this.store = new SyncStore(this.deps.sql, this.deps.transaction, { now: this.deps.now });
    this.housekeepingDue = null;
    const closed = (this.deps.close?.(DEVICE, 1012, "room restored") ?? 0) + (this.deps.close?.(BRIDGE, 1012, "room restored") ?? 0);
    return { ok: true, tables: Object.keys(incoming).length, rows: restoredRows, closed };
  }

  webSocketMessage(ws: S, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    if (this.deps.tags(ws).includes(BRIDGE)) {
      // The Mac can't sync, but its AI may point at the student's open page: a page callout
      // (bridge/harness.ts), passed to the devices as it came and never stored. Nothing else.
      if (message.length <= MAX_INK_FRAME && isPageCallout(message)) this.deps.send(DEVICE, message);
      return;
    }
    // Zero-parse fast path for high-frequency ephemeral frames (60Hz live ink, scroll view, subtitles).
    if (message.length <= MAX_INK_FRAME && message.charCodeAt(0) === 123 && message.charCodeAt(message.length - 1) === 125 && EPHEMERAL_PREFIX.test(message)) {
      this.deps.send(DEVICE, message, ws);
      return;
    }
    let msg: { t?: unknown; id?: unknown; body?: unknown };
    try { msg = JSON.parse(message); } catch { return ws.send(JSON.stringify({ t: "error", error: "bad json" })); }
    if (msg.t === "ink" || msg.t === "view" || msg.t === "dialogue" || msg.t === "cards" || msg.t === "page_callout") {
      // A frame for every other device, as it came: live ink is only drawn, never stored.
      if (message.length <= MAX_INK_FRAME) this.deps.send(DEVICE, message, ws);
      return;
    }
    if (msg.t !== "sync") return;
    const parsed = parseSync(msg.body);
    if (!parsed.success) return ws.send(JSON.stringify({ t: "sync", id: msg.id, status: 400, error: parsed.error.issues.slice(0, 5) }));
    const { result, broadcast } = this.store.sync(parsed.data);
    // The reply goes first: the pusher must see its own cursor move before anything after it.
    // `now` lets each device line its clock up with the room's, to time live frames between devices.
    ws.send(JSON.stringify({ t: "sync", id: msg.id, ...result, now: this.deps.now() }));
    this.broadcast(broadcast, ws);
    this.afterSync(parsed.data);
    this.maybeHousekeep();
  }

  /** A notebook tombstone frees its stored PDF; the sweep removes it after the reply. */
  private afterSync(body: SyncBody) {
    const bucket = this.deps.env.FILES;
    if (!bucket || !body.changes.some(c => c.kind === "notebook" && c.deleted === 1)) return;
    this.deps.waitUntil(sweepPdfs(bucket, (op, args) => this.op("files", op, args) as never).catch(e => console.warn("PDF sweep failed", e)));
  }

  private broadcast(b: Broadcast | null, except?: S) {
    if (b) this.deps.send(DEVICE, JSON.stringify({ t: "rows", ...b }), except);
  }

  /** Retention work after a request when it's due, never at startup (worker/src/schema.ts). */
  private maybeHousekeep() {
    const now = this.deps.now();
    this.housekeepingDue ??= lastHousekeeping(this.deps.sql) + HOUSEKEEPING_INTERVAL_MS;
    if (now < this.housekeepingDue) return;
    this.housekeepingDue = now + HOUSEKEEPING_INTERVAL_MS;
    this.deps.waitUntil(Promise.resolve().then(() => runHousekeeping(this.api)).catch(e => console.warn("housekeeping failed", e)));
  }
}

const LOCAL_TEST_ORIGIN_RE = /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;
let cachedOriginsRaw: string | undefined;
let cachedOrigins: Set<string> | undefined;
function allowedOrigin(env: Env, origin: string | null) {
  // Native clients send no Origin. A page on any other site must not ride the user's ticket.
  if (!origin) return true;
  if (origin === PRODUCTION_ORIGIN) return true;
  if (isTestMultiRoom(env) && LOCAL_TEST_ORIGIN_RE.test(origin)) return true;
  const raw = env.ALLOWED_ORIGINS ?? "";
  if (!raw) return false;
  if (raw !== cachedOriginsRaw || !cachedOrigins) {
    cachedOriginsRaw = raw;
    cachedOrigins = new Set(raw.split(",").map(s => s.trim()).filter(Boolean));
  }
  return cachedOrigins.has(origin);
}

function encodeSqlValue(v: unknown): unknown {
  if (v instanceof ArrayBuffer) return { __blob: base64url(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) return { __blob: base64url(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  return v;
}
function decodeSqlValue(v: unknown): SqlValue {
  if (v && typeof v === "object" && "__blob" in v && typeof (v as { __blob?: unknown }).__blob === "string") {
    const bin = atob((v as { __blob: string }).__blob.replace(/-/g, "+").replace(/_/g, "/"));
    return Uint8Array.from(bin, c => c.charCodeAt(0)).buffer as unknown as SqlValue;
  }
  return v as SqlValue;
}

/** The Worker's fetch handler: health, the API, the static frontend, and the sync room's own paths. */
export async function handleWorkerRequest(req: Request, env: Env, exec: ExecutionContext): Promise<Response> {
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
  const testMultiRoom = isTestMultiRoom(env);
  const login = upgrade
    ? await tokenLogin(ticket, url.pathname === "/bridge" ? "bridge" : "ticket", env.SYNC_SECRET, allowed, Date.now(), testMultiRoom)
    : await tokenLogin(sessionHeader(req.headers.get("authorization")), "session", env.SYNC_SECRET, allowed, Date.now(), testMultiRoom);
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
  if (upgrade && url.pathname === "/ws") {
    // A native session's socket: still signed in now, and tagged so a sign-out closes it.
    const sid = await ticketSession(ticket, env.SYNC_SECRET);
    const headers = new Headers(req.headers);
    headers.delete(SESSION_HEADER);
    if (sid) {
      if (!(await room.op("nativeAuth", "live", { sessionId: sid }))) return json({ error: "signed out" }, 401);
      headers.set(SESSION_HEADER, sid);
    }
    return room.fetch(new Request(req, { headers }));
  }
  return room.fetch(req);
}
