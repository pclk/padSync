import { emitActivity, hlcDevice, isInking, onInkEnd, type ActivityKind } from "./activity";
import { deviceId } from "./db";
import { beginSyncDebugRequest, debugNow, parseServerTiming, recordNetworkTiming, recordRemoteApplied, recordSyncDebug, syncDebugEnabled, updateSyncDebugRequest } from "./sync-debug";
import { startRealtime, type RealtimeStatus } from "./sync-realtime";
import { SocketSyncError, startSyncSocket, type RowsMessage, type SyncSocket } from "./sync-socket";
import { NATIVE_COVER_EVENT, pageShown } from "./native";
import { DEFAULT_DEBOUNCE_MS, validDebounce, DEFAULT_SYNC_CONFIG, normalizeSyncConfig, type SyncConfig } from "./sync-policy";
import { db, getMeta, setMeta } from "./db";
import { hlcObserve } from "./hlc";
import type { Entity } from "./types";

// Offline-first sync. Local writes land in IndexedDB marked dirty; this engine pushes them
// (debounced) and pulls everything the server has seen since our cursor. The same request does
// both, so one round trip per tick. It goes over the socket to the sync room (sync-socket.ts),
// which also sends other devices' rows straight down, so polling is only a rare safety net.
// Without a socket (offline at first, or blocked) the request goes over HTTP instead.

export type SyncStatus = "idle" | "syncing" | "synced" | "offline" | "local-only" | "needs-login" | "error";

let realtimeStatus: RealtimeStatus = 'connecting';
let stopRealtime: (() => void) | undefined;
let socket: SyncSocket | undefined;
// The room delivers every row in order and a gap is noticed (applyRows), so with the socket live a
// poll only guards against a bug; it costs a socket message, not a function call.
const SOCKET_POLL_MS = 10 * 60_000;
const SOCKET_WAIT_MS = 2000;
let stopWakeListeners: (() => void) | undefined;
const REALTIME_RECOVERY_MS = 30000;
// A device following the iPad can't wait half a minute when a notification goes missing (Neon resets
// its realtime pipeline on any catalog change, and a subscription can look live through it).
const FOLLOW_RECOVERY_MS = 5000;
let following = false;
// Every poll reaches Postgres, and anything more often than every 5 minutes keeps Neon from scaling
// to zero. So once nothing has happened here for a while (no local edit, no incoming change), polls
// slow right down. Realtime still wakes sync at once; without it, a change is noticed late.
const IDLE_AFTER_MS = 5 * 60_000;
const IDLE_POLL_MS = 10 * 60_000;
let activeAt = Date.now();
function pollDelay() {
  const configured = typeof document === 'undefined' || pageShown() ? config.visiblePollMs : config.hiddenPollMs;
  const recovery = socket ? SOCKET_POLL_MS : following ? FOLLOW_RECOVERY_MS : REALTIME_RECOVERY_MS;
  const delay = realtimeStatus === 'live' ? Math.max(recovery, configured) : configured;
  return Date.now() - activeAt > IDLE_AFTER_MS ? Math.max(delay, IDLE_POLL_MS) : delay;
}
/** Set while this device is following the iPad's place in an open notebook. */
export function setSyncFollowing(value: boolean) {
  if (following === value) return;
  following = value;
  if (started) schedule(pollDelay());
}
let debounceMs = DEFAULT_DEBOUNCE_MS;
let config = { ...DEFAULT_SYNC_CONFIG };
const INK_HOLD_MAX_MS = 3000;
let inkHeldSince = 0;
let heldForInk: string | null = null;
let stopInkWake: (() => void) | undefined;
// Strokes are a few KB each; keep requests well under Vercel's 4.5 MB body limit.
const ENTITY_BATCH = 100;
/** Pasted images ride in their rows: a push also stops once its rows pass this size. */
const PUSH_BYTES = 2_500_000;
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
let localFailures = 0;
let retryAt = 0;
let configCheckedAt = -Infinity;
// Timing changes rarely; coming back online or into view refreshes it sooner.
const CONFIG_REFRESH_MS = 10 * 60_000;
// The server cursor after the last applied pull, and the newest seq a notification announced while
// a request was in flight. Every push echoes back as a notification; its own response already
// moved the cursor past it, so fetching again would only bring back nothing.
let syncedCursor = -1;
let notifiedSeq = 0;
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
export function setSyncConfig(value: Partial<SyncConfig>) {
  config = normalizeSyncConfig({ ...config, ...value });
  debounceMs = config.debounceMs;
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
  return { status, lastSyncedAt, failures, retryAt, at: Date.now() };
}

