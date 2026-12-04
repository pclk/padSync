# 05 · Worker schema and routing tests

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

The Cloudflare Durable Object (`SyncRoom` in [worker/src/index.ts](../../worker/src/index.ts)) and its test harness ([tests/helpers/room.ts](../../tests/helpers/room.ts)) currently have three structural gaps that block safe schema evolution and hide production regressions:
1. **PS-073 (Medium · Risk)**: `SyncRoom.constructor` blindly runs `CREATE TABLE IF NOT EXISTS` statements from `SyncStore` and `AREAS` on every cold start, with no ordered migration runner and no tests against populated prior-version databases. Any future `ALTER TABLE` / column evolution (needed in Steps 07, 23, and 24!) could pass fresh-room tests while failing on live rooms.
2. **PS-078 (Medium · Confirmed)**: `tests/helpers/room.ts` re-implements `/sync` and `/snapshot` dispatch in `roomFetch` instead of running `SyncRoom`'s production dispatch, completely skipping `SyncRoom.afterSync` (which triggers `sweepPdfs` on notebook deletion), `SyncRoom.webSocketMessage` (relay/broadcast/sync reply ordering), and the Worker's top-level `fetch` routing.
3. **PS-092 (Medium · Confirmed)**: `jobs.schema` and `chat.schema` embed 5 history-wide cleanup DML queries (`DELETE`/`UPDATE`) that execute synchronously inside `SyncRoom.constructor` on **every single Durable Object wake/reactivation**, adding unbounded DB work before the first interactive request even when nothing needs removal.

Landing Step 05 **before** Steps 07, 08, 23, and 24 gives every upcoming Worker protocol/schema change (room generations, job claim leases, monotonic chat revisions, partial indexes) a real migration runner, bounded cold-start latency, and production-faithful integration tests.

**Cross-cutting invariants:**
- Migrations must be idempotent, ordered, transactional, and tested against populated prior-version fixtures.
- Reactivating an already-migrated Durable Object must execute O(1) startup SQL (schema version check only) and **zero** history-wide cleanup DML statements before serving the first request.

## Key Files & References

- [worker/src/index.ts](../../worker/src/index.ts) — Worker default `fetch` handler (lines 40–82), `SyncRoom.constructor` (lines 88–104), `SyncRoom.fetch` (lines 113–152), `webSocketMessage` (lines 154–171), `afterSync` (lines 174–178), `relay`/`broadcast` (lines 185–199)
- [worker/src/core.ts](../../worker/src/core.ts) — `SyncStore` schema (`entities`, `events`, `meta`) and `sync`/`snapshot`
- [worker/src/api/areas.ts](../../worker/src/api/areas.ts) — `AREAS` registry
- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — `jobs.schema` (lines 347–371), including 3 embedded cleanup DML statements (lines 365, 368–370)
- [worker/src/api/chat.ts](../../worker/src/api/chat.ts) — `chat.schema` (lines 241–256), including 2 embedded cleanup DML statements (lines 249–255)
- [worker/src/api/files.ts](../../worker/src/api/files.ts) — `sweepPdfs` and `notebook_pdfs` schema
- [worker/src/api/account.ts](../../worker/src/api/account.ts) — `account.schema` (`user_prefs`, `sync_config`, `sync_settings`)
- [tests/helpers/room.ts](../../tests/helpers/room.ts) — `testRoom()` helper duplicating `/sync` & `/snapshot` (lines 57–73)
- [tests/helpers/r2.ts](../../tests/helpers/r2.ts) — in-memory fake R2 bucket for PDF tests
- [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts) — existing `SyncStore` and auth tests
- [tests/worker-api-files.test.ts](../../tests/worker-api-files.test.ts) — existing PDF API & sweep tests
- [tests/worker-api-jobs.test.ts](../../tests/worker-api-jobs.test.ts) — existing jobs API tests
- [tests/worker-api-chat.test.ts](../../tests/worker-api-chat.test.ts) — existing chat API tests

---

