import { AREAS } from "./api/areas";
import type { RoomContext } from "./api/types";
import { ROOM_META_SCHEMA, SYNC_SCHEMA, type Sql } from "./core";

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
}
