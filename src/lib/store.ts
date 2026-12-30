import Dexie from "dexie";
import { nanoid } from "nanoid";
import { db, deviceId, writerId } from "./db";
import { blankPage, withPaper, type PaperChoice } from "./paper";
import { hlcNow, hlcObserve, hlcWall } from "./hlc";
import { archivedFolders } from "./library";
import { pageOf } from "./page-opening";
import { onShelf } from "./reading";
import { HISTORY_KINDS, keepRevisions } from "./revisions";
import type { SectionChange } from "./roundtrip";
import { isSlide, movedBy, onLeftHalf, slideChange } from "./slide-layout";
import { requestEditSync, requestSync } from "./sync";
import { debugNow, recordSyncDebug, syncDebugEnabled } from "./sync-debug";
import {
  SCREEN_HEIGHT,
  type Entity,
  type EntityKind,
  type FoldEntity,
  type FolderData,
  type FolderEntity,
  type NotebookData,
  type NotebookEntity,
  type PadEvent,
  type SectionData,
  type SectionEntity,
  type StrokeData,
  type TextBoxData,
  type TextBoxEntity,
} from "./types";

// All local writes go through here: stamp a fresh clock, mark dirty, schedule a push.

/** How soon a position-only write is sent (presence rows: where the iPad is, chat focus and pings). */
export const PRESENCE_SYNC_MS = 250;

export async function putEntities<E extends Entity>(entities: E[]): Promise<E[]> {
  if (!entities.length) return [];
  const device = writerId();
  // A rewrite must sort after the version it replaces, even if this device's clock went back
  // since that version was stamped (the server ignores writes with an older hlc).
  for (const e of entities) if (e.hlc) hlcObserve(e.hlc);
  const stamped = entities.map((e) => ({ ...e, hlc: hlcNow(device), dirty: 1 as const }));
  // A rewrite of ink, a note, a picture or a page keeps the version it replaces (page history).
  const rewrites = entities.filter((e) => e.hlc && HISTORY_KINDS.has(e.kind)).map((e) => e.id);
  if (rewrites.length) await keepRevisions(rewrites).catch(() => {});
  const began = debugNow();
  await db.entities.bulkPut(stamped);
  if (syncDebugEnabled()) recordSyncDebug('local', 'Local entities saved (transaction may still be open)', {
    durationMs: debugNow() - began, count: stamped.length,
    versions: stamped.slice(0, 8).map(entity => `${entity.kind}:${entity.id}@${entity.hlc}`).join(', '),
  });
  // The iPad's position goes almost at once, so a following Mac keeps up (one small socket message,
  // at most every 800 ms while scrolling). New pen strokes wait for the send delay, batched; anything
  // else (erasing, lasso moves, recolouring, text, pasted images, pages) after the "Erase and move" delay.
  if (entities.every((e) => e.kind === "presence")) requestSync(PRESENCE_SYNC_MS, "presence");
  else if (entities.every((e) => e.kind === "presence" || (e.kind === "stroke" && !e.hlc))) requestSync();
  else requestEditSync();
  return stamped;
}

export function newEntity<K extends EntityKind, D>(kind: K, notebookId: string, parentId: string, data: D, id = nanoid()): Entity<K, D> {
  return { id, kind, notebookId, parentId, data, hlc: "", deleted: 0, dirty: 1 };
}

export async function setDeleted(ids: string[], deleted: boolean) {
  const rows = (await db.entities.bulkGet(ids)).filter((e): e is Entity => !!e);
  await putEntities(rows.map((e) => ({ ...e, deleted: deleted ? 1 : 0 })));
}

export async function updateData<D>(id: string, patch: (data: D) => D) {
  const row = await db.entities.get(id);
  if (!row) return;
  await putEntities([{ ...row, data: patch(row.data as D) }]);
}

