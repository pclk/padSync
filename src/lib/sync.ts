import { emitActivity, hlcDevice, isInking, onInkEnd, type ActivityKind } from "./activity";
import { deviceId } from "./db";
import { beginSyncDebugRequest, debugNow, parseServerTiming, recordNetworkTiming, recordRemoteApplied, recordSyncDebug, syncDebugEnabled, updateSyncDebugRequest } from "./sync-debug";
import { setLiveInkInterval } from "./live-ink";
import { onRoomFrame, SocketSyncError, startSyncSocket, type RealtimeStatus, type CursorMark, type RowsMessage, type SyncReply, type SyncSocket } from "./sync-socket";
import { COVER_EVENT, pageAwake, pageShown } from "./mac-app";
import { DEFAULT_DEBOUNCE_MS, validDebounce, DEFAULT_SYNC_CONFIG, normalizeSyncConfig, SNAPSHOT_GAP, type SyncConfig } from "./sync-policy";
import { db, getMeta, setMeta } from "./db";
import { hlcObserve, hlcSupersedes, hlcWall } from "./hlc";
import { recordLag } from "./lags";
import type { Entity } from "./types";

// Offline-first sync. Local writes land in IndexedDB marked dirty; this engine pushes them
// (debounced) and pulls everything the server has seen since our cursor. The same request does
// both, so one round trip per tick. It goes over the socket to the sync room (sync-socket.ts),
// which also sends other devices' rows straight down, so polling is only a rare safety net.
// Without a socket (offline at first, or blocked) the request goes over HTTP instead.

export type SyncStatus = "idle" | "syncing" | "synced" | "offline" | "local-only" | "needs-login" | "error";

