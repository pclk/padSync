import { z } from "zod";

// The sync store: one SQLite database per user, inside that user's Durable Object. A port of the
// old Postgres route on Vercel, with the same wire format so the
// clients' push/pull code is unchanged. Writes are last-writer-wins per entity on the hlc; every
// accepted write takes the next seq, and clients pull "everything after my cursor".
//
// A Durable Object runs one request at a time and every call here is synchronous, so allocating
// seqs and committing happen in seq order without the advisory lock Postgres needed.

// Ink rows average ~2.3 KB, so at 200 a new device's first pull took ~1000 round trips (cards,
// written last, arrived last). At this limit PULL_BYTES decides the page for ink.
export const PULL_LIMIT = 2000;
/** Pasted images ride in their rows, so a page also stops once its data passes this size. */
export const PULL_BYTES = 3_000_000;
/** A snapshot reply (GET /api/sync/snapshot) stops once its rows pass this; it goes out gzipped,
 *  ink about 8 to 1, and the device asks again from where it stopped. */
export const SNAPSHOT_BYTES = 16_000_000;
/** Ink a device starting empty never needs deleted: nothing shows or restores it there. Deleted
 *  notebooks and folders still go, for Recently deleted. */
const DROPPED_WHEN_DELETED = new Set(["stroke", "textbox", "image"]);

/** A clock stamp as every client writes it: 13-digit wall ms, 4-digit counter, writer id (src/lib/hlc.ts). */
export const HLC_RE = /^\d{13}-\d{4}-[A-Za-z0-9._:-]{1,80}$/;
export const isValidHlc = (hlc: string) => HLC_RE.test(hlc);
/** Whether `incoming` replaces `stored`: a newer valid stamp, or any valid stamp over a malformed one
 *  (a historic row whose stamp sorts above every real clock must not strand the entity). */
export const hlcSupersedes = (incoming: string, stored: string) => isValidHlc(incoming) && (!isValidHlc(stored) || incoming > stored);

const entity = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(["notebook", "section", "stroke", "textbox", "image", "presence", "folder", "card", "cardstate", "source", "study", "mathreview", "fold"]),
  notebookId: z.string().max(100),
  parentId: z.string().max(100),
  data: z.record(z.string(), z.unknown()),
  hlc: z.string().max(100).regex(HLC_RE, "hlc must be <13-digit ms>-<4-digit counter>-<writer>"),
  deleted: z.union([z.literal(0), z.literal(1)]),
});

const event = z.object({
  id: z.string().min(1).max(100),
  notebookId: z.string().max(100),
  sectionId: z.string().max(100).nullable(),
  type: z.string().max(60),
  t: z.number(),
  device: z.string().max(100),
  data: z.record(z.string(), z.unknown()),
});

/** Which write sits at a cursor's seq: its id and stamp. */
export const cursorMark = z.object({ id: z.string().min(1).max(100), hlc: z.string().min(1).max(100) });
export type CursorMark = z.infer<typeof cursorMark>;

export const syncBody = z.object({
  since: z.number().int().nonnegative(),
  /** The room generation the device's cursor belongs to (SyncResult.generation); a different one, or
   *  a cursor past the head, means the room was restored or recreated and the device pulls from 0. */
  generation: z.string().min(1).max(100).optional(),
  /** The row the device's cursor points at, as the room said when it gave that cursor (SyncResult.mark).
   *  If that seq now holds another write, the room was put back from an older copy and pushed past the
   *  cursor since: the device pulls from 0, as for a new generation. Old clients send none. */
  mark: cursorMark.optional(),
  changes: z.array(entity).max(1000),
  events: z.array(event).max(2000),
});
export type SyncBody = z.infer<typeof syncBody>;

const importBody = z.object({
  /** Rows keep the seq they had in Postgres, so every device's cursor stays valid. */
  rows: z.array(entity.extend({ seq: z.number().int().positive() })).max(5000),
  events: z.array(event).max(5000).default([]),
  /** Postgres's entity_seq: new writes start above it even where its last values left gaps. */
  head: z.number().int().nonnegative().optional(),
});
export type ImportBody = z.infer<typeof importBody>;
export const parseImport = (v: unknown) => importBody.safeParse(v);

