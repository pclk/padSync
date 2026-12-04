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

export const syncBody = z.object({
  since: z.number().int().nonnegative(),
  /** The room generation the device's cursor belongs to (SyncResult.generation); a different one, or
   *  a cursor past the head, means the room was restored or recreated and the device pulls from 0. */
  generation: z.string().min(1).max(100).optional(),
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
});
export type SnapshotQuery = z.infer<typeof snapshotQuery>;
/** What other devices are sent after a push: every row in (from, to], so a device whose cursor is
 * in that range can apply them and move straight to `to`. */
export interface Broadcast {
  from: number;
  to: number;
  changes: WireEntity[];
  generation: string;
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

/** Text facts about the room (its generation); worker/src/schema.ts v2 creates it. */
export const ROOM_META_SCHEMA = `create table if not exists room_meta (key text primary key, value text not null)`;

// Strings that came from PDF text extraction can hold \u0000 and unpaired surrogates. SQLite keeps
// them, but Postgres jsonb (a mirror, an export) rejects the whole row, so strip them on the way in.
export function cleanText(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\0/g, "").toWellFormed();
  if (Array.isArray(v)) return v.map(cleanText);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k) as string, cleanText(x)]));
  return v;
}

/** Whether a stored row holds exactly what `c` would write (a retried push). */
const sameContent = (r: Row, c: WireEntity) =>
  r.kind === c.kind && r.notebook_id === c.notebookId && r.parent_id === c.parentId && (r.deleted ? 1 : 0) === c.deleted
  && r.data === JSON.stringify(cleanText(c.data));

const toWire = (r: Row): WireEntity => ({
  id: r.id, kind: r.kind as WireEntity["kind"], notebookId: r.notebook_id, parentId: r.parent_id,
  data: JSON.parse(r.data) as Record<string, unknown>, hlc: r.hlc, deleted: r.deleted ? 1 : 0,
});

export class SyncStore {
  /** The tables must exist: ensureRoomSchema (worker/src/schema.ts) creates them. */
  constructor(private sql: Sql, private transaction: <T>(fn: () => T) => T) {}

  /** The newest seq handed out. */
  head(): number {
    return this.sql.exec<{ value: number }>("select value from meta where key = 'head'").toArray()[0]?.value ?? 0;
  }

  private setHead(seq: number) {
    this.sql.exec("insert into meta (key, value) values ('head', ?) on conflict (key) do update set value = excluded.value", seq);
  }