let realtimeStatus: RealtimeStatus = 'connecting';
let socket: SyncSocket | undefined;
// The room delivers every row in order and a gap is noticed (applyRows), so with the socket live a
// poll only guards against a bug; it costs a socket message, not a function call.
const SOCKET_POLL_MS = 10 * 60_000;
const SOCKET_WAIT_MS = 2000;
let stopWakeListeners: (() => void) | undefined;
// Once nothing has happened here for a while (no local edit, no incoming change), polls slow right
// down. The socket still brings other devices' rows at once; without it, a change is noticed late.
const IDLE_AFTER_MS = 5 * 60_000;
const IDLE_POLL_MS = 10 * 60_000;
let activeAt = Date.now();
function pollDelay() {
  const configured = typeof document === "undefined" || pageAwake() ? config.visiblePollMs : config.hiddenPollMs;
  const delay = realtimeStatus === 'live' ? Math.max(SOCKET_POLL_MS, configured) : configured;
  return Date.now() - activeAt > IDLE_AFTER_MS ? Math.max(delay, IDLE_POLL_MS) : delay;
}
let debounceMs = DEFAULT_DEBOUNCE_MS;
let config = { ...DEFAULT_SYNC_CONFIG };
const INK_HOLD_MAX_MS = 3000;
let inkHeldSince = 0;
let heldForInk: string | null = null;
let stopInkWake: (() => void) | undefined;
// Strokes are a few KB each; 100 keeps one push (a request or a socket message) well under 4.5 MB.
const ENTITY_BATCH = 100;
/** Pasted images ride in their rows: a push also stops once its rows pass this size. */
const PUSH_BYTES = 2_500_000;
/** The largest row the room stores (worker/src/core.ts MAX_ROW_BYTES): a bigger one would be refused. */
export const MAX_ROW_BYTES = 6_000_000;
const encoder = new TextEncoder();
const UTF8_SCRATCH = new Uint8Array(65536);
/** UTF-8 bytes, which is what the budgets are in (a CJK character is 3, an emoji 4). Zero-alloc SIMD fast path. */
export function utf8Bytes(s: string): number {
  const len = s.length;
  if (len === 0) return 0;
  if (len <= 21845) return encoder.encodeInto(s, UTF8_SCRATCH).written;
  let total = 0;
  let offset = 0;
  while (offset < len) {
    let end = Math.min(len, offset + 21845);
    if (end < len) {
      const last = s.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    total += encoder.encodeInto(s.slice(offset, end), UTF8_SCRATCH).written;
    offset = end;
  }
  return total;
}
const EVENT_BATCH = 500;

let status: SyncStatus = "idle";
// Remembered across reloads so the status popover can say when this device last reached the server.
const LAST_SYNCED_KEY = "padsync.lastSyncedAt";
let lastSyncedAt = (() => {
  if (typeof window === "undefined") return 0;
  try { return Number(localStorage.getItem(LAST_SYNCED_KEY)) || 0; } catch { return 0; }
})();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;
let running = false;
let generation = 0;
let again = false;
let started = false;
let dueAt = Infinity;
let scheduledReason = "none";
let failures = 0;
/** How many rows sit in the quarantine (too large to sync), for the badge. */
let heldCount = 0;
/**
 * The snapshot's second pass, bringing in pages and ink after the library and cards (performance
 * plan 2.9): how far through the room's positions it is, and the rows it has brought so far. Null
 * when no such pass is under way, so a device opening a notebook mid-sync knows strokes are still coming.
 */
export interface Hydration { after: number; upto: number; rows: number }
let hydration: Hydration | null = null;
function setHydration(h: Hydration | null) {
  if (h === hydration || (h && hydration && h.after === hydration.after && h.rows === hydration.rows)) return;
  hydration = h;
  listeners.forEach((l) => l());
}
let localFailures = 0;
let retryAt = 0;
let configCheckedAt = -Infinity;
// Timing changes rarely; coming back online or into view refreshes it sooner.
const CONFIG_REFRESH_MS = 10 * 60_000;
let configLoading = false;
const observedSince = Date.now();
const editTimes: number[] = [];
const requestTimes: number[] = [];
let traceTruncated = false;
export function getSyncTiming() {
  const now = Date.now(), start = Math.max(observedSince, now - 300000);
  return { ...config, debounceMs, realtimeStatus, effectivePollMs: pollDelay(), start, end: now, edits: editTimes.filter(t => t >= start), requests: requestTimes.filter(t => t >= start).length, traceTruncated, status, running, again, failures, retryAt, nextDueAt: Number.isFinite(dueAt) ? dueAt : null, scheduledReason, configCheckedAt: Number.isFinite(configCheckedAt) ? configCheckedAt : null };
}
export function setSyncDebounce(value: number) {
  if (validDebounce(value)) setSyncConfig({ ...config, debounceMs: value });
}
/** The timing in force now (the performance preset and its fields). */
export const syncConfigNow = (): SyncConfig => config;
export function setSyncConfig(value: Partial<SyncConfig>) {
  config = normalizeSyncConfig({ ...config, ...value });
  debounceMs = config.debounceMs;
  setLiveInkInterval(config.liveInkMs);
  // A faster configuration advances an existing poll without delaying queued writes.
  if (started) schedule(pollDelay());
}
function record(trace: number[]) {
  const now = Date.now();
  while (trace.length && trace[0] < now - 300000) trace.shift();
  trace.push(now);
  if (trace.length > 10000) { trace.shift(); traceTruncated = true; }
}
async function refreshConfig() {
  if (configLoading || Date.now() - configCheckedAt < CONFIG_REFRESH_MS || !navigator.onLine) return;
  configLoading = true;
  configCheckedAt = Date.now();
  try {
    const res = await fetch('/api/sync-config', { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (res.ok) setSyncConfig(await res.json());
  } catch { /* use last known timing until the next refresh */ }
  finally { configLoading = false; }
}

/** `at` is when this snapshot was taken, so a countdown to `retryAt` starts from the right moment. */
export function getSyncState() {
  return { status, realtimeStatus, lastSyncedAt, failures, retryAt, held: heldCount, hydrating: hydration, at: Date.now() };
}

export function subscribeSync(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function setStatus(s: SyncStatus) {
  status = s;
  if (s === "synced") {
    lastSyncedAt = Date.now();
    try { localStorage.setItem(LAST_SYNCED_KEY, String(lastSyncedAt)); } catch { /* status still shows this session */ }
  }
  listeners.forEach((l) => l());
}

// A later edit/poll never postpones an earlier deadline. This bounds sustained writing latency.
function schedule(delay: number, reason = "poll") {
  if (typeof window === "undefined") return;
  const due = Math.max(Date.now() + delay, retryAt);
  if (timer && due >= dueAt) {
    recordSyncDebug('schedule', 'Joined earlier deadline', { trigger: reason, earlierTrigger: scheduledReason, dueInMs: Math.max(0, dueAt - Date.now()) });
    return;
  }
  if (timer) clearTimeout(timer);
  dueAt = due; scheduledReason = reason;
  const queuedAt = debugNow();
  recordSyncDebug('schedule', 'Sync scheduled', { trigger: reason, delayMs: delay, dueInMs: Math.max(0, due - Date.now()), visibility: document.visibilityState });
  timer = setTimeout(() => {
    const context = { trigger: reason, queueMs: debugNow() - queuedAt, timerLateMs: Math.max(0, Date.now() - due) };
    timer = null; dueAt = Infinity; void runSync(context);
  }, Math.max(0, due - Date.now()));
}
/** An erase, a lasso move, a recolour or typed text: sent after its own delay (Settings → Performance
 *  "Erase and move"), which may be sooner than the send delay that strokes wait. */
export function requestEditSync() {
  activeAt = Date.now();
  if (typeof window === "undefined") return;
  record(editTimes);
  recordSyncDebug("trigger", "Sync requested", { trigger: "edit", delayMs: config.editSyncMs });
  schedule(Math.min(config.editSyncMs, debounceMs), "edit");
}

/** How long other devices' edits took to get here, by their stamps (their clock, so roughly). */
function recordEditLags(applied: Omit<Entity, "dirty">[]) {
  if (!applied.length) return;
  const now = Date.now();
  const mine = deviceId();
  for (const e of applied) {
    if (e.kind === "presence" || hlcDevice(e.hlc) === mine) continue;
    const wall = hlcWall(e.hlc);
    if (wall) recordLag("edit", now - wall, now);
  }
}

export function requestSync(delay?: number, reason = delay === undefined ? "local edit" : "manual") {
  activeAt = Date.now();
  if (typeof window === "undefined") return;
  if (delay === undefined) record(editTimes);
  recordSyncDebug("trigger", "Sync requested", { trigger: reason, delayMs: delay ?? debounceMs });
  schedule(delay ?? debounceMs, reason);
}
/** "Retry now" from the status badge: skip the remaining backoff, like coming back online. */
export function retrySyncNow() {
  retryAt = 0;
  requestSync(0, "retry now");
}
export function startSync() {
  if (started || typeof window === "undefined") return;
  started = true;
  const realtimeChanged = (next: RealtimeStatus) => {
    const wasLive = realtimeStatus === 'live';
    realtimeStatus = next;
    recordSyncDebug("realtime", "Realtime state", { state: next, visibility: document.visibilityState });
    // A fresh socket catches up at once: rows sent while it was closed were not delivered.
    if (socket && !wasLive && next === 'live') requestSync(0, "socket open");
    if (wasLive && next !== 'live') schedule(pollDelay());
    listeners.forEach(listener => listener());
  };
  // An admin changed the timing (a performance preset): take it now, not at the next config check.
  const offConfig = onRoomFrame(f => { if (f.t === "config" && f.config && typeof f.config === "object") setSyncConfig(f.config as Partial<SyncConfig>); });
  socket = startSyncSocket({
    onRows: msg => { void applyRows(msg); },
    onStatus: realtimeChanged,
    onNeedsLogin: () => setStatus("needs-login"),
  });
  const wake = () => { retryAt = 0; configCheckedAt = -Infinity; requestSync(0, "online / visible wake"); };
  const stateChanged = () => recordSyncDebug('browser', 'Browser state changed', { visibility: document.visibilityState, online: navigator.onLine, focused: document.hasFocus?.() ?? false });
  document.addEventListener('visibilitychange', stateChanged);
  window.addEventListener('focus', stateChanged);
  window.addEventListener('blur', stateChanged);
  window.addEventListener('offline', stateChanged);
  window.addEventListener("online", wake);
  const visible = () => { if (pageShown()) wake(); };
  document.addEventListener("visibilitychange", visible);
  window.addEventListener(COVER_EVENT, visible);
  stopWakeListeners = () => {
    offConfig();
    window.removeEventListener("online", wake);
    document.removeEventListener('visibilitychange', stateChanged);
    window.removeEventListener('focus', stateChanged);
    window.removeEventListener('blur', stateChanged);
    window.removeEventListener('offline', stateChanged);
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener(COVER_EVENT, visible);
  };
  // A sync held for a stroke runs in the gap right after it. Re-checking on a timer instead
  // mostly landed mid-stroke during handwriting, so the iPad's uploads waited for the 3 s cap.
  stopInkWake = onInkEnd(() => {
    if (!heldForInk) return;
    const trigger = heldForInk;
    heldForInk = null;
    schedule(0, trigger);
  });
  requestSync(0);
}
// Safari's IndexedDB throws these now and then (UnknownError when its storage process hiccups) and
// they clear on the next try. Backing off as for a network outage cost 30 s of not syncing.
const LOCAL_ERRORS = new Set(["UnknownError", "AbortError", "InvalidStateError", "DatabaseClosedError", "TransactionInactiveError", "OpenFailedError"]);
const LOCAL_RETRIES = 3;
export function isLocalStorageError(error: unknown) {
  const e = error as { name?: string; inner?: { name?: string } } | null;
  return !!e && (LOCAL_ERRORS.has(e.name ?? "") || LOCAL_ERRORS.has(e.inner?.name ?? ""));
}
async function runSync(context = { trigger: "manual", queueMs: 0, timerLateMs: 0 }) {
  if (Date.now() < retryAt) { schedule(retryAt - Date.now()); return; }
  // Encoding a push and applying a pull compete with Pencil input; wait for the stroke to end
  // (bounded, so a stuck or very long gesture never stalls sync).
  if (isInking() && context.trigger !== "manual") {
    inkHeldSince ||= Date.now();
    const left = INK_HOLD_MAX_MS - (Date.now() - inkHeldSince);
    if (left > 0) {
      heldForInk = context.trigger;
      recordSyncDebug("schedule", "Held until the stroke ends", { trigger: context.trigger, maxWaitMs: left });
      schedule(left, context.trigger);
      return;
    }
  }
  inkHeldSince = 0;
  heldForInk = null;
  if (running) { again = true; recordSyncDebug("schedule", "Waiting for in-flight request", { trigger: context.trigger }); return; }
  running = true;
  const current = generation;
  void refreshConfig();
  let localError: unknown = null;
  try {
    let more = true;
    while (more && current === generation) {
      more = (await snapshotOnce(current)) ?? (await syncOnce(context, current));
      context = { trigger: "pagination / backlog", queueMs: 0, timerLateMs: 0 };
    }
  } catch (error) {
    if (isLocalStorageError(error)) localError = error;
    // A quick local retry is still syncing as far as the badge is concerned.
    setStatus(localError && localFailures < LOCAL_RETRIES ? 'syncing' : 'error');
  } finally {
    running = false;
    if (status === 'synced') { failures = 0; localFailures = 0; retryAt = 0; }
    else if (localError && localFailures < LOCAL_RETRIES) {
      // A failed apply rolls back whole (the cursor did not move), so retrying soon is safe.
      localFailures++;
      retryAt = Date.now() + 250 * localFailures;
      recordSyncDebug("schedule", "Local database error, retrying soon", { error: (localError as { name?: string }).name ?? "unknown", attempt: localFailures, retryInMs: 250 * localFailures });
      if (!db.isOpen()) void db.open().catch(() => {});
      listeners.forEach((l) => l());
    } else {
      failures++;
      retryAt = Date.now() + Math.min(60000, config.retryBaseMs * 2 ** Math.min(failures - 1, 16));
      // The status was set before the backoff was known; let the badge show the new countdown.
      listeners.forEach((l) => l());
    }
    const pending = again;
    again = false;
    if (current !== generation) {
      // A stopped run may finish its acknowledgement, but must not continue draining.
      if (started) schedule(0, "restart");
    } else if (pending) schedule(0, "follow-up");
    else if (started) schedule(retryAt ? Math.max(0, retryAt - Date.now()) : pollDelay(), retryAt ? "retry" : pageAwake() ? "visible poll" : "hidden poll");
  }
}

// Rows too large to sync (over MAX_ROW_BYTES, or refused by the room as such) wait in meta
// "quarantine" (id → the stamp that was too large) instead of blocking every other edit behind
// them. Edited again (a new stamp), a row gets another try.
type Quarantine = Record<string, string>;

/** The rows held back as too large to sync: id → stamp. */
export async function quarantinedRows(): Promise<Quarantine> {
  return (await getMeta<Quarantine>("quarantine")) || {};
}

async function quarantine(rows: { id: string; hlc: string }[]) {
  if (!rows.length) return;
  const held = await quarantinedRows();
  for (const r of rows) held[r.id] = r.hlc;
  await setMeta("quarantine", held);
  heldCount = Object.keys(held).length;
  recordSyncDebug("trigger", "Rows too large to sync were set aside", { ids: rows.map(r => r.id).join(", ") });
  listeners.forEach(l => l());
}

/** One push+pull round trip; true when there is more to do. Exported for tests. */
/**
 * `gen`: the engine's generation the round belongs to (runSync passes it). A round whose engine was
 * stopped meanwhile (stopSync: signing out, leaving guest mode) sends nothing; its rows stay dirty
 * for the next start.
 */
const stoppedSince = (gen: number | undefined) => gen !== undefined && gen !== generation;

export async function syncOnce(context = { trigger: "manual", queueMs: 0, timerLateMs: 0 }, gen?: number): Promise<boolean> {
  const trace = beginSyncDebugRequest(context.trigger, context.queueMs, context.timerLateMs);
  const began = debugNow();
  let phaseStart = began;
  let completed = false;
  try {
    if (!navigator.onLine) {
      setStatus("offline");
      return false;
    }
    const metaRows = typeof db.meta.bulkGet === "function"
      ? await db.meta.bulkGet(["quarantine", "cursor", "generation", "cursorMark"])
      : await Promise.all([
          quarantinedRows().then((value) => ({ key: "quarantine", value })),
          getMeta<number>("cursor").then((value) => ({ key: "cursor", value })),
          getMeta<string>("generation").then((value) => ({ key: "generation", value })),
          getMeta<StoredMark>("cursorMark").then((value) => ({ key: "cursorMark", value })),
        ]);
    const held = (metaRows[0]?.value as Quarantine | undefined) || {};
    const since = (metaRows[1]?.value as number | undefined) ?? 0;
    const roomGeneration = metaRows[2]?.value as string | undefined;
    const storedMark = metaRows[3]?.value as StoredMark | undefined;
    heldCount = Object.keys(held).length;
    const [read, events] = await Promise.all([
      // Held rows are dirty too: read past them, so they never take the batch's places.
      db.entities.where("dirty").equals(1).limit(ENTITY_BATCH + heldCount).toArray(),
      db.events.where("synced").equals(0).limit(EVENT_BATCH).toArray(),
    ]);
    const mark = storedMark && storedMark.seq === since ? { id: storedMark.id, hlc: storedMark.hlc } : undefined;
    const candidates = (heldCount ? read.filter(e => held[e.id] !== e.hlc) : read).slice(0, ENTITY_BATCH);
    // Measure each row's serialized size once: reuse it for quarantine and PUSH_BYTES batching.
    const tooLarge: Entity[] = [];
    const sized: { row: Omit<Entity, "dirty">; bytes: number }[] = [];
    for (const e of candidates) {
      const dataBytes = utf8Bytes(JSON.stringify(e.data));
      if (dataBytes > MAX_ROW_BYTES) {
        tooLarge.push(e);
      } else {
        // Metadata fields (id, kind, notebookId, parentId, hlc, deleted) add ~180 bytes of JSON.
        const { dirty: _dirty, ...row } = e;
        void _dirty;
        sized.push({ row, bytes: dataBytes + 200 });
      }
    }
    if (tooLarge.length) await quarantine(tooLarge);
    const cleanEvents = events.map(e => ({ ...e, synced: undefined }));
    const eventsBytes = cleanEvents.length ? utf8Bytes(JSON.stringify(cleanEvents)) : 2;
    const dirty: Omit<Entity, "dirty">[] = [];
    let batchBytes = 128 + eventsBytes;
    for (const item of sized) {
      if (dirty.length && batchBytes + item.bytes > PUSH_BYTES) break;
      dirty.push(item.row);
      batchBytes += item.bytes + 1;
    }
    updateSyncDebugRequest(trace, { readMs: debugNow() - phaseStart, pushed: dirty.length, events: events.length, since, phase: 'Encode request' });
    if (status !== "synced" || dirty.length || events.length) setStatus("syncing");
    phaseStart = debugNow();
    const request = {
      since, ...(roomGeneration ? { generation: roomGeneration } : {}), ...(mark ? { mark } : {}),
      changes: dirty,
      events: cleanEvents,
    };
    let payload: string | undefined;
    if (trace) {
      payload = JSON.stringify(request);
      updateSyncDebugRequest(trace, { encodeMs: debugNow() - phaseStart, uploadBytes: utf8Bytes(payload), phase: 'Round trip' });
    }

    record(requestTimes);
    let body: SyncReply | undefined;
    // On start or wake the socket is usually a moment from open; a sync over it costs no function call.
    await socket?.ready(SOCKET_WAIT_MS);
    if (stoppedSince(gen)) return false;
    const overSocket = socket?.request(request);
    if (overSocket) {
      phaseStart = debugNow();
      try {
        body = await overSocket;
        updateSyncDebugRequest(trace, { httpMs: debugNow() - phaseStart, status: 200, protocol: 'websocket', phase: 'Apply to IndexedDB' });
      } catch (error) {
        // The room refused the batch itself: sending it again over HTTP would be refused too.
        if (error instanceof SocketSyncError && error.status >= 400) { setStatus("error"); return false; }
        // Otherwise the socket dropped mid-request; HTTP below finishes this round.
      }
    }
    if (!body) {
      if (stoppedSince(gen)) return false;
      let res: Response;
      try {
        phaseStart = debugNow();
        payload ??= JSON.stringify(request);
        res = await fetch("/api/sync", {
          signal: AbortSignal.timeout(15000),
          method: "POST",
          headers: { "content-type": "application/json", ...(trace ? { "x-padsync-debug": "1" } : {}) },
          body: payload,
        });
      } catch {
        updateSyncDebugRequest(trace, { httpMs: debugNow() - phaseStart, phase: 'Network failure / timeout' });
        setStatus("offline");
        return false;
      }
      updateSyncDebugRequest(trace, { httpMs: debugNow() - phaseStart, status: res.status, server: parseServerTiming(res.headers.get('Server-Timing')), serverRegion: res.headers.get('X-PadSync-Server-Region') ?? undefined, serverBuild: res.headers.get('X-PadSync-Server-Build') ?? undefined, phase: 'Read response body + JSON' });
      if (res.status === 401) {
        setStatus("needs-login");
        return false;
      }
      if (res.status === 503) {
        setStatus("local-only");
        return false;
      }
      if (!res.ok) {
        setStatus("error");
        return false;
      }
      const fetchStart = phaseStart;
      body = (await res.json()) as SyncReply;
      recordNetworkTiming(trace, fetchStart);
    }
    const reply = body;
    updateSyncDebugRequest(trace, { decodeMs: debugNow() - phaseStart, pulled: reply.changes.length, cursor: reply.cursor, more: reply.more, phase: 'Apply to IndexedDB' });
    phaseStart = debugNow();
    let applied: typeof reply.changes = [];
    let cursor = reply.cursor;
    let farBehind = false;
    // The room was restored, rolled back or recreated since our cursor: its numbers start again.
    const reset = !!reply.reset || (!!roomGeneration && !!reply.generation && reply.generation !== roomGeneration);
    await db.transaction("rw", db.entities, db.events, db.meta, async () => {
      // Clear dirty only if the row was not rewritten while the request was in flight.
      const current = await db.entities.bulkGet(dirty.map((e) => e.id));
      // A conflict whose winner didn't fit this reply stays unacknowledged: it goes again, and the
      // winner comes back then. A row the room refused as too large waits in the quarantine.
      const notYet = new Set([...(reply.deferred ?? []), ...(reply.rejected ?? [])]);
      const ackedRows: Entity[] = [];
      for (let i = 0; i < dirty.length; i++) {
        const cur = current[i];
        if (cur && cur.hlc === dirty[i].hlc && !notYet.has(dirty[i].id)) ackedRows.push({ ...cur, dirty: 0 as const });
      }
      if (ackedRows.length) await db.entities.bulkPut(ackedRows);
      if (events.length) await db.events.bulkPut(events.map((e) => ({ ...e, synced: 1 as const })));
      applied = await putNewer(reply.changes, new Map(dirty.map((e) => [e.id, e.hlc])));
      if (reset) {
        // A cursor from the old room means nothing in this one: take the reply's, and drop any
        // snapshot that was counting in the old numbers.
        cursor = reply.cursor;
        await db.meta.delete("snapshot");
        // What the room took after the copy it was restored from is gone from it but still here:
        // send every row again. One it still has, with the same stamp and content, is a no-op there.
        await db.entities.filter((e) => e.kind !== "presence").modify({ dirty: 1 });
      } else {
        // Rows the room sent while this request was out may have moved the cursor past this reply's.
        // Both only ever cover everything up to themselves, so the larger is the one to keep.
        cursor = Math.max((await getMeta<number>("cursor")) ?? 0, reply.cursor);
      }
      await db.meta.put({ key: "cursor", value: cursor });
      await keepMark(cursor, reply.cursor, reply.mark);
      if (reply.generation) await db.meta.put({ key: "generation", value: reply.generation });
      // Far behind (a long time away): the rest comes from a snapshot, not page by page.
      farBehind = (reply.head ?? 0) - cursor > SNAPSHOT_GAP && !(await db.meta.get("snapshot"));
      if (farBehind) await db.meta.put({ key: "snapshot", value: { after: cursor, fresh: false } satisfies SnapshotProgress });
    });

    const sentContent = dirty.filter(e => e.kind !== "presence");
    const sentWalls = sentContent.map(e => Number(e.hlc.split("-")[0])).filter(Number.isFinite);
    updateSyncDebugRequest(trace, { applyMs: debugNow() - phaseStart, applied: applied.length, pushedContent: sentContent.length, sendAgeMs: sentWalls.length ? Date.now() - Math.min(...sentWalls) : undefined, phase: 'Done' });
    recordRemoteApplied(trace, applied);
    // This device's oldest edit in the push until the room had it.
    if (sentWalls.length && sentContent.some(e => hlcDevice(e.hlc) === deviceId())) recordLag("save", Date.now() - Math.min(...sentWalls));
    recordEditLags(applied);
    if (applied.length) activeAt = Date.now();
    if (applied.some(e => e.kind === "stroke" || e.kind === "textbox" || e.kind === "section")) emitRemoteActivity(applied);
    completed = true;
    setStatus("synced");
    if (reset) recordSyncDebug("trigger", "Room restored or recreated: pulling it again from the start", { cursor });
    if (reply.rejected?.length) await quarantine(dirty.filter(e => reply.rejected!.includes(e.id)));
    return reset || farBehind || reply.more || candidates.length === ENTITY_BATCH || dirty.length < sized.length || events.length === EVENT_BATCH;
  } catch (error) {
    updateSyncDebugRequest(trace, { phase: `Error during ${trace?.phase ?? 'sync'} (${error instanceof Error ? error.name : 'unknown'})` });
    throw error;
  } finally {
    updateSyncDebugRequest(trace, { totalMs: debugNow() - began, ...(!completed && !trace?.phase.startsWith("Error") ? { phase: `${trace?.phase ?? "Failed"} · ${status}` } : {}) });
    if (trace && syncDebugEnabled()) recordSyncDebug('request', completed ? 'Sync completed' : 'Sync failed', { request: trace.id, trigger: trace.trigger, status, durationMs: debugNow() - began });
  }
}

/** Stores the rows newer than this device's copies; returns them. Inside the caller's transaction.
 *  `sent`: what this round pushed (id → hlc). A row coming back with the very stamp we sent is the
 *  room keeping another write that had the same stamp, and its copy wins. */
async function putNewer(changes: Omit<Entity, "dirty">[], sent?: Map<string, string>) {
  if (!changes.length) return [];
  const locals = await db.entities.bulkGet(changes.map((r) => r.id));
  const newer = changes.filter((remote, i) => {
    hlcObserve(remote.hlc);
    const local = locals[i];
    return !local || hlcSupersedes(remote.hlc, local.hlc) || (local.hlc === remote.hlc && sent?.get(remote.id) === remote.hlc);
  });
  if (newer.length) await db.entities.bulkPut(newer.map((r) => ({ ...r, dirty: 0 as const })));
  return newer;
}

// A device starting empty, or SNAPSHOT_GAP rows behind, catches up from GET /api/sync/snapshot:
// a few gzipped replies of up to 16 MB instead of thousands of pull pages (SyncStore.snapshot in
// worker/src/core.ts). Progress is kept in meta "snapshot", so a reload or a failed reply resumes
// where it stopped. Local edits wait for it, then go with the first ordinary sync.
/** What a fresh device takes before anything else (FT-042): its library and cards, so a deck can be
 *  studied in seconds while years of ink still arrive. */
export const PRIORITY_KINDS = ["folder", "notebook", "card", "cardstate"] as const;

interface SnapshotProgress {
  /** The first pass, of these kinds only; then the whole snapshot from 0 to the same head. */
  kinds?: readonly string[];
  after: number;
  /** The room's head when the snapshot began; set by the first reply. */
  upto?: number;
  /** Began with nothing from the server here, so deleted ink is left out. */
  fresh: boolean;
}
const SNAPSHOT_TIMEOUT_MS = 120_000;

async function snapshotProgress(): Promise<SnapshotProgress | null> {
  const saved = await getMeta<SnapshotProgress>("snapshot");
  if (saved) return saved;
  // Synced before: the ordinary pull decides (syncOnce starts one when far behind).
  if ((await getMeta<number>("cursor")) !== undefined) return null;
  // Never synced. Only a device with no rows from the server can skip deleted ink: one that had
  // them (a reset cursor) must hear that they were deleted.
  const fresh = (await db.entities.where("dirty").equals(0).count()) === 0;
  const progress: SnapshotProgress = { after: 0, fresh, ...(fresh ? { kinds: PRIORITY_KINDS } : {}) };
  await setMeta("snapshot", progress);
  return progress;
}

/** One snapshot reply, applied; true when there's more to do. Null when no snapshot is under way.
 *  Exported for tests. */
export async function snapshotOnce(gen?: number): Promise<boolean | null> {
  const progress = await snapshotProgress();
  if (!progress) return null;
  if (stoppedSince(gen)) return false;
  if (!navigator.onLine) {
    setStatus("offline");
    return false;
  }
  setStatus("syncing");
  const query = new URLSearchParams({ after: String(progress.after) });
  if (progress.upto !== undefined) query.set("upto", String(progress.upto));
  if (progress.fresh) query.set("fresh", "1");
  if (progress.kinds) query.set("kinds", progress.kinds.join(","));
  const began = debugNow();
  let res: Response;
  try {
    res = await fetch(`/api/sync/snapshot?${query}`, { signal: AbortSignal.timeout(SNAPSHOT_TIMEOUT_MS) });
  } catch {
    setStatus("offline");
    return false;
  }
  if (res.status === 401) { setStatus("needs-login"); return false; }
  if (res.status === 503) { setStatus("local-only"); return false; }
  if (res.status === 404) {
    // A server from before snapshots: the ordinary pull, from wherever this device got to.
    await db.transaction("rw", db.meta, async () => {
      await db.meta.delete("snapshot");
      await db.meta.put({ key: "cursor", value: (await getMeta<number>("cursor")) ?? 0 });
    });
    return true;
  }
  if (!res.ok) { setStatus("error"); return false; }
  let reply: { upto: number; after: number; done: boolean; generation?: string; mark?: CursorMark; changes: Omit<Entity, "dirty">[] };
  try {
    reply = await res.json();
  } catch {
    // Cut off mid-reply: ask again from the same place.
    setStatus("offline");
    return false;
  }
  let applied: Omit<Entity, "dirty">[] = [];
  let restarted = false;
  await db.transaction("rw", db.entities, db.meta, async () => {
    // The room changed generation mid-snapshot: its positions mean nothing now. Start again from 0,
    // keeping deleted ink (this device has rows that may since have gone).
    const known = await getMeta<string>("generation");
    if (reply.generation && known && reply.generation !== known) {
      await db.meta.put({ key: "generation", value: reply.generation });
      await db.meta.put({ key: "cursor", value: 0 });
      await db.meta.put({ key: "snapshot", value: { after: 0, fresh: false } satisfies SnapshotProgress });
      restarted = true;
      return;
    }
    if (reply.generation) await db.meta.put({ key: "generation", value: reply.generation });
    applied = await putNewer(reply.changes);
    if (reply.done && progress.kinds) {
      // Cards and notebooks are here: now everything, to the same head (the cursor waits for it).
      await db.meta.put({ key: "snapshot", value: { after: 0, upto: reply.upto, fresh: progress.fresh } satisfies SnapshotProgress });
    } else if (reply.done) {
      await db.meta.delete("snapshot");
      const cursor = Math.max((await getMeta<number>("cursor")) ?? 0, reply.upto);
      await db.meta.put({ key: "cursor", value: cursor });
      await keepMark(cursor, reply.upto, reply.mark);
    } else {
      await db.meta.put({ key: "snapshot", value: { after: reply.after, upto: reply.upto, fresh: progress.fresh, ...(progress.kinds ? { kinds: progress.kinds } : {}) } satisfies SnapshotProgress });
    }
  });
  if (restarted) { recordSyncDebug("trigger", "Room restored mid-snapshot: starting it again", {}); return true; }
  // The library is here once the first pass is done; the rest is pages and ink arriving behind it.
  if (progress.kinds) setHydration(reply.done ? { after: 0, upto: reply.upto, rows: 0 } : null);
  else setHydration(reply.done ? null : { after: reply.after, upto: reply.upto, rows: (hydration?.rows ?? 0) + reply.changes.length });
  recordSyncDebug("request", "Snapshot reply applied", { after: reply.after, upto: reply.upto, done: reply.done, rows: reply.changes.length, applied: applied.length, durationMs: debugNow() - began });
  if (applied.length) activeAt = Date.now();
  return true;
}

/** Another device's push, sent down the socket: every row in (from, to]. Applied only when it
 * continues straight on from our cursor; after a gap (a closed socket, a lost frame) a normal
 * sync fetches what's missing instead. Exported for tests. */
/** The room's mark for the cursor it was given with (CursorMark), kept with that seq: it's sent with
 *  `since` only while the cursor is still that seq. A cursor moved without one sends none. */
interface StoredMark extends CursorMark { seq: number }
async function keepMark(cursor: number, given: number, mark: CursorMark | undefined) {
  if (mark && cursor === given) await db.meta.put({ key: "cursorMark", value: { seq: given, ...mark } satisfies StoredMark });
}

export async function applyRows(msg: RowsMessage) {
  let applied: RowsMessage["changes"] = [];
  let gap = false;
  try {
    await db.transaction("rw", db.entities, db.meta, async () => {
      // Rows from another generation of the room: our cursor can't place them, so a sync reconciles.
      const [genRow, curRow] = await db.meta.bulkGet(["generation", "cursor"]);
      const known = genRow?.value as string | undefined;
      if (msg.generation && known && msg.generation !== known) { gap = true; return; }
      const cursor = (curRow?.value as number | undefined) ?? 0;
      if (msg.to <= cursor) return;
      if (msg.from > cursor) { gap = true; return; }
      const locals = await db.entities.bulkGet(msg.changes.map(r => r.id));
      applied = msg.changes.filter((remote, i) => {
        hlcObserve(remote.hlc);
        const local = locals[i];
        return !local || hlcSupersedes(remote.hlc, local.hlc);
      });
      if (applied.length) await db.entities.bulkPut(applied.map(r => ({ ...r, dirty: 0 as const })));
      await db.meta.put({ key: "cursor", value: msg.to });
      await keepMark(msg.to, msg.to, msg.mark);
    });
  } catch {
    requestSync(0, "socket rows failed to apply");
    return;
  }
  recordSyncDebug("realtime", gap ? "Socket rows after a gap" : "Socket rows", { from: msg.from, to: msg.to, rows: msg.changes.length, applied: applied.length });
  if (gap) { requestSync(0, "socket gap"); return; }
  if (!applied.length) return;
  recordEditLags(applied);
  activeAt = Date.now();
  lastSyncedAt = Date.now();
  if (applied.some(e => e.kind === "stroke" || e.kind === "textbox" || e.kind === "section")) emitRemoteActivity(applied);
  listeners.forEach(l => l());
}

export function stopSync() {
  generation++;
  started = false; again = false;
  stopWakeListeners?.(); stopWakeListeners = undefined;
  stopInkWake?.(); stopInkWake = undefined; heldForInk = null; inkHeldSince = 0;
  socket?.stop(); socket = undefined;
  realtimeStatus = 'suspended';
  if (timer) clearTimeout(timer);
  timer = null; dueAt = Infinity;
}

export async function resetCursor() {
  await setMeta("cursor", 0);
  await db.meta.delete("snapshot");
  requestSync(0);
}

/** One edit signal for each notebook represented in an applied pull batch, including tombstones. */
export function emitRemoteActivity(applied: Omit<Entity, "dirty">[], ownDevice = deviceId(), at = Date.now()) {
  const notebooks = new Map<string, Set<ActivityKind>>();
  const erased = new Map<string, string[]>();
  for (const e of applied) {
    const wall = Number(e.hlc.split("-")[0]);
    if (!Number.isFinite(wall) || wall < at - 120_000 || wall > at || hlcDevice(e.hlc) === ownDevice) continue;
    const kind = e.kind === 'textbox' ? 'text' : e.kind === 'stroke' || e.kind === 'image' ? 'stroke' : e.kind === 'section' ? 'section' : null;
    if (!kind) continue;
    const kinds = notebooks.get(e.notebookId) ?? new Set<ActivityKind>();
    kinds.add(kind); notebooks.set(e.notebookId, kinds);
    if (e.kind === 'stroke' && e.deleted) {
      // Appended in place: copying the list for each erased stroke was quadratic on a bulk erase.
      let ids = erased.get(e.notebookId);
      if (!ids) erased.set(e.notebookId, (ids = []));
      ids.push(e.id);
    }
  }
  for (const [notebookId, kinds] of notebooks) emitActivity({notebookId, source:'remote', kinds:[...kinds], at, ...(erased.has(notebookId) ? { erased: erased.get(notebookId) } : {})});
}

/** The leading rows whose JSON fits in `max` bytes; always at least the first. */
export function withinBytes<T>(rows: T[], max: number, overhead = 0): T[] {
  let used = overhead;
  const out: T[] = [];
  for (const r of rows) {
    // Its UTF-8 bytes as sent, and the comma before it.
    used += utf8Bytes(JSON.stringify(r)) + (out.length ? 1 : 0);
    if (out.length && used > max) break;
    out.push(r);
  }
  return out;
}
