# 07 · Sync clocks and room recovery

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens the core sync protocol's ordering, convergence, and recovery primitives across the Durable Object (`SyncStore` / `SyncRoom`), the web client (`src/lib/hlc.ts`, `src/lib/sync.ts`, `src/lib/sync-socket.ts`), and the native iOS client (`ios/PadSync/Store/HLC.swift`, `ios/PadSync/Store/AppDatabase.swift`, `ios/PadSync/Sync/SyncEngine.swift`, `ios/PadSync/Sync/SyncSocket.swift`):

- **Builds on**: [05 · Worker schema and routing tests](05-worker-schema-and-routing-tests.md) (ordered schema upgrades and real `SyncRoom` integration tests) and [06 · Native and web sync test coverage](06-native-and-web-sync-test-coverage.md) (end-to-end native + web sync harness against the local Worker).
- **Enables**: [08 · Sync payloads and pagination](08-sync-payloads-and-pagination.md) (bounded streaming/pagination and conflict-winner paging depend on valid clocks and room generation tracking) and [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (session teardown, background drain, and off-main-actor decoding).
- **Cross-cutting invariants**:
  - **Wire-format & clock parity**: Web (`src/lib/hlc.ts`), iOS (`ios/PadSync/Store/HLC.swift`), and Worker (`worker/src/core.ts`) all compare `hlc` strings bytewise/lexicographically as `<13-digit wall ms>-<4-digit counter>-<device>`. Any change to HLC validation, equal-clock tie-breaking, or room-generation fields in `/api/sync`, `/api/sync/snapshot`, and WebSocket `sync` / `rows` frames must remain backward-compatible with older clients and consistent across all three runtimes.
  - **Existing test fixture gotcha**: Several unit tests (e.g., [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts), [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts), [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts)) currently pass short synthetic HLC strings like `"001"` or `"h0001"`. When tightening Worker HLC validation for `PS-011`, update test helpers to emit valid `<13-digit>-<4-digit>-<device>` stamps while adding explicit tests for malformed inputs.
  - **Two-device verification**: Per [AGENTS.md](../../AGENTS.md) and [scripts/two-device/README.md](../../scripts/two-device/README.md), convergence and recovery changes must be verified with two signed-in clients against a local Worker (`npm run check:devices`) in addition to deterministic unit/integration fixtures.

Use deterministic competing writers and a room restored behind both clients. Include old cursors and locally dirty rows in the recovery fixture.

## Key Files & References

- **Worker**: [worker/src/core.ts](../../worker/src/core.ts) (`SyncStore`, `entity`, `syncBody`, `importBody`, `SyncResult`, `Broadcast`), [worker/src/index.ts](../../worker/src/index.ts) (`SyncRoom.fetch`, `SyncRoom.webSocketMessage`, `SyncRoom.broadcast`), [worker/src/api/account.ts](../../worker/src/api/account.ts) (`/api/sync`, `/api/sync/snapshot`)
- **Web client**: [src/lib/hlc.ts](../../src/lib/hlc.ts) (`hlcNow`, `hlcObserve`, `hlcWall`), [src/lib/db.ts](../../src/lib/db.ts) (`deviceId`, `db.meta`), [src/lib/store.ts](../../src/lib/store.ts) (`putEntities`), [src/lib/sync.ts](../../src/lib/sync.ts) (`syncOnce`, `putNewer`, `snapshotOnce`, `applyRows`, `resetCursor`), [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts) (`SyncReply`, `RowsMessage`, `startSyncSocket`), [src/lib/sync-policy.ts](../../src/lib/sync-policy.ts) (`SNAPSHOT_GAP`)
- **iOS client**: [ios/PadSync/Store/HLC.swift](../../ios/PadSync/Store/HLC.swift) (`HLC.now`, `HLC.observe`, `HLC.decode`, `HLC.isNewer`), [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (`applySync`, `putNewer`, `applyRows`, `applySnapshot`, `startSnapshot`), [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) (`syncOnce`, `snapshotOnce`, `applyRows`), [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) (`RoomRows`, `SyncSocket.received`)
- **Existing tests & docs**: [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts), [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts), [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts), [tests/sync-socket-frames.test.ts](../../tests/sync-socket-frames.test.ts), [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift), [ios/PadSyncTests/SyncSocketTests.swift](../../ios/PadSyncTests/SyncSocketTests.swift), [docs/developer/03-sync.md](../../docs/developer/03-sync.md), [scripts/two-device/README.md](../../scripts/two-device/README.md)

---

## PS-011 · Malformed clock values can strand an entity on an older version

**Medium · Risk · Worker conflict handling** — Primary: [worker/src/core.ts](../../worker/src/core.ts) (near line 29)

### Problem & Root Cause

- In [worker/src/core.ts](../../worker/src/core.ts) (line 29), the Zod `entity` schema validates `hlc` only as `z.string().min(1).max(100)`. Both `syncBody` (`POST /api/sync`, WS `sync`) and `importBody` (`POST /admin/import`) reuse this schema.
- `SyncStore.sync` (line 173) and `SyncStore.importRows` (line 256) resolve conflicts by raw JavaScript string comparison (`stored >= c.hlc`, `stored < r.hlc`).
- Meanwhile, `hlcObserve` in [src/lib/hlc.ts](../../src/lib/hlc.ts) (line 26) and `HLC.decode` in [ios/PadSync/Store/HLC.swift](../../ios/PadSync/Store/HLC.swift) (line 47) strictly require `/^\d{13}-\d{4}-.+$/` and silently ignore malformed stamps.
- Consequently, if any malformed clock that sorts lexicographically above ASCII digits (e.g., `"z-bad"`, `"99999999999999-0000-x"`, or a non-padded stamp) is ever written or imported into `entities`, neither client can advance its HLC past it, and every future valid edit from web or iOS loses to `stored >= c.hlc` — permanently stranding the entity on the old version.

### Affected Callers & Edge Cases

- **Write paths**: `SyncStore.sync` (HTTP `/sync` and WS `webSocketMessage`), `SyncStore.importRows` (`/admin/import`), plus local writes/applies in `putNewer` ([src/lib/sync.ts](../../src/lib/sync.ts) line 421) and `AppDatabase.putNewer` ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) line 173).
- **Pre-existing stored malformed rows**: A room or client SQLite/IndexedDB store may already contain a malformed `hlc` from an older import or bug. Rejecting new malformed clocks on ingress is not sufficient by itself; a valid incoming clock must be able to supersede a stored malformed clock rather than losing to raw string order.
- **Valid stamp bounds**: Standard stamps have 13 ASCII digits for wall ms (up to year 2286), a `-`, 4 ASCII digits for counter (`0000`–`9999`), a `-`, and a non-empty printable ASCII writer/device identifier (bounded so total length ≤ 100, matching `max(100)`).
- **Backward compatibility in tests**: Existing tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts), [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts), and [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) use dummy clocks (`"001"`, `"h0001"`). Those test fixtures must be updated to valid HLC strings.