export type WireEntity = z.infer<typeof entity>;
export interface SyncResult {
  changes: WireEntity[];
  cursor: number;
  more: boolean;
  /** The newest seq: a device far behind it catches up from a snapshot instead (SNAPSHOT_GAP). */
  head: number;
  /** This room's generation: cursors only mean something within one. */
  generation: string;
  /** The write at `cursor` (absent at 0): sent back as `mark` with the next `since`. */
  mark?: CursorMark;
  /** Conflict winners that didn't fit this reply: keep those rows unacknowledged, and ask again. */
  deferred?: string[];
  /** Rows bigger than MAX_ROW_BYTES, refused (nothing else in the push is). */
  rejected?: string[];
  /** The device's cursor didn't belong to this room (restored, rolled back, recreated): this page
   *  starts from 0, and `cursor` replaces the device's rather than adding to it. */
  reset?: true;
}

export const snapshotQuery = z.object({
  /** Rows after this seq: 0, or the device's cursor, or where the last reply stopped. */
  after: z.number().int().nonnegative(),
  /** The head when this snapshot began (the first reply says it). Later replies keep to it, so a
   *  row rewritten meanwhile (its seq moves past it) comes in the ordinary pull afterwards. */
  upto: z.number().int().nonnegative().optional(),
  /** The device had nothing from the server when it began: leave out deleted ink. */
  fresh: z.boolean().default(false),
  /** Only rows of these kinds (FT-042: a fresh phone takes its notebooks and cards before any ink,
   *  then the whole snapshot); the reply's positions are within those kinds. */
  kinds: z.array(z.enum(["notebook", "section", "stroke", "textbox", "image", "presence", "folder", "card", "cardstate", "source", "study", "mathreview", "fold"])).min(1).max(13).optional(),
});
export type SnapshotQuery = z.infer<typeof snapshotQuery>;
/** What other devices are sent after a push: every row in (from, to], so a device whose cursor is
 * in that range can apply them and move straight to `to`. */
export interface Broadcast {
  from: number;
  to: number;
  changes: WireEntity[];
  generation: string;
  /** The write at `to`, for a device that moves its cursor there. */
  mark?: CursorMark;
}

/** The slice of a Durable Object's `ctx.storage.sql` this uses; tests pass node:sqlite. */
export interface Sql {
  exec<T extends Record<string, SqlValue>>(query: string, ...binds: SqlValue[]): { toArray(): T[] };
}
export type SqlValue = string | number | null;

interface Row extends Record<string, SqlValue> {
  id: string;
  kind: string;
  notebook_id: string;
  parent_id: string;
  data: string;
  hlc: string;
  deleted: number;
  seq: number;
}

/** The sync tables; worker/src/schema.ts creates them (the v1 baseline). */
export const SYNC_SCHEMA = [
  `create table if not exists entities (id text primary key, kind text not null, notebook_id text not null,
     parent_id text not null default '', data text not null, hlc text not null,
     deleted integer not null default 0, seq integer not null)`,
  `create unique index if not exists entities_seq on entities (seq)`,
  `create table if not exists events (id text primary key, notebook_id text not null, section_id text,
     type text not null, t integer not null, device text not null, data text not null)`,
  `create table if not exists meta (key text primary key, value integer not null)`,
];

/**
 * Earlier versions of rows (FT-014's page history): when a write replaces a row, the row it replaced.
 * worker/src/schema.ts v6 creates it; worker/src/api/history.ts reads and prunes it.
 */
export const REVISIONS_SCHEMA = [
  `create table if not exists entity_revisions (entity_id text not null, hlc text not null, kind text not null,
     notebook_id text not null, parent_id text not null, data text not null, deleted integer not null,
     saved_at integer not null, primary key (entity_id, hlc))`,
  `create index if not exists entity_revisions_parent on entity_revisions (parent_id, saved_at)`,
  `create index if not exists entity_revisions_saved on entity_revisions (saved_at)`,
];
/** Edits to one row closer together than this keep one earlier version (a note typed key by key). */
export const REVISION_COALESCE_MS = 5_000;