export async function createNotebook(title: string, sections: Omit<SectionData, "order" | "createdAt">[] = [], description?: string, source?: NotebookData["source"], notebookId?: string, folderId?: string, reading?: NotebookData["reading"], paper?: PaperChoice) {
  const now = Date.now();
  const nb = newEntity<"notebook", NotebookData>("notebook", "", "", { title, description, createdAt: now, ...(source ? { source } : {}), ...(folderId ? { folderId } : {}), ...(reading ? { reading } : {}), ...(paper ? { paper: { ...paper } } : {}) });
  if (notebookId) nb.id = notebookId;
  nb.notebookId = nb.id;
  const secs = (sections.length ? sections : [paper ? blankPage({ paper }) : blankSection()]).map((s, i) =>
    newEntity<"section", SectionData>("section", nb.id, "", { ...s, order: i + 1, createdAt: now }),
  );
  // A failed event write must not leave a notebook behind when the UI offers retry.
  await db.transaction("rw", db.entities, db.events, async () => {
    await putEntities([nb, ...secs]);
    await logEvent(nb.id, null, "notebook_create", { sections: secs.length });
  });
  return nb.id;
}

export function blankSection(): Omit<SectionData, "order" | "createdAt"> {
  return { blocks: [], template: "dots", minHeight: SCREEN_HEIGHT };
}

/** A blank page in the notebook's own paper (NotebookData.paper), or blankSection's without one. */
async function notebookBlankPage(notebookId: string) {
  const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
  return nb?.data.paper ? blankPage(nb.data) : blankSection();
}

/**
 * Puts `sectionIds` on other paper (with `resize`, at its page size's starting height too), and with
 * `asDefault` makes it the paper the notebook's new pages get. Pages from a PDF keep their size, but
 * `half` puts their slides on the left half of the page (or, false, across it) with what's written on
 * them. Returns how many slides changed size.
 */
export async function setPaper(notebookId: string, sectionIds: string[], choice: PaperChoice, opts: { resize: boolean; asDefault: boolean; half?: boolean }) {
  const rows = (await db.entities.bulkGet(sectionIds)).filter((e): e is SectionEntity => !!e && e.kind === "section");
  const changed: Entity[] = [];
  let slides = 0;
  for (const r of rows) {
    const page: SectionEntity = { ...r, data: withPaper(r.data, choice, opts.resize && !r.data.pdf) };
    const moved = opts.half === undefined ? [] : await slideRows(page, opts.half);
    // A slide and what's written on it change size in one write, a page at a time.
    if (moved.length) { slides++; await putEntities(moved); } else changed.push(page);
  }
  if (opts.asDefault) {
    const nb = (await db.entities.get(notebookId)) as NotebookEntity | undefined;
    if (nb) changed.push({ ...nb, data: { ...nb.data, paper: { ...choice } } });
  }
  await putEntities(changed);
  if (!rows.length) return slides;
  void logEvent(notebookId, rows.length === 1 ? rows[0].id : null, "paper_change", { template: choice.template, color: choice.color, weight: choice.weight, size: choice.size, pages: rows.length, asDefault: opts.asDefault, ...(slides ? { slides, half: opts.half } : {}) });
  return slides;
}

/** `page` with its slide on the left half (or filling it), and everything on it where that puts it; empty when it's so already. */
async function slideRows(page: SectionEntity, half: boolean): Promise<Entity[]> {
  if (!isSlide(page.data) || onLeftHalf(page.data) === half) return [];
  const on = await db.entities.where("[parentId+kind+deleted]").anyOf((["stroke", "textbox", "image"] as const).map((k) => [page.id, k, 0])).toArray();
  const change = slideChange(page.data, on, half);
  if (!change) return [];
  return [{ ...page, data: change.data }, ...on.flatMap((r) => {
    const move = change.moves.get(r.id);
    return move ? [{ ...r, data: movedBy(r.kind, r.data as StrokeData, move) }] : [];
  })];
}

export async function insertSectionAfter(notebookId: string, after: SectionEntity | null, sorted: SectionEntity[]) {
  const idx = after ? sorted.findIndex((s) => s.id === after.id) : sorted.length - 1;
  const prev = sorted[idx]?.data.order ?? 0;
  const next = sorted[idx + 1]?.data.order ?? prev + 2;
  const sec = newEntity<"section", SectionData>("section", notebookId, "", {
    ...(await notebookBlankPage(notebookId)),
    order: (prev + next) / 2,
    createdAt: Date.now(),
  });
  await putEntities([sec]);
  return sec.id;
}

export async function swapSectionOrder(a: SectionEntity, b: SectionEntity) {
  await putEntities([
    { ...a, data: { ...a.data, order: b.data.order } },
    { ...b, data: { ...b.data, order: a.data.order } },
  ]);
}