### Implementation Plan

1. **Define and export a shared canonical HLC validator** (e.g., `HLC_RE = /^\d{13}-\d{4}-[A-Za-z0-9._:-]{1,80}$/` or matching `isValidHlc(s: string)` helper) in [worker/src/core.ts](../../worker/src/core.ts) and [src/lib/hlc.ts](../../src/lib/hlc.ts) (and mirror in [ios/PadSync/Store/HLC.swift](../../ios/PadSync/Store/HLC.swift) `HLC.decode`).
2. **Enforce strict HLC format on ingress**: Update `entity.hlc` in [worker/src/core.ts](../../worker/src/core.ts) to validate with `.regex(HLC_RE)` (within `.max(100)`), so both `parseSync` and `parseImport` reject malformed clocks with HTTP 400 / WS `status: 400`.
3. **Reconcile stored malformed clocks during conflict resolution**: Add a comparator helper (e.g., `compareHlc(a: string, b: string)` / `hlcSupersedes(incoming: string, stored: string)`) used in `SyncStore.sync`, `SyncStore.importRows`, web `putNewer` / `applyRows`, and iOS `HLC.isNewer`:
   - If `incoming` is valid and `stored` is malformed, `incoming` ALWAYS wins (superseding the malformed historic clock).
   - If both are valid, compare lexicographically as before.
   - If `incoming` is malformed and `stored` is valid, `stored` wins (and on the Worker, ingress validation already rejects malformed incoming clocks).
