import { db } from "./db";
import { hlcWall } from "./hlc";
import { HISTORY_KINDS, pruneRevisions } from "./revisions";
import { PageInk, type PageRow } from "./page-ink";
import { pageOf, type PageOpening } from "./page-opening";
import { everOnPage, putEntities } from "./store";
import type { Entity, ImageData, SectionData, StrokeData, TextBoxData } from "./types";

// A page's history (FT-014): every version known of the page and what's on it — rows as they are
// now (erased ones too: they're kept), versions local writes replaced (db.revisions), and, signed
// in, what the room kept (GET /api/notebooks/:id/history). The page can be seen as it was at any
// of those moments, and chosen items brought back: each written again under its own id with a new
// stamp, so it wins on every device and nothing else on the page is touched.

export interface Version {
  id: string;
  kind: Entity["kind"];
  notebookId: string;
  parentId: string;
  data: unknown;
  hlc: string;
  deleted: 0 | 1;
}

export interface SectionHistory {
  sectionId: string;
  /** Every version, oldest first (by stamp); one per row and stamp. */
  versions: Version[];
  /** The rows as they are now, by id (the newest version of each). */
  current: Map<string, Version>;
  /** The moments the page changed, oldest first (wall-clock ms of each stamp). */
  moments: number[];
}

/** A row whose version at the chosen moment isn't what's there now: what can be brought back. */
export interface Restorable {
  id: string;
  kind: Entity["kind"];
  /** What happened to it since: erased/deleted, or changed (moved, recoloured, edited). */
  change: "deleted" | "changed";
  /** The version to bring back. */
  version: Version;
  label: string;
  /** The line of the drop-down it's on. */
  line?: string;
}

const PAGE_KINDS = [...HISTORY_KINDS].filter((k) => k !== "section");

type Remote = (notebookId: string, sectionId: string) => Promise<Version[] | null>;

/** The room's copy of the page's history; null when there's none to ask (signed out, offline). */
export const fetchRemoteHistory: Remote = async (notebookId, sectionId) => {
  try {
    const r = await fetch(`/api/notebooks/${encodeURIComponent(notebookId)}/history?sectionId=${encodeURIComponent(sectionId)}`, { cache: "no-store" });
    if (!r.ok) return null;
    const body = (await r.json()) as { current: Version[]; revisions: Version[] };
    return [...body.current, ...body.revisions];
  } catch {
    return null;
  }
};

const wall = (hlc: string) => hlcWall(hlc) ?? 0;

/** Everything known about the page's past, local and (when it answers) the room's. */
export async function listSectionHistory(notebookId: string, sectionId: string, remote: Remote = fetchRemoteHistory): Promise<SectionHistory> {
  void pruneRevisions().catch(() => {});
  const [section, children, kept, fromRoom] = await Promise.all([
    db.entities.get(sectionId),
    Promise.all(PAGE_KINDS.map((k) => everOnPage(sectionId, k))).then((all) => all.flat()),
    Promise.all([db.revisions.where("parentId").equals(sectionId).toArray(), db.revisions.where("parentId").between(`fold-${sectionId}-`, `fold-${sectionId}.`).filter((r) => pageOf(r.parentId) === sectionId).toArray(), db.revisions.where("[entityId+savedAt]").between([sectionId, -Infinity], [sectionId, Infinity]).toArray()]),
    remote(notebookId, sectionId),
  ]);
  const byKey = new Map<string, Version>();
  const add = (v: Version) => {
    if (v.notebookId !== notebookId || !v.hlc) return;
    byKey.set(`${v.id}@${v.hlc}`, v);
  };
  for (const r of [...(section ? [section] : []), ...children]) add({ id: r.id, kind: r.kind, notebookId: r.notebookId, parentId: r.parentId, data: r.data, hlc: r.hlc, deleted: r.deleted });
  for (const r of kept.flat()) add({ id: r.entityId, kind: r.kind, notebookId: r.notebookId, parentId: r.parentId, data: r.data, hlc: r.hlc, deleted: r.deleted });
  for (const v of fromRoom ?? []) if (HISTORY_KINDS.has(v.kind)) add(v);
  const versions = [...byKey.values()].sort((a, b) => (a.hlc < b.hlc ? -1 : a.hlc > b.hlc ? 1 : 0));
  const current = new Map<string, Version>();
  for (const v of versions) current.set(v.id, v);
  const moments = [...new Set(versions.map((v) => wall(v.hlc)))].sort((a, b) => a - b);
  return { sectionId, versions, current, moments };
}

