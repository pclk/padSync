// Each send also wakes every other open device to fetch, so one per stroke multiplied the requests.
export const DEFAULT_DEBOUNCE_MS = 2000;
export const MIN_DEBOUNCE_MS = 0;
export const MAX_DEBOUNCE_MS = 10000;
// Realtime normally wakes sync; this only paces devices whose realtime is down.
export const VISIBLE_POLL_MS = 5000;
export const HIDDEN_POLL_MS = 60000;
/** A device this many rows behind the room catches up from a snapshot (GET /api/sync/snapshot)
 *  instead of page by page. ios/PadSync/Sync/SyncEngine.swift keeps the same number. */
export const SNAPSHOT_GAP = 20_000;
export function validDebounce(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= MIN_DEBOUNCE_MS && value <= MAX_DEBOUNCE_MS;
}

export const SYNC_FIELDS = {
  debounceMs: { label: 'Send delay', min: 0, max: 10000, default: DEFAULT_DEBOUNCE_MS, help: 'Wait after the first local edit before sending a batch. Zero sends without an intentional delay.' },
  visiblePollMs: { label: 'Receive interval while visible', min: 0, max: 30000, default: VISIBLE_POLL_MS, help: 'How often each visible device checks for changes from the other device. Lower this to receive edits sooner. Zero checks again as soon as the previous request finishes.' },
  hiddenPollMs: { label: 'Receive interval while hidden', min: 0, max: 120000, default: HIDDEN_POLL_MS, help: 'Checks while the tab is hidden. Zero checks again after each completed request. iPadOS and browsers may throttle or suspend background tabs regardless of this value.' },
  retryBaseMs: { label: 'Initial retry delay', min: 0, max: 30000, default: 2000, help: 'Wait after a failed sync. Zero retries without an intentional delay. For positive values, repeated failures double this delay up to 60 seconds; returning online retries immediately.' },
  liveInkMs: { label: 'Live ink interval', min: 0, max: 1000, default: 0, help: 'While you write, send the stroke so far this often, so other devices show it before you lift the Pencil. Zero turns live ink off: a stroke shows once it is saved.' },
  bridgeFlushMs: { label: 'Reply streaming interval', min: 50, max: 2000, default: 250, help: 'How often the Mac bridge sends new reply text while an agent writes. Lower streams more smoothly; each send is one request.' },
  editSyncMs: { label: 'Erase and move delay', min: 0, max: 10000, default: DEFAULT_DEBOUNCE_MS, help: 'How soon erasing, lasso moves, recolouring and typed text are sent, instead of waiting for the send delay.' },
  followMs: { label: 'Scroll follow interval', min: 0, max: 2000, default: 0, help: 'While the iPad scrolls, send where it is this often over the sync socket, so a following Mac scrolls with it. Zero sends the saved position instead, about once a second.' },
  followIdleMs: { label: 'Follow after', min: 1000, max: 60000, default: 15000, help: 'A following Mac waits this long after its own last click, scroll or key before it follows the iPad again.' },
} as const;
export type SyncConfig = { [K in keyof typeof SYNC_FIELDS]: number };
export const DEFAULT_SYNC_CONFIG: SyncConfig = { debounceMs: DEFAULT_DEBOUNCE_MS, visiblePollMs: VISIBLE_POLL_MS, hiddenPollMs: HIDDEN_POLL_MS, retryBaseMs: 2000, liveInkMs: 0, bridgeFlushMs: 250, editSyncMs: DEFAULT_DEBOUNCE_MS, followMs: 0, followIdleMs: 15000 };

/** The choices Settings → Performance offers for each everyday field, fastest first. A value set by
 *  hand that isn't one of them shows as "Custom". */