4. **Guard `AppDatabase.init` startup clock seeding**: In [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (line 22), `SELECT max(hlc) FROM entity` could return a malformed high-sorting string and cause `hlc.observe(newest)` to skip seeding the real max valid HLC. Filter or scan for the maximum valid HLC when initializing `AppDatabase.hlc`.
5. **Avoid**: Do not silently rewrite `hlc` on the server to a different stamp without telling the pusher, because clients acknowledge `dirty = 0` by matching `current.hlc === sent.hlc`.

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts):
  - `parseSync` and `parseImport` reject malformed clocks (`"z-bad"`, `"123-0-dev"`, `""`, `"1700000000000-0000-"`, 101-char strings) with validation errors.
  - Seed an entity directly in SQLite with a malformed historic clock that sorts above digits (e.g., `"zzzz-corrupt"`), then push a valid edit (`"1700000000000-0000-mac"`). Assert the valid edit wins, updates SQLite, increments `seq`, and broadcasts.
- Add tests in [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) and [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) verifying that a local store seeded with a malformed historic `hlc` accepts a subsequent valid remote edit and does not fail to seed the clock on startup.
- Run: `npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts tests/sync-socket-engine.test.ts`

---

## PS-042 · Same-millisecond edits from separate tabs can receive identical clocks

**Medium · Confirmed · Sync convergence** — Primary: [src/lib/hlc.ts](../../src/lib/hlc.ts) (near line 6)

### Problem & Root Cause

- In [src/lib/db.ts](../../src/lib/db.ts) (lines 48–63), `deviceId()` reads/writes a single shared browser identifier in `localStorage.getItem("padsync.device")`. Two tabs in the same browser profile therefore share the exact same `deviceId()`.
- In [src/lib/hlc.ts](../../src/lib/hlc.ts) (lines 6–22), `lastWall` and `counter` are module-level in-memory variables per JS realm (per tab). When two tabs edit the same entity in the same millisecond (e.g., same `Date.now()`), both tabs call `hlcNow(device)` and produce the exact same stamp `<wall>-0000-<device>` for **different payloads**.
- In [worker/src/core.ts](../../worker/src/core.ts) (lines 172–178), `SyncStore.sync` checks:
  ```ts
  if (stored !== undefined && stored >= c.hlc) {
    if (stored > c.hlc) lostIds.push(c.id);
    continue;
  }
  ```
  When `stored === c.hlc`, the Worker assumes it is an idempotent retry of the same write: it keeps the first tab's payload, does **not** add `c.id` to `lostIds`, and returns empty success. The second tab's `syncOnce` ([src/lib/sync.ts](../../src/lib/sync.ts) line 386) sees `current[i]?.hlc === sent.hlc` and marks its divergent local copy `dirty: 0`. The two tabs and the server now permanently disagree while both report `"synced"`.

### Affected Callers & Edge Cases

- **Web `deviceId()` callers**: `hlcDevice(e.hlc) === ownDevice` is used in [src/lib/sync.ts](../../src/lib/sync.ts) (`recordEditLags` line 161, `syncOnce` line 404, `emitRemoteActivity` line 571) and [src/lib/activity.ts](../../src/lib/activity.ts) to distinguish local vs remote device edits, and `deviceId()` is used in `presence` entities and `events`. Changing `deviceId()` itself could break presence or own-device detection across tabs unless handled carefully.
- **Duplicate IDs within a single push**: In [worker/src/core.ts](../../worker/src/core.ts) lines 159–163, `latest` deduplicates by `c.hlc > prev.hlc`.
- **Equal-clock conflict on the client**: If a server sends back a conflict winner with the **same** `hlc` as a local copy (because of an equal-clock payload conflict), `putNewer` in [src/lib/sync.ts](../../src/lib/sync.ts) (line 427: `remote.hlc > local.hlc`) and `AppDatabase.putNewer` ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) line 178) would ignore the winner unless equal-clock authoritative reconciliation is handled!
- **True idempotent retries**: Retrying the exact same push (same `hlc`, same `deleted`, same canonicalized `data`, `kind`, `notebookId`, `parentId`) must still be a no-op (`broadcast: null`, no seq bump, not echoed back).

