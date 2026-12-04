import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { AREAS } from "../worker/src/api/areas";
import type { Env } from "../worker/src/api/types";
import { SYNC_SCHEMA, type Sql, type SqlValue } from "../worker/src/core";
import { RoomCore } from "../worker/src/room";
import { ensureRoomSchema, HOUSEKEEPING_INTERVAL_MS, lastHousekeeping, MIGRATIONS, runHousekeeping, SCHEMA_VERSION, type Migration } from "../worker/src/schema";

// The room's schema over time (PS-073) and its startup cost (PS-092): rooms that already hold data
// upgrade in place, an up-to-date room wakes on one read, and retention work runs outside startup.

const DAY = 86_400_000;

/** A room's SQLite on node:sqlite, with every statement it runs recorded. */
function database() {
  const db = new DatabaseSync(":memory:");
  const log: string[] = [];
  const sql: Sql = {
    exec<T>(query: string, ...binds: SqlValue[]) {
      log.push(query.trim().replace(/\s+/g, " "));
      const stmt = db.prepare(query);
      const rows = stmt.columns().length ? (stmt.all(...binds) as T[]) : (stmt.run(...binds), [] as T[]);
      return { toArray: () => rows.map(r => ({ ...r })) as T[] };
    },
  };
  const transaction = <T>(fn: () => T): T => {
    db.exec("savepoint t");
    try { const out = fn(); db.exec("release t"); return out; } catch (e) { db.exec("rollback to t"); db.exec("release t"); throw e; }
  };
  return { db, sql, transaction, log };
}

/** A room as it was before versions were recorded: the tables, holding data. */
function legacyRoom() {
  const d = database();
  for (const s of SYNC_SCHEMA) d.sql.exec(s);
  for (const area of AREAS) for (const s of area.schema ?? []) d.sql.exec(s);
  const now = Date.now();
  d.sql.exec("insert into entities (id, kind, notebook_id, parent_id, data, hlc, deleted, seq) values ('nb', 'notebook', 'nb', '', '{\"title\":\"Kept\"}', '1', 0, 1)");
  d.sql.exec("insert into meta (key, value) values ('head', 1)");
  d.sql.exec("insert into events (id, notebook_id, section_id, type, t, device, data) values ('e1', 'nb', null, 'open', 1, 'd', '{}')");
  d.sql.exec("insert into user_prefs (login, key, value, updated_at) values ('pclk', 'chat.disabledModels', '{\"claude\":[\"old\"]}', 1)");
  d.sql.exec("insert into sync_settings (id, value) values (1, '{\"debounceMs\":400}')");
  d.sql.exec("insert into device_tokens (id, name, token_hash, hint, created_by, created_at) values ('d1', 'Mac', 'h', 'psd_…', 'pclk', 1)");
  d.sql.exec("insert into notebook_pdfs (id, notebook_id, object_key, name, size, page_count, sha256, upload_id, ready, created_at) values ('p1', 'nb', 'pdfs/x', 'A.pdf', 10, 1, 's', 'u', 1, 1)");
  d.sql.exec("insert into chat_threads (id, notebook_id, title, agent, created_at, updated_at) values ('th1', 'nb', 'Old chat', 'claude', ?, ?)", now, now);
  d.sql.exec("insert into jobs (id, kind, notebook_id, agent, question, status, created_at, updated_at, thread_id, turn) values ('j1', 'chat', 'nb', 'claude', 'Why?', 'done', ?, ?, 'th1', 0)", now, now);
  d.sql.exec("insert into job_inputs (job_id, path, part, data) values ('j1', 'a.txt', 0, 'x')");
  d.sql.exec("insert into job_subtasks (job_id, id, data, updated_at) values ('j1', 't1', '{}', 1)");
  return d;
}

