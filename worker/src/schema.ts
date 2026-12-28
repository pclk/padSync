import { AREAS } from "./api/areas";
import { artifacts } from "./api/artifacts";
import { nativeAuth } from "./api/native-auth";
import type { RoomContext } from "./api/types";
import { REVISIONS_SCHEMA, ROOM_META_SCHEMA, SYNC_SCHEMA, type Sql } from "./core";

// The room's SQLite schema, by version. A room records the versions it has applied in
// schema_migrations, so waking an up-to-date room is one read, and a change to a table that live
// rooms already have is an ordered step here (an `alter table`), never an edit to a `create table if
// not exists` that existing rooms would skip. Areas' `schema` lists are the v1 baseline.

export interface Migration {
  version: number;
  name: string;
  up(sql: Sql): void;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    // Every table and index as they stood before versions were recorded. Idempotent, so it also runs
    // cleanly on rooms created before this (they have the tables, not the version).
    version: 1,
    name: "baseline",
    up(sql) {
      for (const s of SYNC_SCHEMA) sql.exec(s);
      for (const area of AREAS) for (const s of area.schema ?? []) sql.exec(s);
    },
  },
  {
    // The room's generation (SyncStore.generation), so devices notice a restored or recreated room.
    version: 2,
    name: "room generation",
    up(sql) {
      sql.exec(ROOM_META_SCHEMA);
      sql.exec("insert into room_meta (key, value) values ('generation', ?) on conflict (key) do nothing", crypto.randomUUID());
    },
  },
  {
    // When a PDF upload's state was last taken (worker/src/api/files.ts): a complete or delete
    // stuck for a day is swept, one under way is not.
    version: 3,
    name: "pdf state time",
    up(sql) {
      sql.exec("alter table notebook_pdfs add column state_at integer not null default 0");
    },
  },
  {
    // Each claim's lease (worker/src/api/jobs.ts claim): a replaced run, even on the same Mac, can't
    // write to the job's new run.
    version: 4,
    name: "job claim lease",
    up(sql) {
      sql.exec("alter table jobs add column claim_id text");
    },
  },
  {
    // Chat polling and search (worker/src/api/chat.ts getTurns, list):
    // - rev: every insert or change of a job takes the next number of one room-wide sequence (two
    //   triggers), so a poll asks for "after rev N" and never misses a change in the same millisecond;
    // - output_rev / thinking_rev: bumped when a turn's text is replaced rather than extended (a
    //   reclaim, a resent answer), so a device never splices new text onto an old prefix;
    // - chat_search: every turn's question, and its answer once finished, in an FTS5 trigram index
    //   (substring search without reading every old answer); streaming never touches it;
    // - indexes for incremental polls (changed or active turns) and standalone job lists.
    version: 5,
    name: "chat revisions and search",
    up(sql) {
      sql.exec("alter table jobs add column rev integer not null default 0");
      sql.exec("alter table jobs add column output_rev integer not null default 0");
      sql.exec("alter table jobs add column thinking_rev integer not null default 0");
      sql.exec("create table if not exists job_rev (n integer not null)");
      sql.exec("insert into job_rev (n) select 0 where not exists (select 1 from job_rev)");
      sql.exec(`create trigger if not exists jobs_rev_insert after insert on jobs for each row begin
        update job_rev set n = n + 1;
        update jobs set rev = (select n from job_rev) where rowid = new.rowid;
      end`);
      sql.exec(`create trigger if not exists jobs_rev_update after update on jobs for each row when new.rev = old.rev begin
        update job_rev set n = n + 1;
        update jobs set rev = (select n from job_rev) where rowid = new.rowid;
      end`);
      sql.exec("create index if not exists jobs_thread_rev_idx on jobs(thread_id, rev) where thread_id is not null");
      sql.exec("create index if not exists jobs_thread_active_idx on jobs(thread_id, turn) where thread_id is not null and status in ('uploading', 'queued', 'running')");
      sql.exec("create index if not exists jobs_standalone_notebook_idx on jobs(notebook_id, created_at) where thread_id is null");
      sql.exec("create virtual table if not exists chat_search using fts5(thread_id unindexed, job_id unindexed, text, tokenize = 'trigram')");
      const doc = (j: string) => `${j}.question || char(10) || (case when ${j}.status in ('uploading', 'queued', 'running') then '' else ${j}.output end)`;
      // A turn's entry has its job's rowid, so replacing it is a lookup, not a scan of the index.
      sql.exec(`insert into chat_search (rowid, thread_id, job_id, text) select rowid, thread_id, id, ${doc("jobs")} from jobs where thread_id is not null`);
      sql.exec(`create trigger if not exists jobs_search_insert after insert on jobs for each row when new.thread_id is not null begin
        insert into chat_search (rowid, thread_id, job_id, text) values (new.rowid, new.thread_id, new.id, ${doc("new")});
      end`);
      // Only a new question, or a change of status (a finished answer), reindexes: not each streamed chunk.
      sql.exec(`create trigger if not exists jobs_search_update after update of question, status on jobs for each row
        when new.thread_id is not null and (new.question is not old.question or new.status is not old.status) begin
        delete from chat_search where rowid = old.rowid;
        insert into chat_search (rowid, thread_id, job_id, text) values (new.rowid, new.thread_id, new.id, ${doc("new")});
      end`);
      sql.exec(`create trigger if not exists jobs_search_delete after delete on jobs for each row begin
        delete from chat_search where rowid = old.rowid;
      end`);
    },
  },  {
    // Page history (FT-014): the version of a row each write replaced, pruned by
    // worker/src/api/history.ts's housekeeping (50 per row, 30 days).
    version: 6,
    name: "entity revisions",
    up(sql) {
      for (const s of REVISIONS_SCHEMA) sql.exec(s);
    },
  },  {
    // A snapshot of some kinds only (FT-042: a fresh phone's notebooks and cards before any ink)
    // walks those rows in seq order without reading the rest.
    version: 7,
    name: "entities by kind and seq",
    up(sql) {
      sql.exec("create index if not exists entities_kind_seq on entities (kind, seq)");
    },
  },
  {
    // The native app's sign-in (worker/src/api/native-auth.ts): OAuth transactions, one-time
    // exchange codes and revocable native sessions, all stored as hashes.
    version: 8,
    name: "native sessions",
    up(sql) {
      for (const s of nativeAuth.schema ?? []) sql.exec(s);
    },
  },
  {
    // Canonical layout artifacts (worker/src/api/artifacts.ts): which revisions have one, and whose.
    version: 9,
    name: "layout artifacts",
    up(sql) {
      for (const s of artifacts.schema ?? []) sql.exec(s);
    },
  },
  {
    // Indexes for page history queries (notebook_id + parent_id) and revision coalesce lookups (entity_id + saved_at).
    version: 10,
    name: "history and revision indexes",
    up(sql) {
      sql.exec("create index if not exists idx_entities_nb_parent on entities (notebook_id, parent_id)");
      sql.exec("create index if not exists idx_entity_revisions_entity_saved on entity_revisions (entity_id, saved_at)");
    },
  },
  {
    // Composite indexes for unreachable PDF sweeps (worker/src/api/files.ts) to eliminate full table scans.
    version: 11,
    name: "pdf sweep indexes",
    up(sql) {
      sql.exec("create index if not exists notebook_pdfs_ready_created on notebook_pdfs (ready, created_at)");
      sql.exec("create index if not exists notebook_pdfs_ready_state on notebook_pdfs (ready, state_at)");
    },
  },
  {
    // Composite indexes eliminating TEMP B-TREE sorts on job_steps incremental polls and section history.
    version: 12,
    name: "steps and history sort indexes",
    up(sql) {
      sql.exec("create index if not exists job_subtasks_job_updated on job_subtasks (job_id, updated_at)");
      sql.exec("create index if not exists idx_entities_nb_parent_hlc on entities (notebook_id, parent_id, hlc desc)");
    },
  },
  {
    version: 13,
    name: "pipeline workspace",
    up(sql) {
      sql.exec("create table if not exists pipeline_artifacts (job_id text not null, key text not null, data text not null, revision integer not null, primary key(job_id,key))");
    },
  },
  {
    version: 14,
    name: "active pipeline calls",
    up(sql) {
      // A slow OCR call may still be running after many shorter calls finish.
      // Keep the live query proportional to current concurrency, not run length.
      sql.exec("create index if not exists job_subtasks_running on job_subtasks(job_id, updated_at) where json_extract(data,'$.status')='running'");
    },
  },
  {
    // A course run's pictures (slides, textbook pages), apart from its pages: a page names them and
    // the app puts them in (worker/src/api/jobs.ts pictures), so none is dropped to fit a result.
    version: 15,
    name: "pipeline pictures",
    up(sql) {
      sql.exec("create table if not exists pipeline_pictures (job_id text not null, id text not null, mime text not null, data text not null, size integer not null, primary key(job_id,id))");
    },
  },
  {
    version: 16,
    name: "course requests and job activity",
    up(sql) {
      sql.exec("alter table jobs add column course_target text");
      sql.exec("alter table jobs add column course_owner text");
      sql.exec("create index jobs_recent on jobs(finished_at desc) where finished_at is not null");
      sql.exec(`create index job_helpers_active on job_subtasks(job_id)
        where id glob '*t[0-9]*' and json_extract(data,'$.status') in ('queued','running')`);
    },
  },
  {
    version: 17,
    name: "course job file selections",
    up(sql) {
      sql.exec("create table course_job_files (job_id text primary key, files text not null, selected integer not null)");
    },
  },
  {
    version: 18,
    name: "opt-in course access for bridge tokens",
    up(sql) {
      sql.exec("alter table device_tokens add column course_access text not null default 'off'");
    },
  },
];

