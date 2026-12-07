import Dexie, { type Table } from "dexie";
import { isGuest } from "./guest";
import type { DeviceKind, Entity, PadEvent } from "./types";

export interface Meta {
  key: string;
  value: unknown;
}

/** An earlier version of a row, kept when a local write replaced it (src/lib/history.ts, FT-014). */
export interface Revision {
  entityId: string;
  kind: Entity["kind"];
  notebookId: string;
  parentId: string;
  data: unknown;
  hlc: string;
  deleted: 0 | 1;
  savedAt: number;
}

class PadDB extends Dexie {
  entities!: Table<Entity, string>;
  events!: Table<PadEvent, string>;
  meta!: Table<Meta, string>;
  revisions!: Table<Revision, [string, string]>;

  constructor() {
    // Guest mode (guest.ts) keeps its notebooks apart, so they can never sync into an account.
    super(isGuest() ? "padsync-guest" : "padsync");
    this.version(1).stores({
      entities: "id, kind, dirty, [notebookId+kind], [parentId+kind]",
      events: "id, synced, notebookId, sectionId, t",
      meta: "key",
    });
    // Erased ink is kept forever (soft delete), so the per-section queries that re-run on every
    // stroke read only live rows via [parentId+kind+deleted]. [sectionId+type] lets the side
    // panel count a section's visits without scanning its events.
    this.version(2).stores({
      entities: "id, kind, dirty, [notebookId+kind], [parentId+kind], [parentId+kind+deleted]",
      events: "id, synced, notebookId, sectionId, t, [sectionId+type]",
    });
    // [notebookId+hlc] answers "when was this notebook last edited" by reading its newest row
    // (see lastEditedTimes in store.ts) instead of scanning every stroke.
    this.version(3).stores({
      entities: "id, kind, dirty, [notebookId+kind], [parentId+kind], [parentId+kind+deleted], [notebookId+hlc]",
    });
    // [kind+deleted+notebookId]: which notebooks have live rows of a kind (cards: the deck picker),
    // and how many each (the library's page counts), from index keys alone, without reading a row.
    this.version(4).stores({
      entities: "id, kind, dirty, [notebookId+kind], [parentId+kind], [parentId+kind+deleted], [notebookId+hlc], [kind+deleted+notebookId]",
    });
    // [notebookId+kind+hlc]: a notebook's newest row of a kind, so "last edited" skips review
    // states and presence without walking past them.
    this.version(5).stores({
      entities: "id, kind, dirty, [notebookId+kind], [parentId+kind], [parentId+kind+deleted], [notebookId+hlc], [kind+deleted+notebookId], [notebookId+kind+hlc]",
    });
    // Page history (src/lib/history.ts): the versions local writes replaced, by row, by page, by age.
    this.version(6).stores({
      revisions: "[entityId+hlc], [entityId+savedAt], parentId, savedAt",
    });
  }
}

export const db = new PadDB();

export async function getMeta<T>(key: string): Promise<T | undefined> {
  return (await db.meta.get(key))?.value as T | undefined;
}

export async function setMeta(key: string, value: unknown) {
  await db.meta.put({ key, value });
}

let cachedDevice: string | null = null;

/** Stable per-browser id, used in clocks, events and presence. */
export function deviceId(): string {
  if (cachedDevice) return cachedDevice;
  try {
    cachedDevice = localStorage.getItem("padsync.device");
  } catch {}
  if (!cachedDevice) {
    cachedDevice = Math.random().toString(36).slice(2, 10);
    try {
      localStorage.setItem("padsync.device", cachedDevice);
    } catch {}
  }
  return cachedDevice;
}

/** This tab, among others in the same browser (they share deviceId): a few characters made once per page load. */
const TAB = Math.random().toString(36).slice(2, 6).padEnd(4, "0");

/** Who stamps this tab's clocks: `<deviceId>.<tab>`. Two tabs writing in the same millisecond get
 *  different stamps, so the room never takes one tab's write for a retry of the other's.
 *  hlcDevice (activity.ts) reads the device back without the tab. */
export function writerId(): string {
  return `${deviceId()}.${TAB}`;
}

export function deviceKind(): DeviceKind {
  if (typeof navigator === "undefined") return "desktop";
  // iPadOS reports itself as a Mac; touch points give it away.
  const isIpad = /iPad/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (isIpad) return "ipad";
  // The iPhone (plan D7): its own settings copy and presence; nothing follows it as an iPad.
  return /iPhone|iPod/.test(navigator.userAgent) ? "phone" : "desktop";
}