  private upsert(c: WireEntity, seq: number) {
    this.sql.exec(
      `insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values (?, ?, ?, ?, ?, ?, ?, ?)
       on conflict (id) do update set kind = excluded.kind, notebook_id = excluded.notebook_id, parent_id = excluded.parent_id,
         data = excluded.data, hlc = excluded.hlc, deleted = excluded.deleted, seq = excluded.seq`,
      c.id, c.kind, c.notebookId, c.parentId, JSON.stringify(cleanText(c.data)), c.hlc, c.deleted, seq,
    );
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
  sync({ since, changes, events, generation: theirs }: SyncBody): { result: SyncResult; broadcast: Broadcast | null } {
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
      const generation = this.generation();
      // A cursor from another generation, or past the head, belongs to a room that is gone: pull
      // everything (the device's own pending edits below still land).
      const reset = since > from || (theirs !== undefined && theirs !== generation);
      const pullFrom = reset ? 0 : since;
      let seq = from;
      const accepted: WireEntity[] = [];
      const lostIds: string[] = [];
      for (const c of latest.values()) {
        const stored = this.storedRow(c.id);
        if (stored !== undefined && !hlcSupersedes(c.hlc, stored.hlc)) {
          // A newer version is already here: send it back, even when its seq is behind the
          // caller's cursor, so the caller stops showing what lost. The same stamp with other
          // content (two writers that shouldn't share one) loses to the stored row the same way;
          // the same stamp and content is a retry, and nothing comes back.
          if (stored.hlc !== c.hlc || !sameContent(stored, c)) lostIds.push(c.id);
          continue;
        }
        this.upsert(c, ++seq);
        accepted.push(c);
      }
      if (seq !== from) this.setHead(seq);

      for (const e of events) {
        this.sql.exec(
          "insert into events (id, notebook_id, section_id, type, t, device, data) values (?, ?, ?, ?, ?, ?, ?) on conflict (id) do nothing",
          e.id, e.notebookId, e.sectionId, e.type, e.t, e.device, JSON.stringify(cleanText(e.data)),
        );
      }

      // The page always holds its first row, then stops before its data passes PULL_BYTES. The
      // caller's own rows count towards the cursor but are not sent back: it already has them.
      const rows = this.sql.exec<Row>(
        "select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq > ? order by seq limit ?",
        pullFrom, PULL_LIMIT + 1,
      ).toArray();
      const page: Row[] = [];
      let bytes = 0;
      for (const r of rows.slice(0, PULL_LIMIT)) {
        const own = sentHlc.get(r.id) === r.hlc;
        bytes += own ? 0 : r.data.length;
        if (page.length && bytes > PULL_BYTES) break;
        page.push(r);
      }
      const lost = new Set(lostIds);
      const out = page.filter(r => sentHlc.get(r.id) !== r.hlc || lost.has(r.id)).map(toWire);
      const inPage = new Set(out.map(r => r.id));
      for (const id of lostIds) {
        if (inPage.has(id)) continue;
        const r = this.storedRow(id);
        if (r) out.push(toWire(r));
      }
      return {
        result: {
          changes: out, cursor: page.length ? page[page.length - 1].seq : pullFrom, more: page.length < rows.length, head: this.head(),
          generation, ...(reset ? { reset: true as const } : {}),
        },
        broadcast: accepted.length ? { from, to: seq, generation, changes: accepted.map(c => ({ ...c, data: cleanText(c.data) as Record<string, unknown> })) } : null,
      };
    });
  }

  /**
   * Every row in (after, upto], oldest first, as one JSON text: `{upto, after, done, changes}`.
   * Rows are copied out as stored, without parsing their data. A reply stops after SNAPSHOT_BYTES
   * with `done: false`; `after` is where to ask next. Once done, the device's cursor is `upto`.
   */
  snapshot({ after, upto, fresh }: SnapshotQuery): string {
    const top = Math.min(upto ?? this.head(), this.head());
    const parts: string[] = [];
    let last = after, bytes = 0, done = true;
    scan: for (;;) {
      const rows = this.sql.exec<Row>(
        "select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq > ? and seq <= ? order by seq limit ?",
        last, top, PULL_LIMIT,
      ).toArray();
      if (!rows.length) break;
      for (const r of rows) {
        last = r.seq;
        if (fresh && r.deleted && DROPPED_WHEN_DELETED.has(r.kind)) continue;
        const text = `{"id":${JSON.stringify(r.id)},"kind":${JSON.stringify(r.kind)},"notebookId":${JSON.stringify(r.notebook_id)},"parentId":${JSON.stringify(r.parent_id)},"data":${r.data},"hlc":${JSON.stringify(r.hlc)},"deleted":${r.deleted ? 1 : 0}}`;
        parts.push(text);
        bytes += text.length;
        if (bytes >= SNAPSHOT_BYTES) {
          done = !this.sql.exec("select 1 from entities where seq > ? and seq <= ? limit 1", last, top).toArray().length;
          break scan;
        }
      }
    }
    return `{"upto":${top},"after":${done ? top : last},"done":${done},"generation":${JSON.stringify(this.generation())},"changes":[${parts.join(",")}]}`;
  }

  /** The one-time copy from Postgres. Keeps each row's seq; a row already here with a newer hlc
   * stays. Never broadcast: devices pull what they don't have. */
  importRows({ rows, events, head }: ImportBody) {
    return this.transaction(() => {
      let top = this.head(), written = 0;
      for (const r of rows) {
        const stored = this.storedHlc(r.id);
        if (stored === undefined || hlcSupersedes(r.hlc, stored)) { this.upsert(r, r.seq); written++; }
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