### Implementation Plan

1. **Allocate unique per-tab / per-instance writer stamps** in [src/lib/hlc.ts](../../src/lib/hlc.ts) / [src/lib/store.ts](../../src/lib/store.ts):
   - Give each tab/JS realm a short unique ephemeral suffix (e.g., 4–6 base36/alphanumeric chars generated once per realm load, or stored in `sessionStorage` if desired, e.g., `${deviceId()}.${tabId}` or `${deviceId()}:${tabId}`), and keep the device prefix parseable so `hlcDevice()` in [src/lib/activity.ts](../../src/lib/activity.ts) and own-device checks in [src/lib/sync.ts](../../src/lib/sync.ts) still recognize the browser's `deviceId()` (or strip the `.tab` suffix when extracting device identity).
   - Ensure the combined writer string fits comfortably within the HLC regex and 100-char limit (e.g., 8-char device + `.` + 4-char tab = 13 chars).
2. **Reconcile equal-clock payload conflicts at the Worker** in [worker/src/core.ts](../../worker/src/core.ts):
   - When `stored === c.hlc`, fetch the stored row (kind, notebook_id, parent_id, data, deleted) and compare it against the incoming row (using the cleaned JSON `JSON.stringify(cleanText(c.data))` and `c.deleted`, `c.kind`, `c.notebookId`, `c.parentId`).
   - If identical: treat as an idempotent retry (existing behavior — `continue` with no broadcast and no `lostIds`).
   - If **different**: this is a true equal-clock conflict. Deterministically pick a winner (e.g., keep stored, or compare canonical payload bytes deterministically) and if the incoming payload lost, push `c.id` into `lostIds` so the server returns the winning row to the caller.
   - To ensure the losing client actually overwrites its local equal-HLC copy (rather than skipping it in `remote.hlc > local.hlc`), either:
     - Re-stamp/bump the winner or explicitly accept server-returned conflict rows in `syncOnce` when `remote.hlc === local.hlc` and the row was in the `dirty` batch just pushed (preferring deterministic server authority on equal HLC for rows returned in a `sync` response). Note: verify this works cleanly on both web (`syncOnce` in [src/lib/sync.ts](../../src/lib/sync.ts)) and iOS (`applySync` in [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift)).
3. **Avoid**: Do not use `localStorage` locking for HLC counters across tabs (racy and slow); a unique per-tab writer suffix prevents same-ms collisions by construction, while Worker equal-clock reconciliation defends against any residual collision (e.g., cloned storage or buggy client).

### Verification & Regression Tests

- Add a unit test (e.g., in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts)):
  - Push two different payloads for entity `"a"` with the exact same valid HLC. Assert the second push returns the winning stored row in `result.changes` (not an empty array), whereas a true retry with the same payload still returns `changes: []` and `broadcast: null`.
- Add a multi-tab / dual-instance test (e.g., using `vi.resetModules()` with `vi.useFakeTimers()` fixed to one millisecond and shared `localStorage` `deviceId`):
  - Two simulated tabs write different values to the same entity in the same millisecond. Assert their generated HLCs are distinct, both sync through `SyncStore`, and both tabs converge to the exact same value and HLC with `dirty === 0`.
- Verify `hlcDevice()` and `emitRemoteActivity()` in [tests/remote-ink-erased.test.ts](../../tests/remote-ink-erased.test.ts) still classify own-device vs remote-device stamps accurately.
- Run: `npx vitest run tests/sync-worker.test.ts tests/remote-ink-erased.test.ts`

---

## PS-040 · A room rollback leaves clients acknowledging a cursor beyond the restored head