## PS-073 · Fresh-room tests miss failures when evolving tables that already exist

**Medium · Risk · Worker schema upgrades** — Primary: [worker/src/index.ts](../../worker/src/index.ts) (near line 102)

### Problem & Root Cause
In [worker/src/index.ts](../../worker/src/index.ts) lines 92 and 102:
```ts
this.store = new SyncStore(sql, transaction);
...
for (const area of AREAS) for (const statement of area.schema ?? []) sql.exec(statement);
```
And in [tests/helpers/room.ts](../../tests/helpers/room.ts) lines 51 and 58:
```ts
for (const area of AREAS) for (const s of area.schema ?? []) sql.exec(s);
...
const store = new SyncStore(sql, room.transaction);
```
Every table is created via `CREATE TABLE IF NOT EXISTS ...`. There is no migration version table (or `PRAGMA user_version` / ordered upgrade list), and every test in `tests/` starts from a blank `:memory:` SQLite database. If a future change adds a column (e.g. a `lease` column on `jobs` in Step 23, or a `rev` column on `jobs` in Step 24) or alters an index, `CREATE TABLE IF NOT EXISTS` does nothing on existing Durable Objects — fresh-room tests pass while live rooms fail at runtime.

### Affected Callers & Edge Cases
- **Existing production rooms have no `schema_migrations` table yet**: The very first migration step (v1 / baseline) must be safe to run on **both** a brand-new empty DB and an existing live DB that already has all current tables (`entities`, `events`, `meta`, `user_prefs`, `sync_config`, `sync_settings`, `device_tokens`, `notebook_pdfs`, `notebook_pdf_parts`, `jobs`, `job_inputs`, `chat_input_parts`, `job_subtasks`, `chat_threads`, `lectern_hosts`, `account_usage`).
- **SQLite `ALTER TABLE` idempotency**: Future upgrade steps (v2+) can inspect `pragma_table_info('...')` if needed or rely on the recorded migration version inside `transaction(() => { ... })` so a partial failure rolls back cleanly and never leaves a half-applied migration.
- **Fast path on warm/already-migrated rooms**: Checking `schema_migrations` (or `meta` key `schema_version`) once in the constructor means an already-current room skips running all DDL statements on subsequent Durable Object wakes (synergizing with PS-092!).
- **Single source of truth**: Both `SyncRoom` (`worker/src/index.ts`) and `testRoom()` (`tests/helpers/room.ts`) must call the exact same `ensureRoomSchema(sql, transaction)` function!

### Implementation Plan
1. Create a dedicated schema/migration module (e.g. `worker/src/schema.ts`) exporting:
   - `SCHEMA_VERSION` and ordered `MIGRATIONS: ReadonlyArray<{ version: number; name: string; up: (sql: Sql) => void }>`.
   - `ensureRoomSchema(sql: Sql, transaction: <T>(fn: () => T) => T): { from: number; to: number; applied: number }`:
     - Creates `schema_migrations (version integer primary key, name text not null, applied_at integer not null)` if not exists (or reads current max version).
     - If `current >= latest`, returns immediately with `applied: 0` (O(1) startup!).
     - Otherwise, for each migration with `m.version > current`, runs `m.up(sql)` and records `(m.version, m.name, now)` inside `transaction(...)`.
   - Migration `v1` ("baseline"): executes the pure DDL statements from `SyncStore` and `AREAS` (`CREATE TABLE IF NOT EXISTS ...` and `CREATE INDEX IF NOT EXISTS ...`, with cleanup DML removed per PS-092).
2. Call `ensureRoomSchema(sql, transaction)` in `SyncRoom.constructor` (and in `testRoom()`).
3. Support running a custom migration list in unit tests (or an explicit `v2` test migration) so tests can verify real column additions and data preservation on a populated `v1` database.

