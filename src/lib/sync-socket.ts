import { debugNow, recordSyncDebug } from "./sync-debug";
import { NATIVE_COVER_EVENT, pageAwake } from "./native";
import type { Entity } from "./types";

/** How changes reach this device: "live" over the socket, else by polling HTTP. */
export type RealtimeStatus = "connecting" | "live" | "fallback" | "disabled" | "suspended";

// The socket to this user's sync room (worker/src/index.ts). A sync request goes up it with the
// same body POST /api/sync takes and comes back with the same response; when another device pushes,
// the room sends its rows down here directly. Open only while the page shows: a hidden tab or a
// web view under a native notebook catches up when it comes back.

type Wire = Omit<Entity, "dirty">;
/** The write at a cursor's seq, as the room gave it (worker/src/core.ts CursorMark). */
export interface CursorMark { id: string; hlc: string }
export interface RowsMessage { from: number; to: number; changes: Wire[]; generation?: string; mark?: CursorMark }
/** The room's answer, as POST /api/sync gives it (worker/src/core.ts SyncResult). */
export interface SyncReply {
  changes: Wire[]; cursor: number; more: boolean; head?: number; generation?: string; reset?: boolean;
  /** The write at `cursor`, sent back with the next `since` (CursorMark). */
  mark?: CursorMark;
  /** Conflicts whose winners didn't fit the reply, and rows refused as too large (worker/src/core.ts). */
  deferred?: string[]; rejected?: string[];
}
/** A failed request, with the HTTP-like status the room or ticket gave. */
export class SocketSyncError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Ticket = { enabled: true; url: string; ticket: string } | { enabled: false };

/** A frame the room sends besides sync's own, such as {t: "chat", threadId, at} when a chat turn
 *  changes (worker/src/api/jobs.ts). Only a hint to fetch: the data still comes over HTTP. */
export interface RoomFrame { t: string; [key: string]: unknown }
const frameListeners = new Set<(frame: RoomFrame) => void>();
let socketOpen = false;
/** Hears the room's other frames while the sync socket is open; returns the unsubscribe. */
export function onRoomFrame(listener: (frame: RoomFrame) => void) {
  frameListeners.add(listener);
  return () => { frameListeners.delete(listener); };
}
/** Whether the sync socket is open now, so its frames would arrive. */
export const roomSocketOpen = () => socketOpen;
let sendFrame: ((text: string) => boolean) | null = null;
/** Sends a frame the room passes to the other devices (live ink); false while the socket isn't open. */
export function sendRoomFrame(frame: RoomFrame) {
  return sendFrame?.(JSON.stringify(frame)) ?? false;
}

// The room's clock (each sync reply says what it is), so devices can time frames between them: a
// frame stamped with serverNow() on one device is compared with serverNow() on another. The estimate
// from the quickest round trip wins, since its midpoint is the closest to when the room read its clock.
let clockOffset = 0;
let clockRtt = Infinity;
let clockAt = 0;
function observeClock(sent: number, received: number, now: unknown) {
  if (typeof now !== "number" || !Number.isFinite(now)) return;
  const rtt = received - sent;
  // a fresh estimate replaces an old one after a while, in case either clock stepped
  if (rtt <= clockRtt || received - clockAt > 10 * 60_000) {
    clockOffset = now - (sent + received) / 2;
    clockRtt = rtt;
    clockAt = received;
  }
}
/** This device's time, lined up with the sync room's clock (Date.now() until a sync has answered). */
export const serverNow = () => Date.now() + clockOffset;
/** Whether serverNow() has been lined up with the room yet. */
export const clockKnown = () => clockAt > 0;

const PING_MS = 25_000;
const PONG_TIMEOUT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 15_000;

export interface SyncSocket {
  /** Null while the socket isn't open; the caller then uses HTTP. */
  request(body: unknown): Promise<SyncReply> | null;
  /** While it is connecting, waits up to `ms` for it to open, so a sync on start or wake can use it. */
  ready(ms: number): Promise<void>;
  stop(): void;
}