export const SCHEMA_VERSION = Math.max(...MIGRATIONS.map(m => m.version));

/** Brings the room's schema up to the newest migration; each step and its record commit together. */
export function ensureRoomSchema(
  sql: Sql, transaction: <T>(fn: () => T) => T,
  migrations: readonly Migration[] = MIGRATIONS, now = Date.now(),
): { from: number; to: number; applied: number } {
  const latest = Math.max(0, ...migrations.map(m => m.version));
  let from = 0;
  try {
    from = sql.exec<{ v: number | null }>("select max(version) as v from schema_migrations").toArray()[0]?.v ?? 0;
  } catch {
    sql.exec("create table if not exists schema_migrations (version integer primary key, name text not null, applied_at integer not null)");
  }
  if (from >= latest) return { from, to: from, applied: 0 };
  let applied = 0;
  for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
    if (m.version <= from) continue;
    transaction(() => {
      m.up(sql);
      sql.exec("insert into schema_migrations (version, name, applied_at) values (?, ?, ?)", m.version, m.name, now);
    });
    applied++;
  }
  return { from, to: latest, applied };
}

/** How often a room prunes what finished jobs and old chat turns leave behind. */
export const HOUSEKEEPING_INTERVAL_MS = 6 * 60 * 60_000;
const HOUSEKEEPING_KEY = "housekeeping_at";

/** When housekeeping last ran in this room (0: never). */
export function lastHousekeeping(sql: Sql): number {
  return sql.exec<{ value: number }>("select value from meta where key = ?", HOUSEKEEPING_KEY).toArray()[0]?.value ?? 0;
}

/**
 * Each area's retention work (imports abandoned mid-upload for a day, inputs and sub-agent cards of
 * finished jobs, replay bytes of older chat turns), then the time it ran. Outside room startup:
 * RoomCore runs it after a request, at most every HOUSEKEEPING_INTERVAL_MS.
 */
export function runHousekeeping(room: RoomContext) {
  room.transaction(() => {
    for (const area of AREAS) area.housekeeping?.(room);
    room.sql.exec("insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", HOUSEKEEPING_KEY, room.now());
  });
  try { room.sql.exec("pragma optimize"); } catch {}
}