**High · Confirmed · Sync recovery** — Primary: [worker/src/core.ts](../../worker/src/core.ts) (near line 193)

### Problem & Root Cause

- In [worker/src/core.ts](../../worker/src/core.ts) (lines 193–213), `SyncStore.sync` queries `WHERE seq > ?` using the client's `since` cursor. If the Durable Object room was rolled back, recreated, or restored from an earlier backup so that `this.head()` is now `3` while a client is at `since = 100`:
  - `SELECT ... WHERE seq > 100` returns 0 rows.
  - Line 213 returns `{ changes: [], cursor: 100, more: false, head: 3 }` — echoing the stale `since` back as `cursor`!
- On the web client ([src/lib/sync.ts](../../src/lib/sync.ts) line 392) and iOS client ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) line 167):
  - `cursor = Math.max(storedCursor, reply.cursor)` keeps `100`.
  - `applyRows` ([src/lib/sync.ts](../../src/lib/sync.ts) line 523; [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) line 270) checks `if (msg.to <= cursor) return;` and silently discards every broadcast with `to <= 100`.
- Both clients report `status = "synced"` while silently missing all edits written after the restore until the room's `seq` eventually passes 100 (and even then, edits 4–100 are permanently missed).

### Affected Callers & Edge Cases

- **Pending local dirty rows**: When a room generation change or rollback is detected, clients MUST preserve all local `dirty = 1` rows (and unsynced events) so they are re-pushed to the restored room rather than wiped or overwritten unless the restored room has a newer HLC.
- **Clean local rows that no longer exist in the restored room**: If a client had clean (`dirty = 0`) rows from seq 50–100 that were lost in the rollback, simply resetting `cursor` to `0` and pulling a non-fresh snapshot (`fresh: false`) will pull everything in the restored room (catching all new edits from seq 1..head), and any local dirty rows will push up cleanly. Also consider whether clean rows written by *this* device after the restore point should be re-pushed or reconciled — at minimum, resetting cursor to `0` with `fresh: false` (or starting a snapshot from `after: 0, fresh: false`) guarantees the client receives every row in the restored room and every subsequent broadcast.
- **Room recreated with higher seq than before, or restored to a different branch with `head >= since`**: Comparing only `since > head` catches rollbacks where `head < since`, but fails if a room is restored and receives enough writes to surpass `since` before the client reconnects. Persisting a unique **`roomGeneration` (or `epoch` / `roomId`)** string in the Worker's `meta` table (created once when the room is initialized, or rotated on import/restore) catches BOTH `since > head` and different-generation rooms.
- **WebSocket `rows` broadcasts**: Include `generation` (optional string for backward compatibility) in `SyncResult`, `SnapshotResult`, and `Broadcast` (`{ t: "rows", generation, from, to, changes }`). If a client receives a `rows` frame whose `generation` differs from its stored `roomGeneration`, treat it as a gap/reset trigger and run a sync reconciliation immediately rather than silently discarding it as stale (`msg.to <= cursor`).
- **Snapshot in progress**: If a generation change happens mid-snapshot (`meta.snapshot` is set), clear `meta.snapshot`, reset `cursor` to `0`, and start a fresh reconciliation against the new generation (`fresh: false` if the client already has local rows).

### Implementation Plan