const env = { SYNC_SECRET: "s", SESSION_SECRET: "s", ALLOWED_GITHUB_LOGIN: "pclk" } as Env;
const core = (d: ReturnType<typeof database>, now = () => Date.now(), pending: Promise<unknown>[] = []) =>
  new RoomCore({ sql: d.sql, transaction: d.transaction, env, now, waitUntil: p => void pending.push(p), send: () => 0, tags: () => [] });

it("upgrades a room created before versions, keeping every row", async () => {
  const d = legacyRoom();
  expect(ensureRoomSchema(d.sql, d.transaction)).toEqual({ from: 0, to: SCHEMA_VERSION, applied: MIGRATIONS.length });
  const count = (t: string) => d.sql.exec<{ n: number }>(`select count(*) as n from ${t}`).toArray()[0].n;
  for (const t of ["entities", "events", "user_prefs", "sync_settings", "device_tokens", "notebook_pdfs", "chat_threads", "jobs", "job_inputs", "job_subtasks"]) expect(count(t), t).toBe(1);

  // The room's ops still read them.
  const room = core(d);
  expect(await room.op("account", "prefs", { login: "pclk" })).toMatchObject({ prefs: { "chat.disabledModels": { claude: ["old"] } } });
  expect((await room.op("chat", "list", {}) as { threads: { id: string }[] }).threads.map(t => t.id)).toEqual(["th1"]);
  expect(await room.op("jobs", "get", { id: "j1" })).toMatchObject({ id: "j1", question: "Why?" });
  const pulled = room.store.sync({ since: 0, changes: [], events: [] }).result;
  expect(pulled.changes.map(c => c.id)).toEqual(["nb"]);
});

it("adds a column and an index to a table holding data, once, and rolls back a failed step", () => {
  const d = legacyRoom();
  ensureRoomSchema(d.sql, d.transaction);
  const v2: Migration = {
    version: SCHEMA_VERSION + 1, name: "jobs lease",
    up(sql) {
      sql.exec("alter table jobs add column lease text not null default ''");
      sql.exec("create index if not exists jobs_lease_idx on jobs(lease)");
    },
  };
  const steps = [...MIGRATIONS, v2];
  expect(ensureRoomSchema(d.sql, d.transaction, steps)).toEqual({ from: SCHEMA_VERSION, to: v2.version, applied: 1 });
  expect(d.sql.exec<{ id: string; lease: string; question: string }>("select id, lease, question from jobs").toArray()).toEqual([{ id: "j1", lease: "", question: "Why?" }]);
  expect(d.sql.exec<{ name: string }>("select name from pragma_index_list('jobs') where name = 'jobs_lease_idx'").toArray()).toHaveLength(1);

  // Again: nothing to do, and only the version is read.
  d.log.length = 0;
  expect(ensureRoomSchema(d.sql, d.transaction, steps).applied).toBe(0);
  expect(d.log).toEqual(["select max(version) as v from schema_migrations"]);

  // A step that fails half way leaves neither its change nor its record.
  const broken: Migration = { version: v2.version + 1, name: "broken", up(sql) { sql.exec("alter table jobs add column half text"); throw new Error("boom"); } };
  expect(() => ensureRoomSchema(d.sql, d.transaction, [...steps, broken])).toThrow("boom");
  expect(d.sql.exec("select name from pragma_table_info('jobs') where name = 'half'").toArray()).toHaveLength(0);
  expect(d.sql.exec<{ v: number }>("select max(version) as v from schema_migrations").toArray()[0].v).toBe(v2.version);
});

it("wakes an up-to-date room on one read and no cleanup, however much history it holds", () => {
  const d = legacyRoom();
  const now = Date.now();
  for (let i = 0; i < 800; i++) {
    d.sql.exec("insert into jobs (id, kind, notebook_id, agent, question, status, created_at, updated_at) values (?, 'ask', 'nb', 'claude', 'q', 'done', ?, ?)", `h${i}`, now, now);
    d.sql.exec("insert into job_subtasks (job_id, id, data, updated_at) values (?, 't', '{}', 1)", `h${i}`);
  }
  core(d); // the first start after the deploy records the baseline
  for (let wake = 0; wake < 2; wake++) {
    d.log.length = 0;
    core(d);
    expect(d.log).toEqual(["select max(version) as v from schema_migrations"]);
  }
});