/** Text facts about the room (its generation); worker/src/schema.ts v2 creates it. */
export const ROOM_META_SCHEMA = `create table if not exists room_meta (key text primary key, value text not null)`;

// Strings that came from PDF text extraction can hold \u0000 and unpaired surrogates. SQLite keeps
// them, but Postgres jsonb (a mirror, an export) rejects the whole row, so strip them on the way in.
// Copies only what changed: ink's point arrays (numbers) come back as the very same arrays.
export function cleanText(v: unknown): unknown {
  if (typeof v === "string") return v.includes("\0") || !v.isWellFormed() ? v.replace(/\0/g, "").toWellFormed() : v;
  if (Array.isArray(v)) {
    let out: unknown[] | null = null;
    for (let i = 0; i < v.length; i++) {
      const x = v[i];
      if (typeof x === "number" || typeof x === "boolean" || x === null) { if (out) out[i] = x; continue; }
      const c = cleanText(x);
      if (c !== x && !out) out = v.slice(0, i);
      if (out) out[i] = c;
    }
    return out ?? v;
  }
  if (v && typeof v === "object") {
    let out: Record<string, unknown> | null = null;
    const obj = v as Record<string, unknown>;
    for (const k in obj) {
      if (!Object.prototype.hasOwnProperty.call(obj, k)) continue;
      const x = obj[k];
      const ck = cleanText(k) as string;
      const cx = (typeof x === "number" || typeof x === "boolean" || x === null) ? x : cleanText(x);
      if (ck !== k || cx !== x) {
        if (!out) {
          out = {};
          for (const pk in obj) {
            if (pk === k) break;
            if (Object.prototype.hasOwnProperty.call(obj, pk)) out[pk] = obj[pk];
          }
        }
      }
      if (out) out[ck] = cx;
    }
    return out ?? v;
  }
  return v;
}