/** Each row as it was at `at` (ms): its newest version stamped then or before. Rows made later are absent. */
export function stateAt(h: SectionHistory, at: number): Map<string, Version> {
  const out = new Map<string, Version>();
  for (const v of h.versions) if (wall(v.hlc) <= at) out.set(v.id, v);
  return out;
}

/** The page as it was at `at`: what was there then (erased ink and deleted notes left out). What was written
 *  on something a drop-down opened shows where it is with that open, given how the page opens (page-opening.ts). */
export function previewSnapshotAt(h: SectionHistory, at: number, opening: PageOpening | null = null) {
  const rows = [...stateAt(h, at).values()].filter((v) => !v.deleted);
  const ink = new PageInk(h.sectionId, opening?.showing(rows.filter((v) => v.id !== h.sectionId && v.parentId !== h.sectionId).map((v) => v.parentId)) ?? null);
  const live = rows.flatMap((v) => (v.id === h.sectionId ? v : (ink.shown(v as unknown as PageRow) as unknown as Version | null) ?? []));
  return {
    section: live.find((v) => v.id === h.sectionId) as (Version & { data: SectionData }) | undefined,
    strokes: live.filter((v) => v.kind === "stroke") as (Version & { data: StrokeData })[],
    textboxes: live.filter((v) => v.kind === "textbox") as (Version & { data: TextBoxData })[],
    images: live.filter((v) => v.kind === "image") as (Version & { data: ImageData })[],
  };
}

const same = (a: Version, b: Version) => a.deleted === b.deleted && a.parentId === b.parentId && JSON.stringify(a.data) === JSON.stringify(b.data);

function label(v: Version) {
  switch (v.kind) {
    case "textbox": return `Note “${String((v.data as TextBoxData).text ?? "").split("\n")[0].slice(0, 40) || "(empty)"}”`;
    case "stroke": return "Stroke";
    case "image": return "Picture";
    case "section": return `Page${(v.data as SectionData).title ? ` “${(v.data as SectionData).title}”` : ""}`;
    default: return v.kind;
  }
}

/** What was on the page at `at` and isn't the same now: erased or deleted since, or changed since. */
export function restorableAt(h: SectionHistory, at: number, opening: PageOpening | null = null): Restorable[] {
  const out: Restorable[] = [];
  for (const [id, then] of stateAt(h, at)) {
    if (then.deleted) continue;
    const now = h.current.get(id)!;
    if (same(then, now)) continue;
    const line = opening?.titleOf(then.parentId);
    // Restored with the newest stamp known (perhaps only the room's): the write must sort after it.
    out.push({ id, kind: then.kind, change: now.deleted ? "deleted" : "changed", version: { ...then, hlc: now.hlc > then.hlc ? now.hlc : then.hlc }, label: label(then), ...(line ? { line } : {}) });
  }
  // The page first, then notes, pictures and ink.
  const order = ["section", "textbox", "image", "stroke"];
  return out.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
}

/**
 * Writes each chosen version again under its own id: live, its data and page as then, a new stamp
 * (putEntities observes the stored stamp first, so it sorts after it). Only those rows are written.
 * Returns the rows as they were just before, for undo.
 */
export async function restoreVersions(versions: Version[]): Promise<{ restored: Entity[]; before: Entity[] }> {
  if (!versions.length) return { restored: [], before: [] };
  const stored = await db.entities.bulkGet(versions.map((v) => v.id));
  const before = stored.filter((e): e is Entity => !!e);
  const rows: Entity[] = versions.map((v, i) => ({
    id: v.id, kind: v.kind, notebookId: v.notebookId, parentId: v.parentId, data: v.data,
    // The stored stamp (or the version's, if this device never had the row): the write must sort after it.
    hlc: stored[i]?.hlc && stored[i]!.hlc > v.hlc ? stored[i]!.hlc : v.hlc,
    deleted: 0, dirty: 1,
  }));
  const restored = await putEntities(rows);
  return { restored, before };
}

/** Puts rows back as they were before a restore (its undo): written again, stamped anew. */
export async function unrestore(before: Entity[], restoredIds: string[]) {
  const had = new Set(before.map((e) => e.id));
  const rows = (await db.entities.bulkGet(restoredIds)).filter((e): e is Entity => !!e);
  // A row this device didn't have before the restore goes back to deleted; the others to their old selves.
  await putEntities([...before.map((b) => ({ ...b, hlc: rows.find((r) => r.id === b.id)?.hlc ?? b.hlc })), ...rows.filter((r) => !had.has(r.id)).map((r) => ({ ...r, deleted: 1 as const }))]);
}
