import { error, json, type Area, type RoomContext } from "./types";

// A page's history (FT-014), read on demand rather than sent with every snapshot (a fresh snapshot
// leaves deleted ink out): the section, its rows (deleted ones too), and the earlier versions the
// room kept of each (worker/src/core.ts SyncStore.keepRevision). A device restores a version by
// writing it again under the same id with a new stamp, through ordinary sync.

/** Earlier versions kept per row, and for how long. */
export const MAX_REVISIONS_PER_ENTITY = 50;
export const REVISION_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** A page's rows, deleted included, read in one reply: a very long page sends its newest. */
const MAX_HISTORY_ROWS = 5_000;

interface StoredRow extends Record<string, string | number | null> { id: string; kind: string; notebook_id: string; parent_id: string; data: string; hlc: string; deleted: number }
interface RevisionRow extends Record<string, string | number | null> { entity_id: string; kind: string; notebook_id: string; parent_id: string; data: string; hlc: string; deleted: number; saved_at: number }

export interface HistoryVersion { id: string; kind: string; notebookId: string; parentId: string; data: Record<string, unknown>; hlc: string; deleted: 0 | 1; savedAt?: number }
export interface SectionHistory { current: HistoryVersion[]; revisions: HistoryVersion[] }

const version = (r: StoredRow | RevisionRow, savedAt?: number): HistoryVersion => ({
  id: "entity_id" in r ? (r as RevisionRow).entity_id : (r as StoredRow).id, kind: r.kind, notebookId: r.notebook_id, parentId: r.parent_id,
  data: JSON.parse(r.data) as Record<string, unknown>, hlc: r.hlc, deleted: r.deleted ? 1 : 0, ...(savedAt !== undefined ? { savedAt } : {}),
});

/** A page's rows are under it, or under the `fold` row of the drop-down they're written on
 *  (src/lib/page-opening.ts: `fold-<page>-<8 hex>-<n>`). */
const ON_PAGE = "(parent_id = ? or (parent_id >= ? and parent_id < ?))";
const onPage = (sectionId: string) => [sectionId, `fold-${sectionId}-`, `fold-${sectionId}.`];
const isOn = (parent: string, sectionId: string) => parent === sectionId || /^fold-(.+)-[0-9a-f]{8}-\d+$/.exec(parent)?.[1] === sectionId;

export function sectionHistory(room: RoomContext, a: { notebookId: string; sectionId: string }): SectionHistory {
  const current = room.sql.exec<StoredRow>(
    `select id, kind, notebook_id, parent_id, data, hlc, deleted from (
       select id, kind, notebook_id, parent_id, data, hlc, deleted from entities where id = ? and notebook_id = ?
       union all
       select id, kind, notebook_id, parent_id, data, hlc, deleted from entities where notebook_id = ? and ${ON_PAGE} and id != ?
     ) order by hlc desc limit ?`,
    a.sectionId, a.notebookId, a.notebookId, ...onPage(a.sectionId), a.sectionId, MAX_HISTORY_ROWS,
  ).toArray().filter(r => r.id === a.sectionId || isOn(r.parent_id, a.sectionId)).map(r => version(r));
  const revisions = room.sql.exec<RevisionRow>(
    `select entity_id, kind, notebook_id, parent_id, data, hlc, deleted, saved_at from (
       select entity_id, kind, notebook_id, parent_id, data, hlc, deleted, saved_at from entity_revisions where entity_id = ? and notebook_id = ?
       union all
       select entity_id, kind, notebook_id, parent_id, data, hlc, deleted, saved_at from entity_revisions where notebook_id = ? and ${ON_PAGE} and entity_id != ?
     ) order by saved_at desc limit ?`,
    a.sectionId, a.notebookId, a.notebookId, ...onPage(a.sectionId), a.sectionId, MAX_HISTORY_ROWS,
  ).toArray().filter(r => r.entity_id === a.sectionId || isOn(r.parent_id, a.sectionId)).map(r => version(r, r.saved_at));
  return { current, revisions };
}

/** Drops versions older than the retention, then all but the newest MAX_REVISIONS_PER_ENTITY of each row. */
export function pruneRevisions(room: RoomContext) {
  room.sql.exec("delete from entity_revisions where saved_at < ?", room.now() - REVISION_RETENTION_MS);
  room.sql.exec(
    `delete from entity_revisions where rowid in (
       select rowid from (select rowid, row_number() over (partition by entity_id order by saved_at desc, hlc desc) as k from entity_revisions) where k > ?)`,
    MAX_REVISIONS_PER_ENTITY,
  );
}

export const history: Area = {
  name: "history",
  housekeeping: pruneRevisions,
  ops: {
    section: (room, a: { notebookId: string; sectionId: string }) => sectionHistory(room, a),
  },
  routes: [
    {
      method: "GET", path: "/api/notebooks/:id/history", auth: "session",
      async handler(ctx) {
        const sectionId = ctx.url.searchParams.get("sectionId");
        if (!sectionId) return error(400, "sectionId is required");
        const body = await ctx.room<SectionHistory>("history", "section", { notebookId: ctx.params.id, sectionId });
        return json(body, 200, { "Cache-Control": "no-store" });
      },
    },
  ],
};
