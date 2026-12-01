import { z } from "zod";

// The sync store: one SQLite database per user, inside that user's Durable Object. A port of the
// old Postgres route (src/app/api/sync/route.ts before the move), with the same wire format so the
// clients' push/pull code is unchanged. Writes are last-writer-wins per entity on the hlc; every
// accepted write takes the next seq, and clients pull "everything after my cursor".
//
// A Durable Object runs one request at a time and every call here is synchronous, so allocating
// seqs and committing happen in seq order without the advisory lock Postgres needed.

export const PULL_LIMIT = 200;
/** Pasted images ride in their rows, so a page also stops once its data passes this size. */
export const PULL_BYTES = 3_000_000;

const entity = z.object({
  id: z.string().min(1).max(100),
  kind: z.enum(["notebook", "section", "stroke", "textbox", "image", "presence", "folder"]),
  notebookId: z.string().max(100),
  parentId: z.string().max(100),
  data: z.record(z.string(), z.unknown()),
  hlc: z.string().min(1).max(100),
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
}
/** What other devices are sent after a push: every row in (from, to], so a device whose cursor is
 * in that range can apply them and move straight to `to`. */
export interface Broadcast {
  from: number;
  to: number;
  changes: WireEntity[];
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

const SCHEMA = [
  `create table if not exists entities (id text primary key, kind text not null, notebook_id text not null,
     parent_id text not null default '', data text not null, hlc text not null,
     deleted integer not null default 0, seq integer not null)`,
  `create unique index if not exists entities_seq on entities (seq)`,
  `create table if not exists events (id text primary key, notebook_id text not null, section_id text,
     type text not null, t integer not null, device text not null, data text not null)`,
  `create table if not exists meta (key text primary key, value integer not null)`,
];

// Strings that came from PDF text extraction can hold \u0000 and unpaired surrogates. SQLite keeps
// them, but Postgres jsonb (a mirror, an export) rejects the whole row, so strip them on the way in.
export function cleanText(v: unknown): unknown {
  if (typeof v === "string") return v.replace(/\0/g, "").toWellFormed();
  if (Array.isArray(v)) return v.map(cleanText);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [cleanText(k) as string, cleanText(x)]));
  return v;
}

const toWire = (r: Row): WireEntity => ({
  id: r.id, kind: r.kind as WireEntity["kind"], notebookId: r.notebook_id, parentId: r.parent_id,
  data: JSON.parse(r.data) as Record<string, unknown>, hlc: r.hlc, deleted: r.deleted ? 1 : 0,
});

export class SyncStore {
  constructor(private sql: Sql, private transaction: <T>(fn: () => T) => T) {
    for (const s of SCHEMA) sql.exec(s);
  }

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

  private storedHlc(id: string): string | undefined {
    return this.sql.exec<{ hlc: string }>("select hlc from entities where id = ?", id).toArray()[0]?.hlc;
  }

  /** One push and pull, as POST /api/sync always did. `broadcast` is null when nothing changed. */
  sync({ since, changes, events }: SyncBody): { result: SyncResult; broadcast: Broadcast | null } {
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
      let seq = from;
      const accepted: WireEntity[] = [];
      const lostIds: string[] = [];
      for (const c of latest.values()) {
        const stored = this.storedHlc(c.id);
        if (stored !== undefined && stored >= c.hlc) {
          // A newer version is already here: send it back, even when its seq is behind the
          // caller's cursor, so the caller stops showing what lost.
          if (stored > c.hlc) lostIds.push(c.id);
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
        since, PULL_LIMIT + 1,
      ).toArray();
      const page: Row[] = [];
      let bytes = 0;
      for (const r of rows.slice(0, PULL_LIMIT)) {
        const own = sentHlc.get(r.id) === r.hlc;
        bytes += own ? 0 : r.data.length;
        if (page.length && bytes > PULL_BYTES) break;
        page.push(r);
      }
      const out = page.filter(r => sentHlc.get(r.id) !== r.hlc).map(toWire);
      const inPage = new Set(out.map(r => r.id));
      for (const id of lostIds) {
        if (inPage.has(id)) continue;
        const r = this.sql.exec<Row>("select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where id = ?", id).toArray()[0];
        if (r) out.push(toWire(r));
      }
      return {
        result: { changes: out, cursor: page.length ? page[page.length - 1].seq : since, more: page.length < rows.length },
        broadcast: accepted.length ? { from, to: seq, changes: accepted.map(c => ({ ...c, data: cleanText(c.data) as Record<string, unknown> })) } : null,
      };
    });
  }

  /** The one-time copy from Postgres. Keeps each row's seq; a row already here with a newer hlc
   * stays. Never broadcast: devices pull what they don't have. */
  importRows({ rows, events, head }: ImportBody) {
    return this.transaction(() => {
      let top = this.head(), written = 0;
      for (const r of rows) {
        const stored = this.storedHlc(r.id);
        if (stored === undefined || stored < r.hlc) { this.upsert(r, r.seq); written++; }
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

  /** Whether each notebook exists and is deleted, for the PDF sweep on Vercel. Missing ids are left out. */
  notebooks(ids: string[]): Record<string, { deleted: boolean }> {
    const out: Record<string, { deleted: boolean }> = {};
    for (const id of ids) {
      const r = this.sql.exec<{ deleted: number }>("select deleted from entities where id = ? and kind = 'notebook'", id).toArray()[0];
      if (r) out[id] = { deleted: !!r.deleted };
    }
    return out;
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