/** `parentId`: the page, or the `fold` row of the line whose contents it's put on (page-opening.ts). */
export async function addTextBox(notebookId: string, parentId: string, x: number, y: number) {
  const tb = newEntity<"textbox", TextBoxData>("textbox", notebookId, parentId, { x, y, w: 420, text: "", fontSize: 20, color: "#1f2937" });
  await putEntities([tb]);
  return tb.id;
}

export async function logEvent(notebookId: string, sectionId: string | null, type: string, data: Record<string, unknown> = {}) {
  const ev: PadEvent = { id: nanoid(), notebookId, sectionId, type, t: Date.now(), device: deviceId(), data, synced: 0 };
  await db.events.add(ev);
  requestSync();
  return ev;
}

/** Live notebooks made from this import before (same payload hash). */
export async function findImported(importHash: string) {
  return (await listNotebooks()).filter((n) => n.data.source?.importHash === importHash);
}

export async function listNotebooks() {
  return (await db.entities
    .where("[kind+deleted+notebookId]")
    .between(["notebook", 0, Dexie.minKey], ["notebook", 0, Dexie.maxKey])
    .toArray()) as NotebookEntity[];
}

export async function listFolders() {
  return (await db.entities
    .where("[kind+deleted+notebookId]")
    .between(["folder", 0, Dexie.minKey], ["folder", 0, Dexie.maxKey])
    .toArray()) as FolderEntity[];
}

export async function createFolder(name: string, folderId?: string) {
  const f = newEntity<"folder", FolderData>("folder", "", "", { name, createdAt: Date.now(), ...(folderId ? { folderId } : {}) });
  f.notebookId = f.id;
  await putEntities([f]);
  return f.id;
}

/** Moves notebooks and folders into a folder ("" for the top level). */
export async function moveToFolder(items: (NotebookEntity | FolderEntity)[], folderId: string) {
  await moveItems(items.map((item) => ({ id: item.id, to: folderId })));
}

/**
 * Moves each item to its own destination folder ("" for the top level) in one write. Checked
 * against what is stored now, not what the screen showed: a move into a folder that is gone, or
 * of a folder into itself or a folder inside it, is skipped.
 */
export async function moveItems(moves: { id: string; to: string }[]) {
  await db.transaction("rw", db.entities, async () => {
    const rows = await db.entities.bulkGet(moves.map((m) => m.id));
    const parent = new Map(((await db.entities.where("kind").equals("folder").toArray()) as FolderEntity[])
      .filter((f) => !f.deleted).map((f) => [f.id, f.data.folderId ?? ""]));
    const within = (id: string, ancestor: string) => {
      for (const seen = new Set<string>(); id && !seen.has(id); id = parent.get(id) ?? "") {
        if (id === ancestor) return true;
        seen.add(id);
      }
      return false;
    };
    const out: (NotebookEntity | FolderEntity)[] = [];
    rows.forEach((e, i) => {
      const to = moves[i].to;
      if (!e || e.deleted || (e.kind !== "notebook" && e.kind !== "folder")) return;
      if (to && (!parent.has(to) || (e.kind === "folder" && within(to, e.id)))) return;
      const { folderId: _old, ...data } = e.data as NotebookData | FolderData;
      void _old;
      if (e.kind === "folder") parent.set(e.id, to);
      out.push({ ...e, data: to ? { ...data, folderId: to } : data } as NotebookEntity | FolderEntity);
    });
    await putEntities(out);
  });
}

/** What deleteFolders changed, so it can be undone. */
export interface FolderDeletion { folderIds: string[]; moved: { id: string; from: string }[] }

/**
 * Deletes folders; what was inside and isn't being deleted moves up to the nearest folder that
 * survives, so nothing is lost. `keep` names items deleted alongside (left where they are).
 */
export async function deleteFolders(folders: FolderEntity[], keep: string[] = []): Promise<FolderDeletion> {
  const gone = new Set(folders.map((f) => f.id));
  const skip = new Set(keep);
  return db.transaction("rw", db.entities, async () => {
    const all = (await db.entities.where("kind").anyOf("notebook", "folder").toArray()).filter((e) => !e.deleted) as (NotebookEntity | FolderEntity)[];
    const parent = new Map(all.filter((e) => e.kind === "folder").map((f) => [f.id, f.data.folderId ?? ""]));
    const survivor = (id: string) => {
      const seen = new Set<string>();
      while (id && gone.has(id) && !seen.has(id)) { seen.add(id); id = parent.get(id) ?? ""; }
      return gone.has(id) ? "" : id;
    };
    const moved = all
      .filter((e) => !gone.has(e.id) && !skip.has(e.id) && e.data.folderId && gone.has(e.data.folderId))
      .map((e) => ({ id: e.id, from: e.data.folderId!, to: survivor(e.data.folderId!) }));
    await moveItems(moved);
    const rows = all.filter((e) => gone.has(e.id));
    await putEntities(rows.map((e) => ({ ...e, deleted: 1 as const })));
    return { folderIds: rows.map((r) => r.id), moved: moved.map(({ id, from }) => ({ id, from })) };
  });
}

