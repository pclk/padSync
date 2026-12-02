// Measured sync lags, for Settings → Performance. Each device keeps the lags it can see:
// - "ink": a live-ink point drawn on another device until it is drawn here (on the receiving device),
// - "follow": the iPad scrolling until a following Mac hears where it went (on the Mac),
// - "save": an edit made here until the room has it (on the device that edited),
// - "edit": another device's saved edit until it is here (rows arriving; uses that device's clock).
// Cross-device lags use the room's clock (sync-socket serverNow), so the two devices' clocks needn't agree.
// Samples are kept in localStorage for a day, so the Settings page can show what the notebook measured.

export type LagKind = "ink" | "follow" | "save" | "edit";
const KEY = "padsync.lags";
const KEEP_MS = 24 * 3_600_000;
const MAX = 200;
type Store = Partial<Record<LagKind, [at: number, ms: number][]>>;

let cache: Store | null = null;
let dirty = false;
let timer: ReturnType<typeof setTimeout> | undefined;

function load(): Store {
  if (cache) return cache;
  try {
    cache = JSON.parse(localStorage.getItem(KEY) ?? "{}") as Store;
  } catch {
    cache = {};
  }
  return cache;
}

function save() {
  dirty = false;
  try {
    localStorage.setItem(KEY, JSON.stringify(cache ?? {}));
  } catch { /* storage full or blocked: the numbers are a convenience */ }
}

/** One measured lag. Implausible values (clocks not lined up yet, a device waking from sleep) are dropped. */
export function recordLag(kind: LagKind, ms: number, now = Date.now()) {
  if (!Number.isFinite(ms) || ms < 0 || ms > 60_000) return;
  const s = load();
  const list = (s[kind] ??= []);
  list.push([now, Math.round(ms)]);
  if (list.length > MAX) list.splice(0, list.length - MAX);
  // written at most every few seconds: live ink records many samples a second
  if (!dirty) {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(save, 3000);
  }
}

export interface LagStats {
  n: number;
  median: number;
  p95: number;
}

/** Median and 95th percentile of the last day's samples, or null with none. */
export function lagStats(kind: LagKind, now = Date.now()): LagStats | null {
  if (!dirty) cache = null; // another tab (the notebook) may have written since
  const list = (load()[kind] ?? []).filter(([at]) => now - at < KEEP_MS).map(([, ms]) => ms).sort((a, b) => a - b);
  if (!list.length) return null;
  const at = (q: number) => list[Math.min(list.length - 1, Math.floor(q * list.length))];
  return { n: list.length, median: at(0.5), p95: at(0.95) };
}

/** Forget every sample (Settings' reset). */
export function clearLags() {
  cache = {};
  save();
}