it("prunes expired and orphaned rows in housekeeping, after a request once it's due", async () => {
  const d = database();
  let now = Date.UTC(2026, 11, 1);
  const pending: Promise<unknown>[] = [];
  const room = core(d, () => now, pending);
  const job = (id: string, status: string, extra: { thread?: string; turn?: number; files?: string; at?: number } = {}) =>
    d.sql.exec("insert into jobs (id, kind, notebook_id, agent, question, status, created_at, updated_at, thread_id, turn, chat_files) values (?, ?, 'nb', 'claude', 'q', ?, ?, ?, ?, ?, ?)",
      id, extra.thread ? "chat" : "ask", status, extra.at ?? now, extra.at ?? now, extra.thread ?? null, extra.turn ?? null, extra.files ?? null);
  d.sql.exec("insert into chat_threads (id, notebook_id, title, agent, created_at, updated_at) values ('th', 'nb', 't', 'claude', ?, ?)", now, now);
  job("abandoned", "uploading", { at: now - 2 * DAY });
  job("fresh-upload", "uploading");
  job("finished", "done");
  job("queued", "queued");
  job("turn0", "done", { thread: "th", turn: 0, files: "[1]" });
  job("turn1", "done", { thread: "th", turn: 1, files: "[2]" });
  d.sql.exec("insert into job_inputs (job_id, path, part, data) values ('finished', 'a', 0, 'x'), ('queued', 'a', 0, 'x')");
  d.sql.exec("insert into job_subtasks (job_id, id, data, updated_at) values ('gone', 't', '{}', 1), ('queued', 't', '{}', 1)");
  d.sql.exec("insert into chat_input_parts (job_id, path, part, data) values ('turn0', 'a', 0, 'x'), ('turn1', 'a', 0, 'x')");

  // Startup ran no cleanup: everything is still there.
  expect(d.sql.exec<{ status: string }>("select status from jobs where id = 'abandoned'").toArray()[0].status).toBe("uploading");

  // The first request finds it due (never run) and queues it behind the reply.
  await room.op("account", "prefs", { login: "pclk" });
  expect(pending).toHaveLength(1);
  await Promise.all(pending);
  const status = (id: string) => d.sql.exec<{ status: string }>("select status from jobs where id = ?", id).toArray()[0].status;
  expect([status("abandoned"), status("fresh-upload")]).toEqual(["cancelled", "uploading"]);
  expect(d.sql.exec<{ job_id: string }>("select job_id from job_inputs").toArray().map(r => r.job_id)).toEqual(["queued"]);
  expect(d.sql.exec<{ job_id: string }>("select job_id from job_subtasks").toArray().map(r => r.job_id)).toEqual(["queued"]);
  expect(d.sql.exec<{ id: string; chat_files: string | null }>("select id, chat_files from jobs where thread_id = 'th' order by turn").toArray())
    .toEqual([{ id: "turn0", chat_files: null }, { id: "turn1", chat_files: "[2]" }]);
  expect(d.sql.exec<{ job_id: string }>("select job_id from chat_input_parts").toArray().map(r => r.job_id)).toEqual(["turn1"]);
  expect(lastHousekeeping(d.sql)).toBe(now);

  // Not again until the interval has passed, even across a new room object.
  pending.length = 0;
  await room.op("account", "prefs", { login: "pclk" });
  await core(d, () => now, pending).op("account", "prefs", { login: "pclk" });
  expect(pending).toHaveLength(0);
  now += HOUSEKEEPING_INTERVAL_MS;
  await room.op("account", "prefs", { login: "pclk" });
  expect(pending).toHaveLength(1);
  await Promise.all(pending);

  // And it can be run directly.
  now += 1;
  runHousekeeping(room.api);
  expect(lastHousekeeping(d.sql)).toBe(now);
});
