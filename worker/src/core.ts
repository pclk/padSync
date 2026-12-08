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
  kind: z.enum(["notebook", "section", "stroke", "textbox", "image", "presence", "folder", "card", "cardstate", "source", "study"]),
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
  kinds: z.array(z.enum(["notebook", "section", "stroke", "textbox", "image", "presence", "folder", "card", "cardstate", "source", "study"])).min(1).max(11).optional(),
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
    let changed = false;
    const entries = Object.entries(v).map(([k, x]) => {
      const ck = cleanText(k) as string, cx = cleanText(x);
      if (ck !== k || cx !== x) changed = true;
      return [ck, cx] as const;
    });
    return changed ? Object.fromEntries(entries) : v;
  }
  return v;
}

const encoder = new TextEncoder();
/** UTF-8 bytes of a string: what a budget is spent on, not UTF-16 units. */
export const utf8Bytes = (s: string) => encoder.encode(s).byteLength;
/** The largest row the room stores (a Durable Object's SQLite row holds 8 MB): bigger ones are refused, by id. */
export const MAX_ROW_BYTES = 6_000_000;
/** What a sync reply spends besides its rows: the envelope, cursor, head, generation and flags. */
const REPLY_OVERHEAD = 256;
/** Rows are read in small batches, so a page of big rows never holds more than its budget in memory. */
const SCAN_CHUNK = 256, FETCH_CHUNK = 32;