/** Brings deleted folders back and returns what was moved out of them. */
export async function restoreFolders(d: FolderDeletion) {
  await db.transaction("rw", db.entities, async () => {
    await setDeleted(d.folderIds, false);
    await moveItems(d.moved.map((m) => ({ id: m.id, to: m.from })));
  });
}

/** Deletes a folder; what was inside moves up to the folder's parent, so nothing is lost. */
export async function deleteFolder(folder: FolderEntity) {
  return deleteFolders([folder]);
}

/**
 * Archives folders, or brings them back. What's inside goes with a folder without being rewritten
 * (archivedFolders in library.ts works that out). Returns the ids it changed, for Undo.
 */
export async function setArchived(ids: string[], archived: boolean) {
  return db.transaction("rw", db.entities, async () => {
    const rows = ((await db.entities.bulkGet(ids)) as (FolderEntity | undefined)[])
      .filter((e): e is FolderEntity => !!e && !e.deleted && e.kind === "folder" && !!e.data.archivedAt !== archived);
    await putEntities(rows.map((e) => {
      const { archivedAt: _old, ...data } = e.data;
      void _old;
      return { ...e, data: archived ? { ...data, archivedAt: Date.now() } : data };
    }));
    return rows.map((e) => e.id);
  });
}

/** Live notebooks outside archived folders: what a picker offers. Books are on their shelf, not in a folder. */
export async function listCurrentNotebooks() {
  const [notebooks, folders] = await Promise.all([listNotebooks(), listFolders()]);
  const archived = archivedFolders(new Map(folders.map((f) => [f.id, f])));
  return notebooks.filter((n) => onShelf(n.data) || !archived.has(n.data.folderId ?? ""));
}

/** The child kinds that live under a notebookId and count as editing it (not presence or cardstate). */
const NOTEBOOK_EDIT_KINDS: readonly EntityKind[] = ["section", "stroke", "textbox", "image", "card"];

/**
 * When each live notebook was last edited: the newest clock stamp among the notebook and every
 * section, stroke and text box in it (deletes and erases restamp the row, so they count too).
 * Remote rows keep the stamp of the device that wrote them, so a pull moves the time to when the
 * edit happened, not when it arrived. Presence and card reviews are skipped: scrolling or answering
 * a card is not editing. Reads only index keys, the newest per kind through [notebookId+kind+hlc];
 * nothing extra is written per stroke.
 */
export async function lastEditedTimes(): Promise<Map<string, number>> {
  const notebooks = await listNotebooks();
  const times = new Map<string, number>();
  await Promise.all(notebooks.map(async (nb) => {
    // The newest stamp of each kind, from index keys alone: a notebook reviewed a thousand times
    // since it was last written in doesn't walk past those reviews.
    const newest = await Promise.all(NOTEBOOK_EDIT_KINDS.map(async (kind) => {
      const keys = await db.entities.where("[notebookId+kind+hlc]").between([nb.id, kind, Dexie.minKey], [nb.id, kind, Dexie.maxKey]).reverse().limit(1).keys();
      return (keys[0] as unknown as [string, string, string] | undefined)?.[2];
    }));
    let hlc = nb.hlc || "";
    for (const h of newest) if (h && h > hlc) hlc = h;
    times.set(nb.id, (hlc ? hlcWall(hlc) : undefined) ?? nb.data.createdAt);
  }));
  return times;
}

/** Live sections per notebook (the library's page counts), from index keys alone. */
export async function sectionCountsByNotebook(): Promise<Map<string, number>> {
  const keys = await db.entities.where("[kind+deleted+notebookId]").between(["section", 0, Dexie.minKey], ["section", 0, Dexie.maxKey]).keys();
  const counts = new Map<string, number>();
  for (const k of keys as unknown as [string, number, string][]) counts.set(k[2], (counts.get(k[2]) ?? 0) + 1);
  return counts;
}

