// Ported from ~/Repo/lectern/web/prefs.ts and web/sync.ts: player preferences, and resume points, watched marks,
// example ratings and "tighten here" pause overrides. The progress uses Lectern's own localStorage keys and syncs
// through the bridge's /api/state into the library's .lectern-state.json, so Lectern's player, padSync's Lecture
// tab and every device share it. localStorage stays the working copy, so a dropped tunnel loses nothing.
import { useCallback, useMemo, useState, useSyncExternalStore } from "react";
import { lecternFetch } from "../lectern";
import { DEFAULT_EDIT, type EditSettings } from "./edl";
import type { LocalPause } from "./pauses";

export interface Prefs {
  edit: EditSettings;
  /** auto = speed chosen per recording so kept speech runs at targetWpm */
  rateMode: "auto" | "manual";
  targetWpm: number;
  manualRate: number;
  subtitles: boolean;
  karaoke: boolean;
  panel: "chapters" | "examples" | "transcript" | "edits";
  /** pause when a worked example opened from a link finishes */
  stopAtExampleEnd: boolean;
  /** keep at most this many seconds of each pause between words; null = the pipeline's reviewed pauses */
  pauseMax: number | null;
  /** replay a worked example from its start when it ends, instead of pausing */
  loopExample: boolean;
  /** preferred lower-quality copy (e.g. 540); null = full quality */
  quality: number | null;
}

export const DEFAULT_PREFS: Prefs = {
  edit: DEFAULT_EDIT, rateMode: "auto", targetWpm: 250, manualRate: 1.5, subtitles: true, karaoke: true,
  panel: "chapters", stopAtExampleEnd: true, pauseMax: null, loopExample: false, quality: 540,
};
const PREFS_KEY = "padsync.lecture.prefs";

function read<T>(key: string, def: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...def, ...JSON.parse(raw) } : def;
  } catch {
    return def;
  }
}

function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage unavailable */ }
}

export function usePrefs(): [Prefs, (patch: Partial<Prefs>) => void] {
  const [prefs, setPrefs] = useState<Prefs>(() => {
    const p = read(PREFS_KEY, DEFAULT_PREFS);
    return { ...p, edit: { ...DEFAULT_EDIT, ...p.edit, keepCuts: [] } };
  });
  const update = useCallback((patch: Partial<Prefs>) => setPrefs((p) => {
    const next = { ...p, ...patch };
    // which individual cuts were switched back on is per recording, not a global preference
    write(PREFS_KEY, { ...next, edit: { ...next.edit, keepCuts: [] } });
    return next;
  }), []);
  return [prefs, update];
}

type Entry = { t: number; at: number; done?: boolean };
type Resume = Record<string, Entry>;
const RESUME_EVENT = "lectern:resume";

/**
 * Where each recording ("<module>/<id>") was left, and whether it counts as watched. `done` is set by reaching the
 * end or by hand, and only cleared by hand; the position is kept either way, so rewatching resumes too.
 */
export const resume = {
  all: (): Resume => read<Resume>("lectern.resume", {}),
  get: (key: string): Entry | undefined => resume.all()[key],
  save(all: Resume) {
    write("lectern.resume", all);
    window.dispatchEvent(new Event(RESUME_EVENT));
  },
  /** Save a position; `done` true marks watched, undefined keeps what it was. */
  set(key: string, t: number, done?: boolean) {
    const all = resume.all();
    all[key] = { t: Math.floor(t), at: Date.now(), done: done ?? all[key]?.done };
    resume.save(all);
  },
  mark(keys: string[], done: boolean) {
    const all = resume.all();
    for (const k of keys) all[k] = { t: all[k]?.t ?? 0, at: Date.now(), done };
    resume.save(all);
  },
  /** Forget position and watched state. */
  reset(keys: string[]) {
    const all = resume.all();
    for (const k of keys) delete all[k];
    resume.save(all);
  },
};