/** Whether a stored row holds exactly what `c` (already clean, serialized as `json`) would write: a retried push. */
const sameContent = (r: Row, c: WireEntity, json: string) =>
  r.kind === c.kind && r.notebook_id === c.notebookId && r.parent_id === c.parentId && (r.deleted ? 1 : 0) === c.deleted && r.data === json;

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
  /** The tables must exist: ensureRoomSchema (worker/src/schema.ts) creates them. With `revisions`
   *  (the room), each row a write replaces is kept in entity_revisions, stamped by `now`. */
  constructor(private sql: Sql, private transaction: <T>(fn: () => T) => T, private history?: { now(): number }) {}

  /** Keeps `stored` as an earlier version, unless the row was already kept moments ago (the start of a burst stays). */
  private keepRevision(stored: Row) {
    const now = this.history!.now();
    const recent = this.sql.exec<{ n: number }>("select 1 as n from entity_revisions where entity_id = ? and saved_at > ? limit 1", stored.id, now - REVISION_COALESCE_MS).toArray().length;
    if (recent) return;
    this.sql.exec(
      `insert into entity_revisions (entity_id, hlc, kind, notebook_id, parent_id, data, deleted, saved_at) values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (entity_id, hlc) do nothing`,
      stored.id, stored.hlc, stored.kind, stored.notebook_id, stored.parent_id, stored.data, stored.deleted ? 1 : 0, now,
    );
  }

  /** The newest seq handed out. */
  head(): number {
    return this.sql.exec<{ value: number }>("select value from meta where key = 'head'").toArray()[0]?.value ?? 0;
  }

  private setHead(seq: number) {
    this.sql.exec("insert into meta (key, value) values ('head', ?) on conflict (key) do update set value = excluded.value", seq);
  }

  /** Stores a row whose data is already clean (cleanText), as `json` when the caller has it. */
  private upsert(c: WireEntity, seq: number, json = JSON.stringify(c.data)) {
    this.sql.exec(
      `insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set kind = excluded.kind, notebook_id = excluded.notebook_id, parent_id = excluded.parent_id,
         data = excluded.data, hlc = excluded.hlc, deleted = excluded.deleted, seq = excluded.seq`,
      c.id, c.kind, c.notebookId, c.parentId, json, c.hlc, c.deleted, seq,
    );
  }

  /** The rows with these seqs, full, a few at a time; in seq order. */
  private rowsAt(seqs: number[]): Row[] {
    const out: Row[] = [];
    for (let i = 0; i < seqs.length; i += FETCH_CHUNK) {
      const part = seqs.slice(i, i + FETCH_CHUNK);
      out.push(...this.sql.exec<Row>(
        `select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq in (${part.map(() => "?").join(", ")}) order by seq`, ...part,
      ).toArray());
    }
    return out;
  }

  /** This room's generation, made on first use. */
  generation(): string {
    const stored = this.sql.exec<{ value: string }>("select value from room_meta where key = 'generation'").toArray()[0]?.value;
    if (stored) return stored;
    const made = crypto.randomUUID();
    this.sql.exec("insert into room_meta (key, value) values ('generation', ?)", made);
    return made;
  }

  /** A new generation, after a destructive restore: every device's cursor stops counting. */
  rotateGeneration(): string {
    const made = crypto.randomUUID();
    this.sql.exec("insert into room_meta (key, value) values ('generation', ?) on conflict (key) do update set value = excluded.value", made);
    return made;
  }

  private storedRow(id: string): Row | undefined {
    return this.sql.exec<Row>("select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where id = ?", id).toArray()[0];
  }

  private storedHlc(id: string): string | undefined {
    return this.sql.exec<{ hlc: string }>("select hlc from entities where id = ?", id).toArray()[0]?.hlc;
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

    return this.transaction(() => {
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
      for (const raw of latest.values()) {
        // Cleaned once: the same copy is stored and broadcast.
        const c: WireEntity = { ...raw, data: cleanText(raw.data) as Record<string, unknown> };
        const json = JSON.stringify(c.data);
        if (utf8Bytes(json) > MAX_ROW_BYTES) { rejected.push(c.id); continue; }
        const stored = this.storedRow(c.id);
        if (stored !== undefined && !hlcSupersedes(c.hlc, stored.hlc)) {
          // A newer version is already here: send it back, even when its seq is behind the
          // caller's cursor, so the caller stops showing what lost. The same stamp with other
          // content (two writers that shouldn't share one) loses to the stored row the same way;
          // the same stamp and content is a retry, and nothing comes back.
          if (stored.hlc !== c.hlc || !sameContent(stored, c, json)) lostIds.push(c.id);
          continue;
        }
        if (stored && this.history && !sameContent(stored, c, json)) this.keepRevision(stored);
        this.upsert(c, ++seq, json);
        accepted.push(c);
      }
      if (seq !== from) this.setHead(seq);

      for (const e of events) {
        this.sql.exec(
          "insert into events (id, notebook_id, section_id, type, t, device, data) values (?, ?, ?, ?, ?, ?, ?) on conflict (id) do nothing",
          e.id, e.notebookId, e.sectionId, e.type, e.t, e.device, JSON.stringify(cleanText(e.data)),
        );
      }

      // The page always holds its first row, then stops before its rows' UTF-8 bytes pass
      // PULL_BYTES. The caller's own rows count towards the cursor but are not sent back: it already
      // has them. Sizes are read first (from SQLite, without the data), so only rows that go out are
      // ever read whole.
      const lost = new Set(lostIds);
      const sends = (m: { id: string; hlc: string }) => sentHlc.get(m.id) !== m.hlc || lost.has(m.id);
      const pageSeqs: number[] = [];
      const sendSeqs: number[] = [];
      let bytes = REPLY_OVERHEAD, last = pullFrom, full = false;
      scan: while (pageSeqs.length < PULL_LIMIT) {
        const metas = this.sql.exec<Meta>(
          `select seq, id, hlc, length(cast(data as blob)) + length(cast(id || kind || notebook_id || parent_id || hlc as blob)) + ${WIRE_FRAME} as n
           from entities where seq > ? order by seq limit ?`, last, Math.min(SCAN_CHUNK, PULL_LIMIT - pageSeqs.length),
        ).toArray();
        for (const m of metas) {
          const cost = sends(m) ? m.n : 0;
          if (pageSeqs.length && bytes + cost > PULL_BYTES) { full = true; break scan; }
          bytes += cost;
          pageSeqs.push(m.seq);
          if (cost) sendSeqs.push(m.seq);
          last = m.seq;
        }
        if (metas.length < SCAN_CHUNK) break;
      }
      const more = full || !!this.sql.exec("select 1 from entities where seq > ? limit 1", last).toArray().length;
      const out = this.rowsAt(sendSeqs).map(toWire);
      // Winners of this push's conflicts whose seq is behind the page go out too, within the same
      // budget; any that don't fit are named in `deferred`, so the caller keeps its losing copy
      // unacknowledged and asks again (and gets them then).
      const inPage = new Set(out.map(r => r.id));
      const deferred: string[] = [];
      for (const id of lostIds) {
        if (inPage.has(id)) continue;
        const m = this.sql.exec<Meta>(
          `select seq, id, hlc, length(cast(data as blob)) + length(cast(id || kind || notebook_id || parent_id || hlc as blob)) + ${WIRE_FRAME} as n from entities where id = ?`, id,
        ).toArray()[0];
        if (!m) continue;
        if (out.length && bytes + m.n > PULL_BYTES) { deferred.push(id); continue; }
        bytes += m.n;
        const r = this.storedRow(id);
        if (r) out.push(toWire(r));
      }
      const cursor = pageSeqs.length ? last : pullFrom;
      const atCursor = this.markAt(cursor);
      const toMark = seq !== from ? this.markAt(seq) : undefined;
      return {
        result: {
          changes: out, cursor, more: more || deferred.length > 0, head: this.head(),
          generation, ...(atCursor ? { mark: atCursor } : {}), ...(reset ? { reset: true as const } : {}),
          ...(deferred.length ? { deferred } : {}), ...(rejected.length ? { rejected } : {}),
        },
        broadcast: accepted.length ? { from, to: seq, generation, changes: accepted, ...(toMark ? { mark: toMark } : {}) } : null,
      };
    });
  }

  /**
   * Every row in (after, upto], oldest first, as one JSON text: `{upto, after, done, changes}`.
   * Rows are copied out as stored, without parsing their data. A reply stops after SNAPSHOT_BYTES
   * with `done: false`; `after` is where to ask next. Once done, the device's cursor is `upto`.
   */
  snapshot({ after, upto, fresh, kinds }: SnapshotQuery): string {
    const top = Math.min(upto ?? this.head(), this.head());
    const parts: string[] = [];
    let last = after, bytes = 0, done = true;
    // Deleted ink a fresh device never needs is skipped in SQLite, never read. Kinds are checked
    // against the schema's list (snapshotQuery) before they get here.
    const skip = (fresh ? ` and not (deleted = 1 and kind in (${[...DROPPED_WHEN_DELETED].map(k => `'${k}'`).join(", ")}))` : "")
      + (kinds ? ` and kind in (${kinds.map(k => `'${k}'`).join(", ")})` : "");
    scan: for (;;) {
      const seqs = this.sql.exec<{ seq: number }>(
        `select seq from entities where seq > ? and seq <= ?${skip} order by seq limit ?`, last, top, FETCH_CHUNK,
      ).toArray().map(r => r.seq);
      if (!seqs.length) break;
      for (const r of this.rowsAt(seqs)) {
        last = r.seq;
        const text = wireText(r);
        parts.push(text);
        bytes += utf8Bytes(text) + 1;
        if (bytes >= SNAPSHOT_BYTES) {
          done = !this.sql.exec(`select 1 from entities where seq > ? and seq <= ?${skip} limit 1`, last, top).toArray().length;
          break scan;
        }
      }
    }
    const mark = done ? this.markAt(top) : undefined;
    return `{"upto":${top},"after":${done ? top : last},"done":${done},"generation":${JSON.stringify(this.generation())}${mark ? `,"mark":${JSON.stringify(mark)}` : ""},"changes":[${parts.join(",")}]}`;
  }

  /** The one-time copy from Postgres. Keeps each row's seq; a row already here with a newer hlc
   * stays. Never broadcast: devices pull what they don't have. */
  importRows({ rows, events, head }: ImportBody) {
    return this.transaction(() => {
      let top = this.head(), written = 0;
      for (const r of rows) {
        const stored = this.storedHlc(r.id);
        if (stored === undefined || hlcSupersedes(r.hlc, stored)) { this.upsert(r, r.seq, JSON.stringify(cleanText(r.data))); written++; }
        top = Math.max(top, r.seq);
      }
      for (const e of events) {
        this.sql.exec(
          "insert into events (id, notebook_id, section_id, type, t, device, data) values (?, ?, ?, ?, ?, ?, ?) on conflict (id) do nothing",
          e.id, e.notebookId, e.sectionId, e.type, e.t, e.device, JSON.stringify(cleanText(e.data)),
        );
      }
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