1. **Persist room generation in Worker `meta`** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Store a `generation` string in SQLite `meta` (note: `meta.value` is currently declared `integer not null` in `SCHEMA` line 111; SQLite uses dynamic typing so text works in existing tables, OR add a `room_meta(key text primary key, value text not null)` / migrate cleanly per Step 05's ordered migration pattern — verify `node:sqlite` and Durable Object SQLite behavior).
   - Generate a random UUID / nanoid on first room initialization if absent; rotate it on destructive restore/reset (and expose a helper or op for tests/admin restores).
   - Return `generation: string` on `SyncResult`, `Broadcast`, and `snapshot()` JSON output.
2. **Detect rollback/generation mismatch on the Worker** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Accept optional `generation?: string` on `syncBody` and `snapshotQuery`.
   - In `SyncStore.sync`: if `since > this.head()` OR (`body.generation` is provided and `body.generation !== currentGeneration`):
     - Still process any incoming `changes` and `events` from the client (so pending local edits are never lost!).
     - Set a flag on `SyncResult` (e.g., `reset: true`, `cursor: 0`, `more: true` if `head > 0`, or pull starting from `0` while returning `cursor` of that page, `generation: currentGeneration`, `head: this.head()`). Returning `reset: true` with `generation` and `head` lets clients cleanly reset their local cursor (instead of `Math.max(oldCursor, newCursor)`) and either pull from 0 or enter snapshot catch-up (`after: 0, fresh: false`).
3. **Update Web client** ([src/lib/sync.ts](../../src/lib/sync.ts), [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts)):
   - Persist `roomGeneration` in `db.meta`. Send it in `syncOnce` request body and `snapshotOnce` query.
   - In `syncOnce`: if `reply.reset` is true, OR `(storedGen && reply.generation && storedGen !== reply.generation)`, OR `since > (reply.head ?? Infinity)`:
     - Do **not** `Math.max` with the old cursor; replace `cursor` with `reply.reset ? 0 : reply.cursor` (or start a non-fresh snapshot `{ after: 0, fresh: false }`), store the new `roomGeneration`, clear any stale `meta.snapshot`, and return `true` so `runSync` immediately drains the restored room.
     - Keep dirty-ack logic intact for rows that were actually sent and accepted in this round.
   - In `applyRows`: if `msg.generation` is present and differs from stored `roomGeneration`, do not return silently on `msg.to <= cursor`; trigger `requestSync(0, "room generation changed")`.
4. **Update iOS client** ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift), [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift), [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift)):
   - Mirror the exact same `roomGeneration` persistence in `meta`, send `generation` in `syncOnce` / `snapshotOnce`, handle `reset` / generation mismatch in `AppDatabase.applySync` and `AppDatabase.applyRows` (returning a `.reset` / `.gap` case that triggers immediate sync), and preserve all `dirty = 1` rows.

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts):
  - Client at `since: 100` syncs against a restored store at `head: 3`. Assert `result.reset === true`, `result.generation` matches the restored room, incoming dirty changes are still persisted, and subsequent sync from `0` delivers restored rows + new edits.
  - Client with old `generation: "gen-old"` at `since: 2` syncs against a new room at `head: 5, generation: "gen-new"`. Assert mismatch is detected even though `since <= head`.
- Add tests in [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) and [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts):
  - Simulate a room restored behind two clients with old cursors (`cursor = 100`) and locally dirty rows on one client. Verify both clients reconcile automatically, keep the dirty row, receive subsequent changes (both via `syncOnce` and `applyRows` broadcasts), and converge.
- Add matching Swift tests in [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) and [ios/PadSyncTests/SyncSocketTests.swift](../../ios/PadSyncTests/SyncSocketTests.swift).
- Run: `npx vitest run tests/sync-worker.test.ts tests/sync-socket-engine.test.ts tests/sync-snapshot.test.ts`

---

## PS-045 · WebSocket replies discard the head required to trigger snapshot catch-up

**Medium · Confirmed · Sync performance** — Primary: [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts) (near line 163)

### Problem & Root Cause

- The Worker's `SyncStore.sync` ([worker/src/core.ts](../../worker/src/core.ts) line 213) returns `{ changes, cursor, more, head }`, and `SyncRoom.webSocketMessage` ([worker/src/index.ts](../../worker/src/index.ts) line 168) sends `{ t: "sync", id: msg.id, ...result, now: Date.now() }` — which **includes `head`**.
- However, in [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts):
  - Line 15 defines `export interface SyncReply { changes: Wire[]; cursor: number; more: boolean }` — omitting `head?: number` (and any new `generation?: string` / `reset?: boolean` fields from `PS-040`).
  - Line 163 resolves the promise with:
    ```ts
    p.resolve({ changes: msg.changes ?? [], cursor: msg.cursor ?? 0, more: !!msg.more });
    ```
    explicitly dropping `msg.head`!