export const SYNC_CHOICES = {
  liveInkMs: { label: 'Stroke sync', help: 'How strokes reach your other devices while you write.', options: [[33, '30 fps'], [66, '15 fps'], [0, 'Per lift']] },
  debounceMs: { label: 'Save delay', help: 'How long after you stop before a batch is saved and sent.', options: [[50, 'Instant'], [250, '¼ s'], [1000, '1 s'], [2000, '2 s']] },
  editSyncMs: { label: 'Erase and move', help: 'Erasing, lasso moves, recolouring and typed text.', options: [[0, 'Instant'], [250, '¼ s'], [2000, 'With saves']] },
  followMs: { label: 'Scroll follow', help: 'How a following Mac keeps up with the iPad scrolling.', options: [[33, '30 fps'], [100, '10 fps'], [250, '4 fps'], [0, 'Every second']] },
  followIdleMs: { label: 'Follow after', help: 'How long the Mac waits after you use it before it follows the iPad again.', options: [[3000, '3 s'], [8000, '8 s'], [15000, '15 s'], [30000, '30 s']] },
  bridgeFlushMs: { label: 'AI replies', help: 'How often reply text streams in while an agent writes.', options: [[100, '0.1 s'], [250, '¼ s'], [500, '½ s'], [1000, '1 s']] },
} as const satisfies Partial<Record<keyof SyncConfig, { label: string; help: string; options: readonly (readonly [number, string])[] }>>;
export type ChoiceField = keyof typeof SYNC_CHOICES;

/** Performance presets: the fields that trade requests for speed. Polling and retries stay as set;
 * with the socket open, polling is only a safety net. */
export const SYNC_PRESETS = {
  saver: { label: 'Saver', help: 'Fewest requests. Strokes show on other devices when you lift the Pencil and save 2 s after you stop; the Mac follows about once a second.', config: { debounceMs: 2000, liveInkMs: 0, editSyncMs: 2000, followMs: 0, bridgeFlushMs: 500 } },
  balanced: { label: 'Balanced', help: 'Strokes show as you write at 15 fps, erasing at once, and the Mac scrolls with the iPad at 10 fps.', config: { debounceMs: 250, liveInkMs: 66, editSyncMs: 0, followMs: 100, bridgeFlushMs: 250 } },
  fast: { label: 'Fast', help: 'Everything live at 30 fps and saved at once. Still well inside the plan for one person.', config: { debounceMs: 50, liveInkMs: 33, editSyncMs: 0, followMs: 33, bridgeFlushMs: 100 } },
} as const satisfies Record<string, { label: string; help: string; config: Partial<SyncConfig> }>;
export type SyncPreset = keyof typeof SYNC_PRESETS;
/** The preset these settings match, or null when they were set by hand. */
export function presetOf(config: SyncConfig): SyncPreset | null {
  for (const [name, p] of Object.entries(SYNC_PRESETS) as [SyncPreset, (typeof SYNC_PRESETS)[SyncPreset]][]) {
    if ((Object.keys(p.config) as (keyof SyncConfig)[]).every(k => config[k] === p.config[k as keyof typeof p.config])) return name;
  }
  return null;
}
export const FAST_SYNC_CONFIG: SyncConfig = { ...DEFAULT_SYNC_CONFIG, debounceMs: 50 };
export function validSyncField(key: keyof SyncConfig, value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= SYNC_FIELDS[key].min && value <= SYNC_FIELDS[key].max;
}
export function normalizeSyncConfig(value: Partial<SyncConfig>): SyncConfig {
  const result = { ...DEFAULT_SYNC_CONFIG };
  for (const key of Object.keys(SYNC_FIELDS) as (keyof SyncConfig)[]) {
    if (validSyncField(key, value[key])) result[key] = value[key]!;
  }
  return result;
}

/** Replay a local edit trace with the actual first-edit coalescing policy. No network latency,
 * pagination, retries or visibility transitions: request counts, not CPU or billing predictions. */
export function replaySyncRequests(edits: readonly number[], start: number, end: number, debounceMs: number, pollMs = VISIBLE_POLL_MS) {
  // With zero polling, request count depends on response time, which this model omits.
  if (pollMs <= 0) return Infinity;
  let due = start + pollMs, requests = 0;
  for (const edit of edits) {
    if (edit < start || edit > end) continue;
    while (due <= edit) { requests++; due += pollMs; }
    due = Math.min(due, edit + debounceMs);
  }
  while (due <= end) { requests++; due += pollMs; }
  return requests;
}
