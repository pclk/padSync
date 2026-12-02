import type { SyncConfig } from "./sync-policy";

// How much of Cloudflare's Workers Paid plan ($5 a month) one person uses under a sync configuration, for
// Settings → Performance. A model, not a meter: it simulates a typical study hour (bursts of strokes,
// some erasing, scrolling, a few AI questions), scales it to STUDY.hoursPerDay for a 30-day month, and adds
// what runs all day (the bridge's check-ins). Cloudflare's figures, from
// developers.cloudflare.com/{workers,durable-objects}/platform/pricing (read 2026-12-02):
// - Workers: 10 million requests and 30 million CPU ms a month included.
// - Durable Objects: 1 million requests and 400,000 GB-s a month included. Incoming WebSocket messages are
//   billed at 20:1; outgoing ones are free. With the hibernation API (the sync room uses it) an idle object
//   isn't billed for duration, so duration is only the time handlers run, at 128 MB.
// - SQLite in Durable Objects: 50 million rows written, 25 billion rows read and 5 GB stored a month included.
// Lecture videos go through the bridge's Cloudflare tunnel, which isn't Workers usage, so they aren't here.

export const PLAN = {
  workerRequests: 10_000_000,
  workerCpuMs: 30_000_000,
  doRequests: 1_000_000,
  doGbSeconds: 400_000,
  rowsWritten: 50_000_000,
  storageGb: 5,
} as const;

/** A typical person studying with padSync: an iPad they write on and a Mac that follows. */
export const STUDY = {
  hoursPerDay: 4,
  days: 30,
  devices: 2,
  strokesPerHour: 420,
  strokeSeconds: 0.7,
  /** Erases, lasso moves, recolours and text edits. */
  editsPerHour: 60,
  /** Scrolling on the iPad: this many stretches an hour, each this long. */
  scrollsPerHour: 30,
  scrollSeconds: 8,
  aiQuestionsPerDay: 10,
  aiReplySeconds: 45,
  bytesPerStroke: 2000,
} as const;

const WS_RATIO = 20;
const GB_PER_OBJECT = 0.128;
// Handler time in the room (ms): relaying a frame, applying a push, answering an API call.
const RELAY_MS = 0.5;
const PUSH_MS = 5;
const RPC_MS = 5;
const CPU_MS_PER_REQUEST = 2;
// SQLite rows written: each saved entity is its row and its sequence index; each push also moves the head.
const ROWS_PER_ENTITY = 2;
const ROWS_PER_PUSH = 1;
const ENTITIES_PER_EDIT = 2;

export interface Usage {
  key: keyof typeof PLAN;
  label: string;
  used: number;
  included: number;
  /** Share of the included amount, 0–1 and up. */
  share: number;
}

export interface Forecast {
  resources: Usage[];
  /** The resource closest to its included amount. */
  limit: Usage;
  /** Durable Object requests a month, by what causes them (the usual limit). */
  byFeature: { label: string; doRequests: number }[];
}

/**
 * Saves in one study hour: the first edit starts the wait (its delay), later ones join that batch and can only
 * bring it forward (sync.ts schedule). Returns the number of pushes and the entities they carry.
 */
export function savesPerHour(c: Pick<SyncConfig, "debounceMs" | "editSyncMs" | "followMs">) {
  const events: [t: number, delay: number, entities: number][] = [];
  const strokeGap = STUDY.strokeSeconds * 1000 + 300;
  const perBurst = Math.max(1, Math.round(STUDY.strokesPerHour / 60));
  for (let m = 0; m < 60; m++) {
    const start = m * 60_000;
    for (let i = 0; i < perBurst; i++) events.push([start + (i + 1) * strokeGap, c.debounceMs, 1]);
  }
  const editEvery = 3_600_000 / STUDY.editsPerHour;
  for (let i = 0; i < STUDY.editsPerHour; i++) events.push([i * editEvery + 30_000, Math.min(c.editSyncMs, c.debounceMs), ENTITIES_PER_EDIT]);
  const scrollEvery = 3_600_000 / STUDY.scrollsPerHour;
  for (let i = 0; i < STUDY.scrollsPerHour; i++) {
    const start = i * scrollEvery + 40_000;
    const end = start + STUDY.scrollSeconds * 1000;
    // the saved place: every 800 ms while scrolling, or once a second after it stops with live follow on
    if (c.followMs > 0) events.push([end + 1000, c.debounceMs, 1]);
    else for (let t = start; t <= end; t += 800) events.push([t, c.debounceMs, 1]);
  }
  events.sort((a, b) => a[0] - b[0]);
  let pushes = 0;
  let entities = 0;
  let due = Infinity;
  let batch = 0;
  for (const [t, delay, n] of events) {
    if (t >= due) {
      pushes++;
      entities += batch;
      batch = 0;
      due = Infinity;
    }
    due = Math.min(due, t + delay);
    batch += n;
  }
  if (batch) {
    pushes++;
    entities += batch;
  }
  return { pushes, entities };
}