- In [src/lib/sync.ts](../../src/lib/sync.ts) line 395:
  ```ts
  farBehind = (reply.head ?? 0) - cursor > SNAPSHOT_GAP && !(await db.meta.get("snapshot"));
  ```
  Because `reply.head` is `undefined` on every WebSocket sync reply, `(reply.head ?? 0) - cursor` is `<= 0`, so `farBehind` is **always `false`** over WebSocket. A returning browser 20,000+ rows behind therefore downloads thousands of 3 MB pull pages instead of triggering `GET /api/sync/snapshot`. (Note: iOS [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) line 172 passes the raw `Data` straight through to `SyncEngine`, so iOS already preserves `head`, but should still be verified for any new `PS-040` fields.)

### Affected Callers & Edge Cases

- `SyncReply` is imported/mocked in [src/lib/sync.ts](../../src/lib/sync.ts) and [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) / [tests/sync-socket-frames.test.ts](../../tests/sync-socket-frames.test.ts).
- **Backward compatibility**: Older Worker builds might omit `head`; validate `typeof msg.head === "number" && Number.isFinite(msg.head)` before setting `head: msg.head` (leave `undefined` otherwise).
- **Coordination with `PS-040`**: Preserve `generation` and `reset` in `SyncReply` and `generation` in `RowsMessage` in the exact same decode path so WebSocket and HTTP sync replies have identical shapes.

### Implementation Plan

1. Update `SyncReply` in [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts) (line 15) to include `head?: number` (plus `generation?: string; reset?: boolean` from `PS-040`), and `RowsMessage` (line 14) to include `generation?: string`.
2. Update `socket.onmessage` in [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts) (line 163) to forward `head` (when `typeof msg.head === "number" && Number.isFinite(msg.head)`), `generation` (when `typeof msg.generation === "string"`), and `reset` (when `typeof msg.reset === "boolean"`).
3. Verify [src/lib/sync.ts](../../src/lib/sync.ts) line 395 triggers `meta.snapshot = { after: cursor, fresh: false }` on the very first WebSocket reply when `reply.head - cursor > SNAPSHOT_GAP` (`20_000`), and that `runSync` immediately transitions to `snapshotOnce()` on the next loop iteration.

### Verification & Regression Tests

- Add a test in [tests/sync-socket-frames.test.ts](../../tests/sync-socket-frames.test.ts) asserting that a WebSocket `sync` frame with `{ t: "sync", id, changes: [], cursor: 2, more: true, head: 25002 }` resolves with `head: 25002`.
- Add a test in [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) (using real `startSyncSocket` decoding or verifying end-to-end with `SNAPSHOT_GAP`): connect a browser at `cursor = 2` receiving a WebSocket reply with `head = 25002`, and assert that `syncOnce()` returns `true` and writes `meta.snapshot = { after: 2, fresh: false }`, causing the next step to call `/api/sync/snapshot`.
- Run: `npx vitest run tests/sync-socket-frames.test.ts tests/sync-socket-engine.test.ts tests/sync-snapshot.test.ts`

---

## Step-Wide Verification Gate

Run all of the following before marking this step done:

```bash
npm run typecheck
npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts tests/sync-socket-engine.test.ts tests/sync-socket-frames.test.ts tests/remote-ink-erased.test.ts
npm test
```

If iOS files (`HLC.swift`, `AppDatabase.swift`, `SyncEngine.swift`, `SyncSocket.swift`) were modified, also run the native test suite in `ios/`:

```bash
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
```

And run the two-device verification against a local Worker (`npm run serve:devices` in one terminal, then):

```bash
npm run check:devices
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts tests/sync-socket-engine.test.ts tests/sync-socket-frames.test.ts tests/remote-ink-erased.test.ts tests/sync-recovery.test.ts` ✓ (47); `npm test` ✓ (135 files, 1260 tests); iOS `xcodebuild … test` ✓ (149 tests, new `ios/PadSyncTests/SyncRecoveryTests.swift` ×7). Two-device run after `npm run build` against the existing local room (which took the v2 migration): `check` 7 ✓, `subagents` 11 ✓, `cards` 3 ✓, `cards-phone` 5 ✓, `native-web` 5 ✓; `ink.mjs` still fails its 3 eraser checks (PS-002, Step 11) and `live.mjs` its start-following check at 3034 ms (both identical before this step). Fixture stamps in `tests/sync-worker.test.ts`, `tests/sync-snapshot.test.ts` and `tests/worker-api-account.test.ts` became real clocks (`stamp()`), and exact-result assertions now include `generation`.