export function subscribeSync(fn: () => void) {
  listeners.add(fn);
  return () => listeners.delete(fn);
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
export function requestSync(delay?: number, reason = delay === undefined ? "local edit" : "manual") {
  activeAt = Date.now();
  if (typeof window === "undefined") return;
  if (delay === undefined) record(editTimes);
  recordSyncDebug("trigger", "Sync requested", { trigger: reason, delayMs: delay ?? debounceMs });
  schedule(delay ?? debounceMs, reason);
}
/** A realtime notification, with the newest seq it announced when the hint carried one. */
function notified(seq?: number) {
  if (seq !== undefined && seq <= syncedCursor) {
    recordSyncDebug("trigger", "Realtime notification already synced", { seq, cursor: syncedCursor });
    return;
  }
  // The request in flight may be the push that caused it; decide once its response is in.
  if (seq !== undefined && running) { notifiedSeq = Math.max(notifiedSeq, seq); return; }
  requestSync(0, "realtime notification");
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
  socket = startSyncSocket({
    onRows: msg => { void applyRows(msg); },
    onStatus: realtimeChanged,
    onNeedsLogin: () => setStatus("needs-login"),
    // This deployment still syncs through Postgres. Deferred, so `socket` is assigned first.
    onDisabled: () => queueMicrotask(() => {
      socket?.stop(); socket = undefined;
      if (started && !stopRealtime) stopRealtime = startRealtime(notified, realtimeChanged);
    }),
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
  window.addEventListener(NATIVE_COVER_EVENT, visible);
  stopWakeListeners = () => {
    window.removeEventListener("online", wake);
    document.removeEventListener('visibilitychange', stateChanged);
    window.removeEventListener('focus', stateChanged);
    window.removeEventListener('blur', stateChanged);
    window.removeEventListener('offline', stateChanged);
    document.removeEventListener("visibilitychange", visible);
    window.removeEventListener(NATIVE_COVER_EVENT, visible);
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
      more = await syncOnce(context);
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
    const pending = again || notifiedSeq > syncedCursor;
    again = false; notifiedSeq = 0;
    if (current !== generation) {
      // A stopped run may finish its acknowledgement, but must not continue draining.
      if (started) schedule(0, "restart");
    } else if (pending) schedule(0, "follow-up");
    else if (started) schedule(retryAt ? Math.max(0, retryAt - Date.now()) : pollDelay(), retryAt ? "retry" : pageShown() ? "visible poll" : "hidden poll");
  }
}

/** One push+pull round trip; true when there is more to do. Exported for tests. */
export async function syncOnce(context = { trigger: "manual", queueMs: 0, timerLateMs: 0 }): Promise<boolean> {
  const trace = beginSyncDebugRequest(context.trigger, context.queueMs, context.timerLateMs);
  const began = debugNow();
  let phaseStart = began;
  let completed = false;
  try {
    if (!navigator.onLine) {
      setStatus("offline");
      return false;
    }
    const [unsized, events, since] = await Promise.all([
      db.entities.where("dirty").equals(1).limit(ENTITY_BATCH).toArray(),
      db.events.where("synced").equals(0).limit(EVENT_BATCH).toArray(),
      getMeta<number>("cursor").then((c) => c ?? 0),
    ]);
    const dirty = withinBytes(unsized, PUSH_BYTES);
    updateSyncDebugRequest(trace, { readMs: debugNow() - phaseStart, pushed: dirty.length, events: events.length, since, phase: 'Encode request' });
    if (status !== "synced" || dirty.length || events.length) setStatus("syncing");
    phaseStart = debugNow();
    const request = {
      since, changes: dirty.map(e => ({ ...e, dirty: undefined })),
      events: events.map(e => ({ ...e, synced: undefined })),
    };
    const payload = JSON.stringify(request);
    updateSyncDebugRequest(trace, { encodeMs: debugNow() - phaseStart, uploadBytes: payload.length, phase: 'Round trip' });

    record(requestTimes);
    let body: { changes: Omit<Entity, "dirty">[]; cursor: number; more: boolean } | undefined;
    // On start or wake the socket is usually a moment from open; a sync over it costs no function call.
    await socket?.ready(SOCKET_WAIT_MS);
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
      let res: Response;
      try {
        phaseStart = debugNow();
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
      body = (await res.json()) as { changes: Omit<Entity, "dirty">[]; cursor: number; more: boolean };
      recordNetworkTiming(trace, fetchStart);
    }
    const reply = body;
    updateSyncDebugRequest(trace, { decodeMs: debugNow() - phaseStart, pulled: reply.changes.length, cursor: reply.cursor, more: reply.more, phase: 'Apply to IndexedDB' });
    phaseStart = debugNow();
    let applied: typeof reply.changes = [];
    let cursor = reply.cursor;
    await db.transaction("rw", db.entities, db.events, db.meta, async () => {
      // Clear dirty only if the row was not rewritten while the request was in flight.
      const current = await db.entities.bulkGet(dirty.map((e) => e.id));
      const acked = dirty.filter((sent, i) => current[i]?.hlc === sent.hlc);
      if (acked.length) await db.entities.bulkUpdate(acked.map((e) => ({ key: e.id, changes: { dirty: 0 as const } })));
      if (events.length) await db.events.bulkUpdate(events.map((e) => ({ key: e.id, changes: { synced: 1 as const } })));
      if (reply.changes.length) {
        const locals = await db.entities.bulkGet(reply.changes.map((r) => r.id));
        const newer = reply.changes.filter((remote, i) => {
          hlcObserve(remote.hlc);
          const local = locals[i];
          return !local || remote.hlc > local.hlc;
        });
        applied = newer;
        if (newer.length) await db.entities.bulkPut(newer.map((r) => ({ ...r, dirty: 0 as const })));
      }
      // Rows the room sent while this request was out may have moved the cursor past this reply's.
      // Both only ever cover everything up to themselves, so the larger is the one to keep.
      cursor = Math.max((await getMeta<number>("cursor")) ?? 0, reply.cursor);
      await db.meta.put({ key: "cursor", value: cursor });
    });
    syncedCursor = cursor;

    const sentContent = dirty.filter(e => e.kind !== "presence");
    const sentWalls = sentContent.map(e => Number(e.hlc.split("-")[0])).filter(Number.isFinite);
    updateSyncDebugRequest(trace, { applyMs: debugNow() - phaseStart, applied: applied.length, pushedContent: sentContent.length, sendAgeMs: sentWalls.length ? Date.now() - Math.min(...sentWalls) : undefined, phase: 'Done' });
    recordRemoteApplied(trace, applied);
    if (applied.length) activeAt = Date.now();
    if (applied.some(e => e.kind === "stroke" || e.kind === "textbox" || e.kind === "section")) emitRemoteActivity(applied);
    completed = true;
    setStatus("synced");
    return reply.more || unsized.length === ENTITY_BATCH || dirty.length < unsized.length || events.length === EVENT_BATCH;
  } catch (error) {
    updateSyncDebugRequest(trace, { phase: `Error during ${trace?.phase ?? 'sync'} (${error instanceof Error ? error.name : 'unknown'})` });
    throw error;
  } finally {
    updateSyncDebugRequest(trace, { totalMs: debugNow() - began, ...(!completed && !trace?.phase.startsWith("Error") ? { phase: `${trace?.phase ?? "Failed"} · ${status}` } : {}) });
    if (trace && syncDebugEnabled()) recordSyncDebug('request', completed ? 'Sync completed' : 'Sync failed', { request: trace.id, trigger: trace.trigger, status, durationMs: debugNow() - began });
  }
}

/** Another device's push, sent down the socket: every row in (from, to]. Applied only when it
 * continues straight on from our cursor; after a gap (a closed socket, a lost frame) a normal
 * sync fetches what's missing instead. Exported for tests. */
export async function applyRows(msg: RowsMessage) {
  let applied: RowsMessage["changes"] = [];
  let gap = false;
  try {
    await db.transaction("rw", db.entities, db.meta, async () => {
      const cursor = (await getMeta<number>("cursor")) ?? 0;
      if (msg.to <= cursor) return;
      if (msg.from > cursor) { gap = true; return; }
      const locals = await db.entities.bulkGet(msg.changes.map(r => r.id));
      applied = msg.changes.filter((remote, i) => {
        hlcObserve(remote.hlc);
        const local = locals[i];
        return !local || remote.hlc > local.hlc;
      });
      if (applied.length) await db.entities.bulkPut(applied.map(r => ({ ...r, dirty: 0 as const })));
      await db.meta.put({ key: "cursor", value: msg.to });
    });
  } catch {
    requestSync(0, "socket rows failed to apply");
    return;
  }
  recordSyncDebug("realtime", gap ? "Socket rows after a gap" : "Socket rows", { from: msg.from, to: msg.to, rows: msg.changes.length, applied: applied.length });
  if (gap) { requestSync(0, "socket gap"); return; }
  syncedCursor = Math.max(syncedCursor, msg.to);
  if (!applied.length) return;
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
  stopRealtime?.(); stopRealtime = undefined;
  socket?.stop(); socket = undefined;
  realtimeStatus = 'suspended';
  if (timer) clearTimeout(timer);
  timer = null; dueAt = Infinity;
}

export async function resetCursor() {
  await setMeta("cursor", 0);
  syncedCursor = -1;
  requestSync(0);
}

/** One edit signal for each notebook represented in an applied pull batch, including tombstones. */
export function emitRemoteActivity(applied: Omit<Entity, "dirty">[], ownDevice = deviceId(), at = Date.now()) {
  const notebooks = new Map<string, Set<ActivityKind>>();
  for (const e of applied) {
    const wall = Number(e.hlc.split("-")[0]);
    if (!Number.isFinite(wall) || wall < at - 120_000 || wall > at || hlcDevice(e.hlc) === ownDevice) continue;
    const kind = e.kind === 'textbox' ? 'text' : e.kind === 'stroke' || e.kind === 'image' ? 'stroke' : e.kind === 'section' ? 'section' : null;
    if (!kind) continue;
    const kinds = notebooks.get(e.notebookId) ?? new Set<ActivityKind>();
    kinds.add(kind); notebooks.set(e.notebookId, kinds);
  }
  for (const [notebookId, kinds] of notebooks) emitActivity({notebookId, source:'remote', kinds:[...kinds], at});
}

/** The leading rows whose JSON fits in `max` bytes; always at least the first. */
export function withinBytes<T>(rows: T[], max: number): T[] {
  let used = 0;
  const out: T[] = [];
  for (const r of rows) {
    used += JSON.stringify(r).length;
    if (out.length && used > max) break;
    out.push(r);
  }
  return out;
}