const encoder = new TextEncoder();
const UTF8_SCRATCH = new Uint8Array(65536);
/** UTF-8 bytes of a string: what a budget is spent on, not UTF-16 units (SIMD encodeInto, zero-alloc). */
export function utf8Bytes(s: string): number {
  const len = s.length;
  if (len === 0) return 0;
  // Fast path: fits in the reusable 64 KB scratch buffer (up to 3 UTF-8 bytes per UTF-16 code unit).
  if (len <= 21845) return encoder.encodeInto(s, UTF8_SCRATCH).written;
  let total = 0;
  let offset = 0;
  while (offset < len) {
    // Advance in chunks that cannot split a surrogate pair (avoid cutting after a high surrogate).
    let end = Math.min(len, offset + 21845);
    if (end < len) {
      const last = s.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    total += encoder.encodeInto(s.slice(offset, end), UTF8_SCRATCH).written;
    offset = end;
  }
  return total;
}
/** The largest row the room stores (a Durable Object's SQLite row holds 8 MB): bigger ones are refused, by id. */
export const MAX_ROW_BYTES = 6_000_000;
/** What a sync reply spends besides its rows: the envelope, cursor, head, generation and flags. */
const REPLY_OVERHEAD = 256;
/** Rows are read in small initial batches (so huge rows stay bounded), ramping up when rows are small. */
const SCAN_CHUNK = 512, FETCH_CHUNK = 32, FETCH_CHUNK_MAX = 256, IN_CHUNK = 80;

/** Whether a stored row holds exactly what `c` (already clean, serialized as `json`) would write: a retried push. */
const sameContent = (r: Row, c: WireEntity, json: string) =>
  r.kind === c.kind && r.notebook_id === c.notebookId && r.parent_id === c.parentId && (r.deleted ? 1 : 0) === c.deleted && r.data === json;

/** Multi-row INSERT batch sizes kept strictly <= 100 binds (Cloudflare DO SQLite bind limit). */
const UPSERT_BATCH = 12; // 12 * 8 cols = 96 binds
const EVENT_BATCH = 14;  // 14 * 7 cols = 98 binds

/** Builds N repeated `(?, ?, ...)` tuples for multi-row INSERTs. */
const tuples = (n: number, cols: number) => {
  const one = `(${Array(cols).fill("?").join(",")})`;
  return Array(n).fill(one).join(",");
};
/** A row as it goes over the wire, written straight from what's stored (its data isn't parsed). */
const wireText = (r: Row) =>
  `{"id":${JSON.stringify(r.id)},"kind":${JSON.stringify(r.kind)},"notebookId":${JSON.stringify(r.notebook_id)},"parentId":${JSON.stringify(r.parent_id)},"data":${r.data},"hlc":${JSON.stringify(r.hlc)},"deleted":${r.deleted ? 1 : 0}}`;
/** wireText's keys, quotes and punctuation, plus the comma between rows: its size is this plus the values'. */
const WIRE_FRAME = 80;
interface Meta extends Record<string, SqlValue> { seq: number; id: string; hlc: string; n: number }

const toWire = (r: Row): WireEntity => ({
  id: r.id, kind: r.kind as WireEntity["kind"], notebookId: r.notebook_id, parentId: r.parent_id,
  data: JSON.parse(r.data) as Record<string, unknown>, hlc: r.hlc, deleted: r.deleted ? 1 : 0,
});

export class SyncStore {
  private cachedHead: number | null = null;
  private cachedGen: string | null = null;
  /** The tables must exist: ensureRoomSchema (worker/src/schema.ts) creates them. With `revisions`
   *  (the room), each row a write replaces is kept in entity_revisions, stamped by `now`. */
  constructor(private sql: Sql, private transaction: <T>(fn: () => T) => T, private history?: { now(): number }) {}

  /** Batch-inserts earlier versions of rows (12 rows * 8 cols = 96 binds <= 100 DO limit). */
  private keepRevisionsBatch(rows: Row[], now: number) {
    for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
      const part = rows.slice(i, i + UPSERT_BATCH);
      const binds: SqlValue[] = [];
      for (const r of part) {
        binds.push(r.id, r.hlc, r.kind, r.notebook_id, r.parent_id, r.data, r.deleted ? 1 : 0, now);
      }
      this.sql.exec(
        `insert into entity_revisions (entity_id, hlc, kind, notebook_id, parent_id, data, deleted, saved_at) values ${tuples(part.length, 8)} on conflict (entity_id, hlc) do nothing`,
        ...binds,
      );
    }
  }

  /** Batch-upserts cleaned entities (12 rows * 8 cols = 96 binds <= 100 DO limit). */
  private upsertBatch(rows: { c: WireEntity; seq: number; json: string }[]) {
    for (let i = 0; i < rows.length; i += UPSERT_BATCH) {
      const part = rows.slice(i, i + UPSERT_BATCH);
      const binds: SqlValue[] = [];
      for (const { c, seq, json } of part) {
        binds.push(c.id, c.kind, c.notebookId, c.parentId, json, c.hlc, c.deleted, seq);
      }
      this.sql.exec(
        `insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values ${tuples(part.length, 8)}
         on conflict (id) do update set kind = excluded.kind, notebook_id = excluded.notebook_id, parent_id = excluded.parent_id,
           data = excluded.data, hlc = excluded.hlc, deleted = excluded.deleted, seq = excluded.seq`,
        ...binds,
      );
    }
  }

  /** Batch-inserts events (14 rows * 7 cols = 98 binds <= 100 DO limit). */
  private insertEventsBatch(events: SyncBody["events"]) {
    for (let i = 0; i < events.length; i += EVENT_BATCH) {
      const part = events.slice(i, i + EVENT_BATCH);
      const binds: SqlValue[] = [];
      for (const e of part) {
        binds.push(e.id, e.notebookId, e.sectionId, e.type, e.t, e.device, JSON.stringify(cleanText(e.data)));
      }
      this.sql.exec(
        `insert into events (id, notebook_id, section_id, type, t, device, data) values ${tuples(part.length, 7)} on conflict (id) do nothing`,
        ...binds,
      );
    }
  }

  /** Batch-fetches existing rows by id in chunks of IN_CHUNK (staying under DO's 100-bind limit). */
  private storedRows(ids: string[]): Map<string, Row> {
    const out = new Map<string, Row>();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = this.sql.exec<Row>(
        `select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where id in (${part.map(() => "?").join(", ")})`, ...part,
      ).toArray();
      for (const r of rows) out.set(r.id, r);
    }
    return out;
  }

  /** Batch-fetches existing HLCs by id for bulk imports. */
  private storedHlcs(ids: string[]): Map<string, string> {
    const out = new Map<string, string>();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = this.sql.exec<{ id: string; hlc: string }>(
        `select id, hlc from entities where id in (${part.map(() => "?").join(", ")})`, ...part,
      ).toArray();
      for (const r of rows) out.set(r.id, r.hlc);
    }
    return out;
  }

  /** Which of `ids` already have a revision saved after `cutoff`. */
  private recentRevisionIds(ids: string[], cutoff: number): Set<string> {
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const part = ids.slice(i, i + IN_CHUNK);
      const rows = this.sql.exec<{ entity_id: string }>(
        `select distinct entity_id from entity_revisions where entity_id in (${part.map(() => "?").join(", ")}) and saved_at > ?`, ...part, cutoff,
      ).toArray();
      for (const r of rows) out.add(r.entity_id);
    }
    return out;
  }

  /** The newest seq handed out. */
  head(): number {
    if (this.cachedHead !== null) return this.cachedHead;
    const h = this.sql.exec<{ value: number }>("select value from meta where key = 'head'").toArray()[0]?.value ?? 0;
    this.cachedHead = h;
    return h;
  }

  private setHead(seq: number) {
    this.sql.exec("insert into meta (key, value) values ('head', ?) on conflict (key) do update set value = excluded.value", seq);
    this.cachedHead = seq;
  }

  /** The rows with these seqs, full, in seq order. Contiguous runs use a single range scan. */
  private rowsAt(seqs: number[], exactRange = false): Row[] {
    if (!seqs.length) return [];
    if (exactRange || (seqs.length > 1 && seqs[seqs.length - 1] - seqs[0] + 1 === seqs.length)) {
      return this.sql.exec<Row>(
        "select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq >= ? and seq <= ? order by seq",
        seqs[0], seqs[seqs.length - 1],
      ).toArray();
    }
    const out: Row[] = [];
    for (let i = 0; i < seqs.length; i += IN_CHUNK) {
      const part = seqs.slice(i, i + IN_CHUNK);
      out.push(...this.sql.exec<Row>(
        `select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq in (${part.map(() => "?").join(", ")}) order by seq`, ...part,
      ).toArray());
    }
    return out;
  }

  /** This room's generation, made on first use. */
  generation(): string {
    if (this.cachedGen !== null) return this.cachedGen;
    const stored = this.sql.exec<{ value: string }>("select value from room_meta where key = 'generation'").toArray()[0]?.value;
    if (stored) {
      this.cachedGen = stored;
      return stored;
    }
    const made = crypto.randomUUID();
    this.sql.exec("insert into room_meta (key, value) values ('generation', ?)", made);
    this.cachedGen = made;
    return made;
  }

  /** A new generation, after a destructive restore: every device's cursor stops counting. */
  rotateGeneration(): string {
    const made = crypto.randomUUID();
    this.sql.exec("insert into room_meta (key, value) values ('generation', ?) on conflict (key) do update set value = excluded.value", made);
    this.cachedGen = made;
    return made;
  }

  private storedRow(id: string): Row | undefined {
    return this.sql.exec<Row>("select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where id = ?", id).toArray()[0];
  }

  /** One push and pull, as POST /api/sync always did. `broadcast` is null when nothing changed. */
  /** The write at a seq, or undefined if none is there (0, or the row was rewritten to a later seq). */
  markAt(seq: number): CursorMark | undefined {
    if (seq <= 0) return undefined;
    const r = this.sql.exec<{ id: string; hlc: string }>("select id, hlc from entities where seq = ?", seq).toArray()[0];
    return r ? { id: r.id, hlc: r.hlc } : undefined;
  }

  /** Whether a device's cursor still points into this room's history. The write it was given at that
   *  seq is still there, or it moved on to a later seq under a newer stamp (rewritten). The same write
   *  at another seq, another write at that seq, or the write gone means the room was put back from an
   *  older copy and has taken writes past the cursor since (it never reuses a seq otherwise). */
  cursorHolds(since: number, mark: CursorMark): boolean {
    if (since <= 0) return true;
    const at = this.markAt(since);
    if (at) return at.id === mark.id && at.hlc === mark.hlc;
    const moved = this.storedRow(mark.id);
    return !!moved && moved.seq > since && hlcSupersedes(moved.hlc, mark.hlc);
  }

  sync({ since, changes, events, generation: theirs, mark }: SyncBody): { result: SyncResult; broadcast: Broadcast | null } {
    // One row per id, the newest. hlc strings are ASCII, so JS ordering matches the bytewise
    // ordering every client uses.
    const latest = new Map<string, WireEntity>();
    for (const c of changes) {
      const prev = latest.get(c.id);
      if (!prev || c.hlc > prev.hlc) latest.set(c.id, c);
    }
    const sentHlc = new Map([...latest.values()].map(c => [c.id, c.hlc]));

    const run = (): { result: SyncResult; broadcast: Broadcast | null } => {
      const from = this.head();
      let generation = this.generation();
      // A cursor of this generation past the head: the room was put back from an older copy. Every
      // other device's cursor may be just as wrong, and once a push moves the head past them nothing
      // would show it, so the room starts a new generation and they all pull again.
      if (theirs === generation && since > from) generation = this.rotateGeneration();
      // A cursor from another generation, or past the head, belongs to a room that is gone: pull
      // everything (the device's own pending edits below still land).
      const reset = since > from || (theirs !== undefined && theirs !== generation) || (mark !== undefined && !this.cursorHolds(since, mark));
      const pullFrom = reset ? 0 : since;
      let seq = from;
      const accepted: WireEntity[] = [];
      const lostIds: string[] = [];
      const rejected: string[] = [];
      const prepared: { c: WireEntity; json: string }[] = [];
      for (const raw of latest.values()) {
        // Stringify first and only walk the object tree with cleanText when NUL or lone surrogates appear.
        const rawJson = JSON.stringify(raw.data);
        const needsClean = rawJson.includes("\\u0000") || (typeof rawJson.isWellFormed === "function" ? !rawJson.isWellFormed() : /[\uD800-\uDFFF]/.test(rawJson));
        const c: WireEntity = needsClean ? { ...raw, data: cleanText(raw.data) as Record<string, unknown> } : raw;
        const json = needsClean ? JSON.stringify(c.data) : rawJson;
        if (json.length * 3 > MAX_ROW_BYTES && utf8Bytes(json) > MAX_ROW_BYTES) { rejected.push(c.id); continue; }
        prepared.push({ c, json });
      }
      const existing = prepared.length ? this.storedRows(prepared.map(p => p.c.id)) : new Map<string, Row>();
      const toWrite: { c: WireEntity; json: string; stored?: Row; needsRev: boolean }[] = [];
      const revCandidates: string[] = [];
      for (const { c, json } of prepared) {
        const stored = existing.get(c.id);
        if (stored !== undefined && !hlcSupersedes(c.hlc, stored.hlc)) {
          // A newer version is already here: send it back, even when its seq is behind the
          // caller's cursor, so the caller stops showing what lost. The same stamp with other
          // content (two writers that shouldn't share one) loses to the stored row the same way;
          // the same stamp and content is a retry, and nothing comes back.
          if (stored.hlc !== c.hlc || !sameContent(stored, c, json)) lostIds.push(c.id);
          continue;
        }
        const needsRev = !!(stored && this.history && !sameContent(stored, c, json));
        if (needsRev) revCandidates.push(stored!.id);
        toWrite.push({ c, json, stored, needsRev });
      }
      const revNow = revCandidates.length ? this.history!.now() : 0;
      const recentRevs = revCandidates.length ? this.recentRevisionIds(revCandidates, revNow - REVISION_COALESCE_MS) : null;
      const revsToKeep: Row[] = [];
      const upserts: { c: WireEntity; seq: number; json: string }[] = [];
      for (const { c, json, stored, needsRev } of toWrite) {
        if (needsRev && !recentRevs!.has(stored!.id)) revsToKeep.push(stored!);
        upserts.push({ c, seq: ++seq, json });
        accepted.push(c);
      }
      if (revsToKeep.length) this.keepRevisionsBatch(revsToKeep, revNow);
      if (upserts.length) this.upsertBatch(upserts);
      if (seq !== from) this.setHead(seq);

      if (events.length) this.insertEventsBatch(events);

      // The page always holds its first row, then stops before its rows' UTF-8 bytes pass
      // PULL_BYTES. The caller's own rows count towards the cursor but are not sent back: it already
      // has them. Sizes are read first (from SQLite, without the data), so only rows that go out are
      // ever read whole.
      const lost = new Set(lostIds);
      const sends = (m: { id: string; hlc: string }) => sentHlc.get(m.id) !== m.hlc || lost.has(m.id);
      const pageSeqs: number[] = [];
      const sendSeqs: number[] = [];
      let bytes = REPLY_OVERHEAD, last = pullFrom, full = false, exhausted = false;
      let lastMark: CursorMark | undefined;
      scan: while (pageSeqs.length < PULL_LIMIT) {
        const limit = Math.min(SCAN_CHUNK, PULL_LIMIT - pageSeqs.length);
        const metas = this.sql.exec<Meta>(
          `select seq, id, hlc, octet_length(data) + octet_length(id) + octet_length(kind) + octet_length(notebook_id) + octet_length(parent_id) + octet_length(hlc) + ${WIRE_FRAME} as n
           from entities where seq > ? order by seq limit ?`, last, limit,
        ).toArray();
        for (const m of metas) {
          const cost = sends(m) ? m.n : 0;
          if (pageSeqs.length && bytes + cost > PULL_BYTES) { full = true; break scan; }
          bytes += cost;
          pageSeqs.push(m.seq);
          if (cost) sendSeqs.push(m.seq);
          last = m.seq;
          lastMark = { id: m.id, hlc: m.hlc };
        }
        if (metas.length < limit) { exhausted = true; break; }
      }
      const more = full || (!exhausted && !!this.sql.exec("select 1 from entities where seq > ? limit 1", last).toArray().length);
      const out = this.rowsAt(sendSeqs, sendSeqs.length === pageSeqs.length && sendSeqs.length > 0).map(toWire);
      // Winners of this push's conflicts whose seq is behind the page go out too, within the same
      // budget; any that don't fit are named in `deferred`, so the caller keeps its losing copy
      // unacknowledged and asks again (and gets them then).
      const inPage = new Set(out.map(r => r.id));
      const deferred: string[] = [];
      for (const id of lostIds) {
        if (inPage.has(id)) continue;
        const r = existing.get(id) ?? this.storedRow(id);
        if (!r) continue;
        const n = utf8Bytes(r.data) + utf8Bytes(r.id) + utf8Bytes(r.kind) + utf8Bytes(r.notebook_id) + utf8Bytes(r.parent_id) + utf8Bytes(r.hlc) + WIRE_FRAME;
        if (out.length && bytes + n > PULL_BYTES) { deferred.push(id); continue; }
        bytes += n;
        out.push(toWire(r));
      }
      const cursor = pageSeqs.length ? last : pullFrom;
      const atCursor = pageSeqs.length ? lastMark : this.markAt(cursor);
      const lastAccepted = accepted.length ? accepted[accepted.length - 1] : undefined;
      const toMark = lastAccepted ? { id: lastAccepted.id, hlc: lastAccepted.hlc } : undefined;
      return {
        result: {
          changes: out, cursor, more: more || deferred.length > 0, head: seq,
          generation, ...(atCursor ? { mark: atCursor } : {}), ...(reset ? { reset: true as const } : {}),
          ...(deferred.length ? { deferred } : {}), ...(rejected.length ? { rejected } : {}),
        },
        broadcast: accepted.length ? { from, to: seq, generation, changes: accepted, ...(toMark ? { mark: toMark } : {}) } : null,
      };
    };
    // Pure read-only pulls (no incoming changes/events and no generation rotation) skip transactionSync overhead.
    if (!latest.size && !events.length && !(theirs !== undefined && since > this.head())) return run();
    return this.transaction(run);
  }

  /**
   * Every row in (after, upto], oldest first, as one JSON text: `{upto, after, done, changes}`.
   * Rows are copied out as stored, without parsing their data. A reply stops after SNAPSHOT_BYTES
   * with `done: false`; `after` is where to ask next. Once done, the device's cursor is `upto`.
   */
  snapshot({ after, upto, fresh, kinds }: SnapshotQuery): string {
    const head = this.head();
    const top = Math.min(upto ?? head, head);
    const parts: string[] = [];
    let last = after, bytes = 0, done = true;
    let topMark: CursorMark | undefined;
    // Deleted ink a fresh device never needs is skipped in SQLite, never read. Kinds are checked
    // against the schema's list (snapshotQuery) before they get here.
    const skip = (fresh ? ` and not (deleted = 1 and kind in (${[...DROPPED_WHEN_DELETED].map(k => `'${k}'`).join(", ")}))` : "")
      + (kinds ? ` and kind in (${kinds.map(k => `'${k}'`).join(", ")})` : "");
    let chunk = FETCH_CHUNK;
    scan: for (;;) {
      const rows = this.sql.exec<Row>(
        `select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq > ? and seq <= ?${skip} order by seq limit ?`,
        last, top, chunk,
      ).toArray();
      if (!rows.length) break;
      const beforeBytes = bytes;
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        last = r.seq;
        if (r.seq === top) topMark = { id: r.id, hlc: r.hlc };
        const text = wireText(r);
        parts.push(text);
        bytes += utf8Bytes(text) + 1;
        if (bytes >= SNAPSHOT_BYTES) {
          done = i < rows.length - 1
            ? false
            : !this.sql.exec(`select 1 from entities where seq > ? and seq <= ?${skip} limit 1`, last, top).toArray().length;
          break scan;
        }
      }
      if (rows.length < chunk) break;
      // Ramp chunk size when rows are small (avg < 8 KB) to cut SQLite round-trips up to 8x.
      if (chunk < FETCH_CHUNK_MAX && (bytes - beforeBytes) < rows.length * 8192) chunk = Math.min(FETCH_CHUNK_MAX, chunk * 4);
    }
    const mark = done ? (topMark ?? this.markAt(top)) : undefined;
    return `{"upto":${top},"after":${done ? top : last},"done":${done},"generation":${JSON.stringify(this.generation())}${mark ? `,"mark":${JSON.stringify(mark)}` : ""},"changes":[${parts.join(",")}]}`;
  }

  /** The one-time copy from Postgres. Keeps each row's seq; a row already here with a newer hlc
   * stays. Never broadcast: devices pull what they don't have. */
  importRows({ rows, events, head }: ImportBody) {
    return this.transaction(() => {
      let top = this.head(), written = 0;
      const existing = rows.length ? this.storedHlcs(rows.map(r => r.id)) : new Map<string, string>();
      const toUpsert: { c: WireEntity; seq: number; json: string }[] = [];
      for (const r of rows) {
        const stored = existing.get(r.id);
        if (stored === undefined || hlcSupersedes(r.hlc, stored)) {
          toUpsert.push({ c: r, seq: r.seq, json: JSON.stringify(cleanText(r.data)) });
          existing.set(r.id, r.hlc);
          written++;
        }
        top = Math.max(top, r.seq);
      }
      if (toUpsert.length) this.upsertBatch(toUpsert);
      if (events.length) this.insertEventsBatch(events);
      top = Math.max(top, head ?? 0);
      this.setHead(top);
      return { written, head: top };
    });
  }

  /** Counts and a digest of every (id, hlc, seq), to check an import against Postgres. */
  async verify() {
    const rows = this.sql.exec<{ id: string; hlc: string; seq: number }>("select id, hlc, seq from entities order by id").toArray();
    const text = rows.map(r => `${r.id} ${r.hlc} ${r.seq}`).join("\n");
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    const events = this.sql.exec<{ n: number }>("select count(*) as n from events").toArray()[0]?.n ?? 0;
    return { entities: rows.length, events, head: this.head(), digest: [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, "0")).join("") };
  }
}

export const parseSync = (v: unknown) => syncBody.safeParse(v);
export const parseSnapshot = (v: unknown) => snapshotQuery.safeParse(v);