function subscribeResume(fn: () => void) {
  window.addEventListener(RESUME_EVENT, fn);
  window.addEventListener("storage", fn);
  return () => { window.removeEventListener(RESUME_EVENT, fn); window.removeEventListener("storage", fn); };
}
function resumeSnapshot() {
  try { return localStorage.getItem("lectern.resume") ?? ""; } catch { return ""; }
}

/** All resume entries, re-rendering when any changes (here or in another tab). */
export function useResume(): Resume {
  const raw = useSyncExternalStore(subscribeResume, resumeSnapshot, resumeSnapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => resume.all(), [raw]);
}

/** "Tighten here" overrides, per recording ("<module>/<id>"). */
export const localPauses = {
  get: (key: string): LocalPause[] => read<Record<string, LocalPause[]>>("lectern.localPauses", {})[key] ?? [],
  set(key: string, local: LocalPause[]) {
    const all = read<Record<string, LocalPause[]>>("lectern.localPauses", {});
    if (local.length) all[key] = local; else delete all[key];
    write("lectern.localPauses", all);
    window.dispatchEvent(new Event("lectern:localPauses"));
  },
};

export type Rating = "got" | "shaky" | "redo";
export const RATING_LABEL: Record<Rating, string> = { got: "✓ Got it", shaky: "~ Shaky", redo: "✗ Redo" };
const RATINGS_EVENT = "lectern:ratings";

/** How each worked example went ("<module>/<source>/<exampleId>"), for triaging the last days of revision. */
export const ratings = {
  all: (): Record<string, Rating> => read<Record<string, Rating>>("lectern.ratings", {}),
  set(key: string, r: Rating | null) {
    const all = ratings.all();
    if (r) all[key] = r; else delete all[key];
    write("lectern.ratings", all);
    window.dispatchEvent(new Event(RATINGS_EVENT));
  },
};

function subscribeRatings(fn: () => void) {
  window.addEventListener(RATINGS_EVENT, fn);
  window.addEventListener("storage", fn);
  return () => { window.removeEventListener(RATINGS_EVENT, fn); window.removeEventListener("storage", fn); };
}
function ratingsSnapshot() {
  try { return localStorage.getItem("lectern.ratings") ?? ""; } catch { return ""; }
}
export function useRatings(): Record<string, Rating> {
  const raw = useSyncExternalStore(subscribeRatings, ratingsSnapshot, ratingsSnapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => ratings.all(), [raw]);
}

function subscribeLocal(fn: () => void) {
  window.addEventListener("lectern:localPauses", fn);
  window.addEventListener("storage", fn);
  return () => { window.removeEventListener("lectern:localPauses", fn); window.removeEventListener("storage", fn); };
}
function localSnapshot() {
  try { return localStorage.getItem("lectern.localPauses") ?? ""; } catch { return ""; }
}
const NO_LOCAL: LocalPause[] = [];
/** One recording's "tighten here" overrides, re-rendering when they change (here, in another tab, or by sync). */
export function useLocalPauses(key: string): LocalPause[] {
  const raw = useSyncExternalStore(subscribeLocal, localSnapshot, localSnapshot);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => { const l = localPauses.get(key); return l.length ? l : NO_LOCAL; }, [raw, key]);
}

// ---------------------------------------------------------------------------------------------
// Sync with the bridge (Lectern's web/sync.ts, over lecternFetch).

const STORES = { resume: "lectern.resume", ratings: "lectern.ratings", local: "lectern.localPauses" } as const;
const EVENTS: Record<Store, string> = { resume: "lectern:resume", ratings: "lectern:ratings", local: "lectern:localPauses" };
type Store = keyof typeof STORES;
type SyncEntry = { v: unknown; at: number };
type State = Partial<Record<Store, Record<string, SyncEntry>>>;

const map = (s: Store): Record<string, unknown> => {
  try { return JSON.parse(localStorage.getItem(STORES[s]) ?? "{}") as Record<string, unknown>; } catch { return {}; }
};
/** What each entry looked like when last in step with the server (JSON), and when it changed. */
let known: Record<Store, Record<string, string>> = { resume: {}, ratings: {}, local: {} };
let stamps: Record<Store, Record<string, number>> = { resume: {}, ratings: {}, local: {} };
let started = false, timer = 0, applying = false;