### Verification & Regression Tests
- Add `tests/worker-schema.test.ts`:
  - Build a populated pre-migration / `v1` SQLite fixture containing rows in `entities`, `events`, `user_prefs`, `sync_settings`, `device_tokens`, `notebook_pdfs`, `chat_threads`, `jobs`, `job_inputs`, `job_subtasks`.
  - Run `ensureRoomSchema` (and test an upgrade step that adds a new column + index on an existing table with data) -> verify all existing rows survive intact, new column/index exists, and API ops (`account.prefs`, `jobs.list`, `chat.list`, `SyncStore.sync`) succeed.
  - Re-run `ensureRoomSchema` on the upgraded DB -> assert `applied === 0` and statement count is bounded to the version check.

---

## PS-078 · The test room duplicates production dispatch and skips its post-sync cleanup

**Medium · Confirmed · Worker integration tests** — Primary: [tests/helpers/room.ts](../../tests/helpers/room.ts) (near line 57)

### Problem & Root Cause
In [tests/helpers/room.ts](../../tests/helpers/room.ts) lines 57–73:
```ts
const store = new SyncStore(sql, room.transaction);
const roomFetch = async (req: Request) => {
  const path = new URL(req.url).pathname;
  if (path === "/snapshot") { ... }
  if (path !== "/sync") return Response.json({ error: "not found" }, { status: 404 });
  ...
  const { result, broadcast } = store.sync(parsed.data);
  if (broadcast) room.sendDevices({ t: "rows", ...broadcast });
  return Response.json(result);
};
```
`testRoom()` hand-rolls a copy of `SyncRoom.fetch` that:
1. **Skips `SyncRoom.afterSync(parsed.data)`** ([worker/src/index.ts](../../worker/src/index.ts) lines 174–178), which calls `sweepPdfs(bucket, ...)` via `this.ctx.waitUntil(...)` whenever a push contains a notebook tombstone (`kind === "notebook" && deleted === 1`). A regression in `afterSync` or PDF sweep wiring passes `npm test` completely unnoticed!
2. **Skips `SyncRoom.webSocketMessage`** (lines 154–171), including sync reply ordering (`ws.send` before `broadcast`), `broadcast(broadcast, ws)` excluding the pushing socket, `relay(message, ws)` for `ink`/`view`/`dialogue`/`cards`, `MAX_INK_FRAME` enforcement, and `BRIDGE` socket rejection.
3. **Skips the Worker's top-level `default.fetch` handler** (lines 40–82), including `/health`, `/import` & `/prompt` 307 redirects, `allowedOrigin`, WebSocket `/ws` and `/bridge` ticket auth, and `/admin/*` endpoints.

### Affected Callers & Edge Cases
- **Cloudflare runtime import (`cloudflare:workers`)**: `worker/src/index.ts` line 1 imports `{ DurableObject } from "cloudflare:workers"`, which is not available natively in Node/Vitest unless aliased or unless the pure room logic is extracted into a runtime-agnostic class (e.g. `SyncRoomCore` / `RoomLogic` in `worker/src/room.ts` with zero `cloudflare:workers` imports) that `SyncRoom extends DurableObject` delegates to directly!
  - Separating `RoomCore` (handling `fetch`, `webSocketMessage`, `afterSync`, `op`, `relay`, `broadcast`, schema init, and housekeeping) and `handleWorkerFetch(req, env, exec)` (or letting `worker/src/index.ts` be a thin wrapper around them) lets Vitest run **100% of the production code paths** directly on `node:sqlite` + `tests/helpers/r2.ts` without mocking `cloudflare:workers` or duplicating a single line of dispatch logic!
- **`waitUntil` / `pending` promises**: When `afterSync` schedules `sweepPdfs`, it must call the injected `waitUntil(promise)` so `testRoom().pending` captures it and tests can `await Promise.all(room.pending)` to assert the R2 object and `notebook_pdfs` row are deleted.
- **Backward compatibility**: All existing `tests/worker-api-*.test.ts` files call `testRoom()` and expect `room.fetch(...)`, `room.op(...)`, `room.sent`, `room.pending`, `room.setNow(...)` to keep working without changes.