export function startSyncSocket(handlers: {
  onRows: (msg: RowsMessage) => void;
  onStatus: (status: RealtimeStatus) => void;
  onNeedsLogin: () => void;
}): SyncSocket {
  let stopped = false;
  let ws: WebSocket | undefined;
  let live = false;
  let connecting = false;
  let waiters: (() => void)[] = [];
  const settle = () => { const w = waiters; waiters = []; w.forEach(f => f()); };
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let ping: ReturnType<typeof setInterval> | undefined;
  let pongDue: ReturnType<typeof setTimeout> | undefined;
  let nextId = 0;
  const pending = new Map<string, { resolve: (r: SyncReply) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; sent: number }>();
  const active = () => !stopped && navigator.onLine && pageAwake();

  function failAll(reason: string) {
    for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new SocketSyncError(0, reason)); pending.delete(id); }
  }
  function close(reason: string, status: RealtimeStatus) {
    clearInterval(ping); clearTimeout(pongDue); clearTimeout(retry);
    const old = ws;
    ws = undefined; live = false; socketOpen = false; connecting = false; settle();
    if (old) { old.onclose = null; old.onmessage = null; old.onerror = null; try { old.close(1000, reason); } catch { /* already closed */ } }
    failAll(reason);
    handlers.onStatus(status);
  }
  function later(delayMs: number) {
    clearTimeout(retry);
    if (active()) retry = setTimeout(() => { void connect(); }, delayMs);
  }
  function lost(reason: string) {
    if (stopped) return;
    recordSyncDebug("realtime", "Sync socket lost", { reason });
    close(reason, "fallback");
    // 1 s doubling to 30 s, with jitter so the iPad and the Mac don't reconnect in step.
    const base = Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5));
    later(base / 2 + Math.random() * base / 2);
  }

  async function connect() {
    if (stopped || ws) return;
    if (!active()) { handlers.onStatus("suspended"); return; }
    connecting = true;
    handlers.onStatus("connecting");
    let ticket: Ticket;
    const began = debugNow();
    try {
      const res = await fetch("/api/sync/ticket", { method: "POST", cache: "no-store", signal: AbortSignal.timeout(10_000) });
      recordSyncDebug("realtime", "Sync ticket response", { status: res.status, durationMs: debugNow() - began });
      if (res.status === 401) { connecting = false; settle(); handlers.onNeedsLogin(); handlers.onStatus("fallback"); later(60_000); return; }
      if (!res.ok) throw new Error(`ticket ${res.status}`);
      ticket = await res.json();
    } catch { lost("ticket unavailable"); return; }
    if (stopped || ws) return;
    // No room for this account: sync stays on HTTP polling.
    if (!ticket.enabled) { connecting = false; settle(); handlers.onStatus("disabled"); return; }

    const socket = new WebSocket(ticket.url, ["padsync.v1", `ticket.${ticket.ticket}`]);
    ws = socket;
    socket.onopen = () => {
      if (ws !== socket) return;
      live = true; socketOpen = true; connecting = false; failures = 0;
      settle();
      handlers.onStatus("live");
      ping = setInterval(() => {
        if (ws !== socket) return;
        socket.send("ping");
        clearTimeout(pongDue);
        // A socket the network dropped silently looks open; no pong means it's gone.
        pongDue = setTimeout(() => lost("no pong"), PONG_TIMEOUT_MS);
      }, PING_MS);
    };
    socket.onmessage = event => {
      if (ws !== socket || typeof event.data !== "string") return;
      if (event.data === "pong") { clearTimeout(pongDue); return; }
      let msg: { t?: string; id?: string; status?: number; error?: unknown; now?: number } & Partial<SyncReply & RowsMessage>;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.t === "rows") handlers.onRows(msg as RowsMessage);
      else if (typeof msg.t === "string" && msg.t !== "sync") frameListeners.forEach(l => l(msg as RoomFrame));
      else if (msg.t === "sync" && msg.id) {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id); clearTimeout(p.timer);
        observeClock(p.sent, Date.now(), msg.now);
        if (msg.status && msg.status >= 400) p.reject(new SocketSyncError(msg.status, JSON.stringify(msg.error)));
        else p.resolve({
          changes: msg.changes ?? [], cursor: msg.cursor ?? 0, more: !!msg.more,
          // The head decides a snapshot catch-up; the generation and reset, a restored room.
          ...(typeof msg.head === "number" && Number.isFinite(msg.head) ? { head: msg.head } : {}),
          ...(typeof msg.generation === "string" ? { generation: msg.generation } : {}),
          ...(typeof msg.reset === "boolean" ? { reset: msg.reset } : {}),
          ...(Array.isArray(msg.deferred) ? { deferred: msg.deferred.filter((x): x is string => typeof x === "string") } : {}),
          ...(Array.isArray(msg.rejected) ? { rejected: msg.rejected.filter((x): x is string => typeof x === "string") } : {}),
        });
      }
    };
    socket.onerror = () => { if (ws === socket) lost("socket error"); };
    socket.onclose = event => { if (ws === socket) lost(`closed ${event.code}`); };
  }

  const wake = () => { failures = 0; clearTimeout(retry); void connect(); };
  const suspend = () => { if (ws || live) recordSyncDebug("realtime", "Sync socket suspended", { visibility: document.visibilityState, online: navigator.onLine }); close("suspended", "suspended"); };
  const visibility = () => { if (active()) wake(); else suspend(); };
  window.addEventListener("online", wake);
  window.addEventListener("offline", suspend);
  window.addEventListener("pageshow", wake);
  window.addEventListener("pagehide", suspend);
  document.addEventListener("visibilitychange", visibility);
  window.addEventListener(NATIVE_COVER_EVENT, visibility);
  void connect();
  const send = (text: string) => {
    if (!live || !ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(text);
    return true;
  };
  sendFrame = send;

  return {
    request(body) {
      const socket = ws;
      if (!live || !socket || socket.readyState !== WebSocket.OPEN) return null;
      const id = `r${++nextId}`;
      return new Promise<SyncReply>((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new SocketSyncError(0, "timeout")); lost("request timeout"); }, REQUEST_TIMEOUT_MS);
        pending.set(id, { resolve, reject, timer, sent: Date.now() });
        socket.send(JSON.stringify({ t: "sync", id, body }));
      });
    },
    ready(ms) {
      if (live || !connecting) return Promise.resolve();
      return new Promise<void>(resolve => {
        const timer = setTimeout(resolve, ms);
        waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    },
    stop() {
      stopped = true;
      if (sendFrame === send) sendFrame = null;
      close("stopped", "suspended");
      window.removeEventListener("online", wake);
      window.removeEventListener("offline", suspend);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("pagehide", suspend);
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener(NATIVE_COVER_EVENT, visibility);
    },
  };
}