export function liveSections(notebookId: string) {
  return db.entities
    .where("[notebookId+kind]")
    .equals([notebookId, "section"])
    .toArray()
    // An orphaned section (its source was removed) waits in the course's orphan tray instead.
    // So is one whose PDF page was replaced and didn't match (src/lib/pdf-migration.ts): its ink waits to be placed.
    .then((rows) => (rows.filter((r) => !r.deleted && !(r as SectionEntity).data.orphaned && !(r as SectionEntity).data.migrationPending) as SectionEntity[]).sort((a, b) => a.data.order - b.data.order));
}

export function liveChildren<T extends Entity>(sectionId: string, kind: EntityKind) {
  return db.entities
    .where("[parentId+kind+deleted]")
    .equals([sectionId, kind, 0])
    .toArray()
    .then((rows) => rows as T[]);
}

/**
 * A page's live rows of one kind: on the page itself, and on what its drop-downs opened, which are kept
 * under that drop-down's `fold` row (page-opening.ts; their y is from the top of what it opened).
 */
export async function pageChildren<T extends Entity>(sectionId: string, kind: EntityKind): Promise<T[]> {
  const [own, under] = await Promise.all([
    liveChildren<T>(sectionId, kind),
    db.entities.where("[parentId+kind+deleted]").between([`fold-${sectionId}-`], [`fold-${sectionId}.`]).filter((e) => e.kind === kind && !e.deleted && pageOf(e.parentId) === sectionId).toArray(),
  ]);
  return under.length ? [...own, ...(under as T[])] : own;
}

/** The same with deleted ones: what a page's history of activity is read from. */
export async function everOnPage<T extends Entity>(sectionId: string, kind: EntityKind): Promise<T[]> {
  const [own, under] = await Promise.all([
    db.entities.where("[parentId+kind]").equals([sectionId, kind]).toArray(),
    db.entities.where("[parentId+kind]").between([`fold-${sectionId}-`], [`fold-${sectionId}.`]).filter((e) => e.kind === kind && pageOf(e.parentId) === sectionId).toArray(),
  ]);
  return [...own, ...under] as T[];
}

/** How many of these a page has on it, from the index alone: on the page and on what its drop-downs opened. */
export async function pageCount(sectionId: string, kinds: readonly EntityKind[]): Promise<number> {
  const [own, under] = await Promise.all([
    db.entities.where("[parentId+kind+deleted]").anyOf(kinds.map((k) => [sectionId, k, 0])).count(),
    db.entities.where("[parentId+kind+deleted]").between([`fold-${sectionId}-`], [`fold-${sectionId}.`]).keys(),
  ]);
  return own + (under as unknown as [string, EntityKind, number][]).filter(([parent, kind, deleted]) => !deleted && kinds.includes(kind) && pageOf(parent) === sectionId).length;
}

/** Which of a page's drop-downs were opened in it, on any device (page-opening.ts). */
export const pageFoldRows = (sectionId: string) => liveChildren<FoldEntity>(sectionId, "fold");

export type { TextBoxEntity };

/** Applies reviewed AI changes: patches existing sections, appends new ones. Never deletes. */
export async function applyNotebookChanges(notebookId: string, changes: SectionChange[]) {
  // Loaded here, not at the top: roundtrip pulls in zod, which the notebook doesn't need to start.
  const [{ applyPatch }, sorted] = await Promise.all([import("./roundtrip"), liveSections(notebookId)]);
  const rows: Entity[] = [];
  for (const c of changes) {
    if (c.kind !== "update") continue;
    const row = sorted.find((s) => s.id === c.id);
    if (row) rows.push({ ...row, data: applyPatch(row.data, c.patch) });
  }
  let order = sorted.at(-1)?.data.order ?? 0;
  const now = Date.now();
  for (const c of changes) if (c.kind === "add") rows.push(newEntity<"section", SectionData>("section", notebookId, "", { ...c.data, order: ++order, createdAt: now }));
  await putEntities(rows);
  if (rows.length) await logEvent(notebookId, null, "ai_apply", { updated: changes.filter((c) => c.kind === "update").length, added: changes.filter((c) => c.kind === "add").length });
  return rows.length;
}