### Implementation Plan
1. Extract the production room dispatch logic from [worker/src/index.ts](../../worker/src/index.ts) into a runtime-agnostic module (e.g. `worker/src/room.ts`) exporting:
   - `RoomCore` (taking `{ sql, transaction, env, waitUntil, getSockets, now }`) implementing `op`, `fetch` (`/sync`, `/snapshot`, `/admin/import`, `/admin/verify`, `/admin/op`), `webSocketMessage` (including `ink`/`view`/`dialogue`/`cards` relay, `MAX_INK_FRAME`, `BRIDGE` guard, sync reply + `broadcast(b, ws)` + `afterSync`), and `afterSync` (calling `sweepPdfs` via `waitUntil`).
   - `handleWorkerRequest(req, env, exec)` (the exact top-level Worker `fetch` logic from `worker/src/index.ts` lines 41–81).
2. Make `SyncRoom` and `export default` in [worker/src/index.ts](../../worker/src/index.ts) thin wrappers around `RoomCore` and `handleWorkerRequest`.
3. Update [tests/helpers/room.ts](../../tests/helpers/room.ts) to instantiate `RoomCore` (replacing the duplicated `roomFetch` lines 57–72) and expose helpers to:
   - Dispatch through `handleWorkerRequest` (testing full Worker routing, auth, redirects, `/health`, `/admin/*`), and
   - Simulate connected device/bridge WebSockets routed through `RoomCore.webSocketMessage`.
4. Add comprehensive regression tests (in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts) or a new `tests/worker-room-routing.test.ts`):
   - Upload/finalize a PDF for notebook `nb1` (using `tests/helpers/r2.ts` as `env.FILES`), then sync a notebook tombstone (`kind: "notebook", id: "nb1", deleted: 1`) through `POST /api/sync` (and also via `webSocketMessage` `{ t: "sync", ... }`), await `room.pending`, and assert the PDF object was deleted from R2 and its `notebook_pdfs` row was removed.
   - Verify `webSocketMessage` sends the sync reply before broadcasting `{ t: "rows", ... }` to other sockets only, relays `ink`/`view`/`dialogue`/`cards` frames <= `MAX_INK_FRAME` to peers only, drops oversized frames, and ignores messages from `BRIDGE` sockets.
   - Verify `handleWorkerRequest` routes `/health`, `/import` -> 307 `/`, rejects disallowed origins with 403, and enforces `/ws` / `/bridge` ticket auth.

### Verification & Regression Tests
- `npx vitest run tests/sync-worker.test.ts tests/worker-api-files.test.ts` (and new `tests/worker-room-routing.test.ts`)
- `npm run typecheck` (confirms both `tsconfig.json`, `worker/tsconfig.json`, and `tests/tsconfig.worker.json` pass!)

---

## PS-092 · Room initialization reruns history-wide cleanup queries

**Medium · Confirmed · Worker startup performance** — Primary: [worker/src/index.ts](../../worker/src/index.ts) (near line 102)

### Problem & Root Cause
Currently, `SyncRoom.constructor` ([worker/src/index.ts](../../worker/src/index.ts) line 102) executes every statement in `area.schema` on **every Durable Object wake/reactivation**. Two areas embed history-wide cleanup DML statements directly inside their `schema` arrays:
1. [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) lines 365–370:
   - `delete from job_subtasks where job_id not in (select id from jobs)`
   - `update jobs set status = 'cancelled', ... where status = 'uploading' and updated_at < (unixepoch('now') - 86400) * 1000`
   - `delete from job_inputs where job_id not in (select id from jobs where status in ('uploading', 'queued', 'running'))`
2. [worker/src/api/chat.ts](../../worker/src/api/chat.ts) lines 249–255:
   - `update jobs set chat_files = null where thread_id is not null and chat_files is not null and status not in ('uploading', 'queued', 'running') and (not exists (select 1 from chat_threads t where t.id = jobs.thread_id and deleted_at is null) or turn < (select max(turn) from jobs j where j.thread_id = jobs.thread_id))`
   - `delete from chat_input_parts where not exists (select 1 from jobs j join chat_threads t on t.id = j.thread_id where j.id = chat_input_parts.job_id and t.deleted_at is null and j.turn = (select max(turn) from jobs where thread_id = j.thread_id))`