function saveBook() {
  try {
    localStorage.setItem("lectern.syncStamps", JSON.stringify(stamps));
    localStorage.setItem("lectern.syncKnown", JSON.stringify(known));
  } catch { /* ignore */ }
}
/** The bookkeeping is shared by this browser's tabs: re-read it when another tab changes it. */
function loadBook() {
  try {
    stamps = { resume: {}, ratings: {}, local: {}, ...JSON.parse(localStorage.getItem("lectern.syncStamps") ?? "{}") };
    known = { resume: {}, ratings: {}, local: {}, ...JSON.parse(localStorage.getItem("lectern.syncKnown") ?? "{}") };
  } catch { /* fresh */ }
}

function apply(state: State) {
  applying = true;
  for (const s of Object.keys(STORES) as Store[]) {
    const entries = state[s] ?? {};
    const cur = map(s);
    let changed = false;
    for (const [k, e] of Object.entries(entries)) {
      if (e.at <= (stamps[s][k] ?? 0)) continue;
      // a local change still waiting to go out is newer than anything the server has: keep it
      if (k in known[s] && JSON.stringify(cur[k] ?? null) !== known[s][k]) continue;
      stamps[s][k] = e.at;
      if (e.v == null) delete cur[k]; else cur[k] = e.v;
      known[s][k] = JSON.stringify(e.v ?? null);
      changed = true;
    }
    if (changed) {
      try { localStorage.setItem(STORES[s], JSON.stringify(cur)); } catch { /* storage full or blocked */ }
      window.dispatchEvent(new Event(EVENTS[s]));
    }
  }
  saveBook();
  applying = false;
}

async function pull() {
  try {
    apply(await lecternFetch<State>("/api/state"));
  } catch { /* offline: keep working locally */ }
}

async function push(keepalive = false) {
  const patch: State = {};
  const now = Date.now();
  for (const s of Object.keys(STORES) as Store[]) {
    const cur = map(s);
    for (const k of new Set([...Object.keys(cur), ...Object.keys(known[s])])) {
      const j = JSON.stringify(cur[k] ?? null);
      if (j === (known[s][k] ?? "null")) continue;
      (patch[s] ??= {})[k] = { v: cur[k] ?? null, at: now };
    }
  }
  if (!Object.keys(patch).length) return;
  try {
    const next = await lecternFetch<State>("/api/state", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch), keepalive });
    // only now is it in step: a failed push leaves the diff in place for the next try. The server's stamps for
    // these entries arrive in the response (apply), so no device clock is ever compared.
    for (const s of Object.keys(patch) as Store[]) for (const [k, e] of Object.entries(patch[s]!)) known[s][k] = JSON.stringify(e.v ?? null);
    saveBook();
    apply(next);
  } catch { /* offline: the next change, focus or pull tries again */ }
}

const schedule = () => { if (applying) return; clearTimeout(timer); timer = window.setTimeout(() => void push(), 1500); };

/** Start syncing: pull first (so this device can't overwrite newer progress from another), then push what's new. */
export function startProgressSync() {
  if (started) return;
  started = true;
  loadBook();
  // Pull first: on a device that has never synced, `known` is empty, so the server's copy wins for entries both
  // have (apply only keeps local values that differ from a *known* synced value); then push what's left.
  void pull().then(() => push());
  window.addEventListener("storage", (e) => { if (e.key === "lectern.syncKnown" || e.key === "lectern.syncStamps") loadBook(); });
  window.addEventListener("pagehide", () => void push(true));
  for (const s of Object.keys(STORES) as Store[]) window.addEventListener(EVENTS[s], schedule);
  window.addEventListener("focus", () => void pull().then(() => push()));
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") void pull(); else void push(true); });
  window.setInterval(() => void pull(), 60_000);
}
