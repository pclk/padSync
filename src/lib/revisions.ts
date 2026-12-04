import { db, type Revision } from "./db";
import type { Entity } from "./types";

// The versions local writes replace (FT-014's page history), kept in db.revisions: before a row
// is written again, its stored version is kept. Bounded like the room's (worker/src/api/history.ts):
// a burst of edits to one row keeps the version from before it, each row keeps its newest 50, and
// nothing older than 30 days.

export const HISTORY_KINDS: ReadonlySet<Entity["kind"]> = new Set(["stroke", "textbox", "image", "section"]);
export const REVISION_COALESCE_MS = 5_000;
export const MAX_REVISIONS_PER_ENTITY = 50;
export const REVISION_RETENTION_MS = 30 * 24 * 60 * 60_000;

/** Keeps the stored versions of these rows (about to be rewritten). */
export async function keepRevisions(ids: string[], now = Date.now()) {
  const rows = (await db.entities.bulkGet(ids)).filter((r): r is Entity => !!r && !!r.hlc);
  if (!rows.length) return;
  await db.transaction("rw", db.revisions, async () => {
    for (const r of rows) {
      const latest = await db.revisions.where("[entityId+savedAt]").between([r.id, now - REVISION_COALESCE_MS], [r.id, Infinity]).first();
      if (latest) continue;
      const kept: Revision = { entityId: r.id, kind: r.kind, notebookId: r.notebookId, parentId: r.parentId, data: r.data, hlc: r.hlc, deleted: r.deleted, savedAt: now };
      await db.revisions.put(kept);
      const all = await db.revisions.where("[entityId+savedAt]").between([r.id, -Infinity], [r.id, Infinity]).primaryKeys();
      if (all.length > MAX_REVISIONS_PER_ENTITY) await db.revisions.bulkDelete(all.slice(0, all.length - MAX_REVISIONS_PER_ENTITY));
    }
  });
}

/** Forgets versions older than the retention. */
export async function pruneRevisions(now = Date.now()) {
  await db.revisions.where("savedAt").below(now - REVISION_RETENTION_MS).delete();
}