- [x] PS-011 — Fixed. `HLC_RE` (`^\d{13}-\d{4}-[A-Za-z0-9._:-]{1,80}$`), `isValidHlc` and `hlcSupersedes` in `worker/src/core.ts` and `src/lib/hlc.ts`, `HLC.isValid` / `HLC.supersedes` in `ios/PadSync/Store/HLC.swift`. The Worker's entity schema refuses malformed stamps on `/sync`, the socket and `/admin/import` (400); `SyncStore.sync` and `importRows`, web `putNewer`/`applyRows`, and iOS `putNewer`/`applyRows` let a valid stamp replace a stored malformed one. `AppDatabase.init` seeds its clock from the newest *valid* stamp. Tests: every malformed form refused by `parseSync` and `parseImport`; a stored `zzzz-corrupt` row replaced by a valid push (new seq, broadcast) and by a valid import; the web client and the iOS store accept a valid remote edit over a malformed local one; a reopened iOS store seeds past the newest valid stamp ✓.
- [x] PS-042 — Fixed. Web writes are stamped by `writerId()` = `<deviceId>.<tab>` (`src/lib/db.ts`, used by `putEntities`), so two tabs in one millisecond get different stamps; `hlcDevice` drops the `.tab`, and the two own-device checks in `src/lib/sync.ts` use it. The Worker compares content on an equal stamp: the same content is a retry (nothing back, no seq), different content loses to the stored row, which is sent back. Web `putNewer` and iOS `putNewer` take such a returned row when it carries the very stamp this round sent. Tests: two module realms with the clock frozen stamp differently and both read back as `deviceId()`; an equal-stamp clash returns the stored row while a retry returns nothing; the web client and the iOS store adopt the room's copy and end clean; `tests/remote-ink-erased.test.ts` still passes ✓.
- [x] PS-040 — Fixed. Schema v2 (`worker/src/schema.ts`) adds `room_meta` with a random `generation`; `SyncStore.generation()` / `rotateGeneration()`. `syncBody` takes an optional `generation`; a cursor past the head or from another generation makes `sync` pull from 0 with `reset: true` after storing the pusher's own rows. `SyncResult`, `Broadcast` and the snapshot reply carry `generation`. Web (`src/lib/sync.ts`) and iOS (`AppDatabase.applySync`, `SyncEngine.syncOnce`) send their stored generation, and on `reset` or a different generation replace the cursor instead of `max`-ing it, drop a stale snapshot, store the generation and keep draining; socket rows from another generation are a gap (sync instead); a snapshot reply from another generation restarts the snapshot from 0, keeping deleted ink. Dirty rows are untouched throughout. Tests: cursor 100 against head 3 (own edit stored, rows a–c pulled, ordinary pulls after); `gen-old` at `since 2` against a 5-row room; rotation; the web client pulls a restored room from the start, keeps its edit and continues with socket rows; rows from another generation are refused; iOS: reset cursor, generation-only reset, same-generation `max`, gap on another generation, snapshot restart ✓.
- [x] PS-045 — Fixed. `SyncReply` in `src/lib/sync-socket.ts` has `head`, `generation`, `reset` (and `RowsMessage` has `generation`); the socket decoder forwards them when well-typed. The iOS socket passes the raw reply through already, and now reads `generation` on `rows` frames. Tests: a socket frame with `head: 25002, generation, reset` resolves with all three; a socket reply with `head: 25002` at cursor 2 makes `syncOnce()` return true and store `snapshot = {after: 2, fresh: false}` ✓.

[Previous step](06-native-and-web-sync-test-coverage.md) · [Next step](08-sync-payloads-and-pagination.md)