export function forecastUsage(c: SyncConfig): Forecast {
  const hours = STUDY.hoursPerDay * STUDY.days;
  const perMonth = (perHour: number) => perHour * hours;

  // Socket messages from the devices (incoming, billed 20:1).
  const framesPerStroke = c.liveInkMs > 0 ? Math.ceil((STUDY.strokeSeconds * 1000) / c.liveInkMs) + 1 : 0;
  const inkMsgs = perMonth(STUDY.strokesPerHour * framesPerStroke);
  const viewMsgs = c.followMs > 0 ? perMonth(STUDY.scrollsPerHour * Math.ceil((STUDY.scrollSeconds * 1000) / c.followMs)) : 0;
  const saves = savesPerHour(c);
  const pushMsgs = perMonth(saves.pushes);
  // Each device: a safety poll every 10 minutes and an app ping every 25 s while open.
  const keepAliveMsgs = perMonth(STUDY.devices * (6 + 3600 / 25));

  // HTTP API calls: a Worker request and a call into the room each.
  const flushes = (STUDY.aiReplySeconds * 1000) / c.bridgeFlushMs;
  // each flush is one update from the bridge; the new text reaches the open chat in the room's frame
  // (worker/src/api/jobs.ts chatHint), so the chat fetches only at the start and end of a turn
  const aiCalls = STUDY.aiQuestionsPerDay * STUDY.days * (flushes + 4);
  // config refresh and chat list every 10 minutes while studying; the bridge's claims, address reports and
  // socket renewals around the clock; a few socket reconnects a day per device
  const backgroundCalls = perMonth(STUDY.devices * 6 + 6) + STUDY.days * 24 * (2 + 6 + 2);
  const connects = STUDY.days * STUDY.devices * 8;
  const httpCalls = aiCalls + backgroundCalls + connects;

  const incoming = inkMsgs + viewMsgs + pushMsgs + keepAliveMsgs;
  const doRequests = incoming / WS_RATIO + httpCalls;
  const handlerSeconds = ((inkMsgs + viewMsgs) * RELAY_MS + (pushMsgs + keepAliveMsgs) * PUSH_MS + httpCalls * RPC_MS) / 1000;
  const rowsWritten = perMonth(saves.entities * ROWS_PER_ENTITY + saves.pushes * ROWS_PER_PUSH) + STUDY.aiQuestionsPerDay * STUDY.days * flushes * ROWS_PER_ENTITY;
  const storageGb = (perMonth(STUDY.strokesPerHour) * STUDY.bytesPerStroke) / 1e9;

  const usage = (key: keyof typeof PLAN, label: string, used: number): Usage => ({ key, label, used, included: PLAN[key], share: used / PLAN[key] });
  const resources = [
    usage("doRequests", "Sync room requests", doRequests),
    usage("workerRequests", "Worker requests", httpCalls),
    usage("workerCpuMs", "Worker CPU time", httpCalls * CPU_MS_PER_REQUEST),
    usage("doGbSeconds", "Sync room compute", handlerSeconds * GB_PER_OBJECT),
    usage("rowsWritten", "Database writes", rowsWritten),
    usage("storageGb", "Storage added a month", storageGb),
  ];
  const limit = resources.reduce((a, b) => (b.share > a.share ? b : a));
  const byFeature = [
    { label: "Live strokes", doRequests: inkMsgs / WS_RATIO },
    { label: "Scroll follow", doRequests: viewMsgs / WS_RATIO },
    { label: "Saves", doRequests: pushMsgs / WS_RATIO },
    { label: "AI replies", doRequests: aiCalls },
    { label: "Background", doRequests: keepAliveMsgs / WS_RATIO + backgroundCalls + connects },
  ];
  return { resources, limit, byFeature };
}