In a room with 1,000+ historical jobs, every wake from Durable Object hibernation runs full index/table scans across `jobs`, `job_inputs`, `job_subtasks`, and `chat_input_parts` synchronously inside the constructor before handling the first sync or chat request — even when zero rows are eligible for cleanup.

### Affected Callers & Edge Cases
- **What still needs periodic cleanup**:
  - Abandoned `uploading` jobs older than 24 hours (`updated_at < now - 86_400_000`) have no user-initiated transition when a tab closes mid-upload; they genuinely need periodic housekeeping (e.g. a Durable Object `alarm()` or a throttled background sweep running at most once every N hours, e.g. 6–24 hours, gated by a `meta` timestamp `last_housekeeping_at` and executed via `ctx.waitUntil` / `alarm()` — NOT synchronously in the constructor!).
  - Orphaned `job_inputs`, `job_subtasks`, `chat_files`, and `chat_input_parts` should be pruned on their state transitions (job finish/cancel, thread delete, new turn creation — note PS-071 in Step 23 also refines overlapping-turn `chat_files` pruning) with periodic housekeeping as a safety net.
- **Avoid `unixepoch('now')` in cleanup SQL**: Passing `room.now()` as a bound parameter (`?`) makes expiration deterministic and testable with `room.setNow(...)`!
- **Constructor work must stay O(1)**: On a second reactivation of an already-initialized room, `SyncRoom.constructor` must execute **0 cleanup DML statements** (only the schema version check from PS-073).

### Implementation Plan
1. Remove the 5 cleanup DML statements from `jobs.schema` ([worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) lines 365–370) and `chat.schema` ([worker/src/api/chat.ts](../../worker/src/api/chat.ts) lines 249–255), leaving `schema` strictly for DDL.
2. Add a `housekeeping(room: RoomContext)` function (either per-area `area.housekeeping?(room)` or a central `runHousekeeping(room)` helper) that runs the 5 bounded retention statements using `room.now() - 86_400_000` (parameterized) and records `last_housekeeping_at` in `meta`.
3. Schedule housekeeping out of the synchronous constructor path:
   - Either schedule a Durable Object `alarm()` (e.g. every 6 hours when `ctx.storage.getAlarm()` is unset, handled in `async alarm()`) and/or expose `maybeScheduleHousekeeping` (via `waitUntil` only when `now - last_housekeeping_at >= HOUSEKEEPING_INTERVAL_MS`, never on back-to-back reactivations).
   - Ensure `SyncRoom.constructor` itself runs **zero** cleanup DML.
4. Keep `runHousekeeping(room)` directly callable (or triggered via `alarm()` / elapsed interval) so tests can verify expired data is still removed.

### Verification & Regression Tests
- Add a test in `tests/worker-schema.test.ts` (or `tests/worker-room-routing.test.ts`):
  - Seed a populated room with 500–1,000 historical jobs/subtasks/inputs.
  - Instrument `sql.exec` to count statements executed when instantiating a new `RoomCore` against the existing SQLite database (simulating Durable Object reactivation) **twice**.
  - Assert that on both reactivations, **0** cleanup DML (`DELETE`/`UPDATE`) statements execute and startup SQL is bounded to the schema version check.
  - Advance `room.setNow(...)` past 24 hours (with an abandoned `uploading` job, an orphaned `job_inputs` row, and superseded `chat_files`/`chat_input_parts`), trigger `runHousekeeping` / `alarm()`, and verify all expired/orphaned rows are cleaned up while active/latest-turn data is preserved.

---

## Step-Wide Verification Gate

Before marking Step 05 complete, run:
1. `npm run typecheck` (must pass across root, `bridge`, `worker`, and `tests/tsconfig.worker.json`)
2. `npm test` (all Worker API, sync, schema upgrade, routing/PDF-sweep, and housekeeping tests must pass)
3. `npm run build` and `npm --prefix worker exec -- vite build` (confirm the Worker bundle builds cleanly with the refactored `RoomCore` / `schema.ts`)

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `npm run typecheck` ✓; `npm test` ✓ (134 files, 1247 tests); `cd worker && npx vite build` ✓ (the gate's `npm --prefix worker exec -- vite build` runs Vite from the repo root, where it finds no `index.html`, and fails before and after this change — run it inside `worker/`, as `serve.mjs` does); `npx eslint worker/src tests/helpers/room.ts tests/worker-schema.test.ts tests/worker-room-routing.test.ts` ✓. Live: `npm run serve:devices` against the existing local `worker/.cloudflare` room (created before versions) upgraded it in place; `node scripts/two-device/check.mjs` (7 ✓) and `subagents.mjs` (11 ✓) passed through the refactored Durable Object.

- [x] PS-073 — Fixed. New `worker/src/schema.ts`: ordered `MIGRATIONS` (v1 "baseline" = `SYNC_SCHEMA` + every area's DDL, idempotent so it also runs on pre-version rooms), `schema_migrations` table, and `ensureRoomSchema(sql, transaction, migrations?, now?)` that returns after one `select max(version)` when current, and otherwise applies each step and its record in one transaction. `SyncStore` no longer runs DDL; `Area.schema` is documented as the v1 baseline, with table changes going in as migrations. Both `SyncRoom` and `testRoom()` reach it through `RoomCore`. Test `tests/worker-schema.test.ts`: a populated legacy room (entities, events, prefs, sync settings, tokens, PDFs, threads, jobs, inputs, subtasks) upgrades with every row intact and its ops working; a v2 step adds a column + index to `jobs` holding data, a re-run reads only the version, and a step that throws half way leaves neither its change nor its record ✓.
- [x] PS-078 — Fixed. New `worker/src/room.ts`: `RoomCore` (schema, `op`, `/sync` `/snapshot` `/admin/*`, `webSocketMessage` with relay limits and the bridge guard, `afterSync` PDF sweep via `waitUntil`, housekeeping) and `handleWorkerRequest` (the Worker's fetch). `worker/src/index.ts` is now a thin Durable Object / handler around them (only the WebSocket upgrade, hibernation tags and close stay runtime-specific). `tests/helpers/room.ts` runs the same `RoomCore` and adds `worker()`, `connect()`, `message()`, `core`, `db`; existing tests are unchanged. Test `tests/worker-room-routing.test.ts`: a notebook tombstone pushed over `POST /api/sync` and over the socket each sweep that notebook's PDF (R2 object and row) and keep another's; the pusher gets its reply before others get `rows`; ink/view/dialogue/cards relay to peers only, oversized frames drop, bridge sockets can't sync or relay, bad frames get errors; `/health`, `/import` `/prompt` 307s, origin 403, and `/ws` `/bridge` ticket kinds ✓.
- [x] PS-092 — Fixed. The five cleanup statements moved out of `jobs.schema` / `chat.schema` into `Area.housekeeping` (with `room.now()` bound in place of `unixepoch('now')`), run by `runHousekeeping(room)`, which records `housekeeping_at` in `meta`. `RoomCore` runs it after a request through `waitUntil` when `HOUSEKEEPING_INTERVAL_MS` (6 h) has passed since the last run, never in the constructor. Tests: an 800-job room wakes twice on exactly one statement (`select max(version) …`) with no DML; with the clock moved, housekeeping cancels a two-day-old upload (not a fresh one), drops finished jobs' inputs and orphaned sub-agent cards, keeps only the latest turn's replay bytes, records its time, and doesn't repeat until the interval passes, even across a new room object ✓.

[Previous step](04-native-storage-and-editor-save-failures.md) · [Next step](06-native-and-web-sync-test-coverage.md)
