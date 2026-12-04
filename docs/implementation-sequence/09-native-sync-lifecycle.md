# 09 · Native sync lifecycle

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step fixes three native iOS sync lifecycle and performance issues in `PadSyncApp.swift`, `SyncSocket.swift`, and `SyncEngine.swift`: session teardown on sign-out (`PS-041`), full multi-batch background drain before iOS suspends (`PS-062`), and moving heavy JSON decoding/encoding off `@MainActor` (`PS-089`):

- **Builds on**: [06 · Native and web sync test coverage](06-native-and-web-sync-test-coverage.md) (native simulator + web sync test coverage), [07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md), and [08 · Sync payloads and pagination](08-sync-payloads-and-pagination.md).
- **Enables**: [10 · Settings backup and shared defaults](10-settings-backup-and-shared-defaults.md) (reliable sign-in/sign-out/reconnection lifecycle on iPad) and [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) (smooth Pencil input without main-actor sync stalls).
- **Cross-cutting invariants**:
  - **Swift 6 concurrency & `@MainActor` isolation**: `SyncEngine` (`@MainActor @Observable`), `SyncSocket` (`@MainActor`), and `AppModel` (`@MainActor @Observable`) run on the main actor. Heavy work (`JSONSerialization`, `Entity.init(wire:)`, `Entity.wire`, `JSONValue.serialized()`, SQLite writes) must run off `@MainActor` while state transitions (`status`, `lastSyncedAt`, `config`, `running`, `again`) remain race-free on `@MainActor`.
  - **Two-device verification**: Verify sign-out, backgrounding with >100 dirty rows, and large catch-up against a local Worker with a second signed-in client.

Exercise sign-out, suspension, multi-batch flush and large catch-up. Confirm session ownership, pending writes and main-thread responsiveness.

## Key Files & References

- **Native app & lifecycle**: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (`AppModel`, `AppModel.scenePhaseChanged`, `AppModel.updateSocket`, `CookieWatcher`)
- **Native sync**: [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) (`SyncEngine.run`, `SyncEngine.syncOnce`, `SyncEngine.snapshotOnce`, `SyncEngine.applyRows`), [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) (`SyncSocket`, `RoomConnection`, `SyncSocket.received`, `SyncSocket.teardown`, `SyncSocket.wake`)
- **Native store**: [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (`pendingBatch`, `applySync`, `applySnapshot`, `applyRows`), [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift) (`Entity.wire`, `Entity.init(wire:)`, `PadEvent.wire`), [ios/PadSync/Store/JSONValue.swift](../../ios/PadSync/Store/JSONValue.swift)
- **Existing tests & docs**: [ios/PadSyncTests/SyncSocketTests.swift](../../ios/PadSyncTests/SyncSocketTests.swift), [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift), [ios/README.md](../../ios/README.md), [docs/ios-native-2026-11-21.md](../../docs/ios-native-2026-11-21.md)

---

## PS-041 · Sign-out can leave the authenticated native sync socket active

**High · Confirmed · Native session lifecycle** — Primary: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (near line 235)

### Problem & Root Cause

- In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (lines 221–238), `CookieWatcher` observes `WKHTTPCookieStore`:
  ```swift
  let session = await Server.sessionCookie()?.value
  guard session != lastSession else { return }
  lastSession = session
  if session != nil { onSessionChange() }
  ```
- When the user signs out in the web view (`POST /api/auth/logout` clears `padsync_session`), `session` becomes `nil`. `CookieWatcher` records `lastSession = nil` and **does not invoke `onSessionChange()`**.
- Because the native `SyncSocket` (`URLSessionWebSocketTask`) was already authenticated during its initial HTTP upgrade with a ticket, the open WebSocket remains connected and continues exchanging account rows (`onRows`, `request`) even after the user has signed out!
- Additionally, when the user signs in with a *new* or replacement session cookie while a previous socket is still open, `AppModel.init` (lines 70–73) calls `socket.wake()`, which does `if connection == nil { connect() }` ([ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) line 108) — a no-op if a previous connection was still open!

### Affected Callers & Edge Cases

- **`AppModel.init` & `updateSocket()`** ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) lines 70–73, 181–183): `socket.active` is currently gated only on `foreground && XCTestConfigurationFilePath == nil`. It does not track whether a valid session exists.
- **Initial launch before first `cookiesDidChange`**: `CookieWatcher.lastSession` starts as `nil`. Ensure the first check does not spuriously tear down a valid launch connection if the user is already signed in, while still detecting `non-nil → nil` (sign-out) and `tokenA → tokenB` (session replacement / account switch).
- **In-flight `SyncEngine` requests on sign-out**: When the session is removed, close the socket immediately (`teardown`), fail/cancel any pending socket requests, and update `sync` status (e.g., `.needsLogin`) so local edits made while signed out stay queued locally (`dirty = 1`) and do not attempt to sync over an old authenticated socket.
- **Sign-in after sign-out**: When `session` transitions from `nil → non-nil` (or `oldToken → newToken`), tear down any stale connection, reconnect with a fresh ticket from `Server.syncSocketRequest()`, and call `sync.wake(reason: "signed in")`.

### Implementation Plan

1. **Report all session transitions from `CookieWatcher`** ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift)):
   - Change `CookieWatcher.onSessionChange` to `(String?) -> Void` (or pass an enum `SessionChange { case signedIn, signedOut, replaced }`) and invoke it whenever `session != lastSession` — including when `session == nil`!
   - Seed `lastSession` on init (async check of `Server.sessionCookie()?.value`) so the watcher knows the initial signed-in state even if the user signs out before any other cookie change fires.
2. **Add explicit disconnect/reconnect methods on `SyncSocket`** ([ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift)):
   - Add `disconnect()` (or `resetSession()` / `reauthenticate()`) that calls `teardown(.suspended)` (or `.fallback` when reconnecting) and resets `failures = 0`.
   - When `session == nil` (signed out): set a `signedIn = false` / close the socket via `teardown(.suspended)` and cancel any retry timer so it does not keep polling `/api/sync/ticket` while signed out.
   - When `session != nil` (signed in or replaced): tear down any existing connection first (ensuring a replaced session cannot reuse the old authenticated socket), then reconnect via `connect()` if `active` is true, and call `sync.wake(reason: "signed in")`.
3. **Wire `AppModel` cleanly** ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift)):
   - When `CookieWatcher` reports sign-out, close the socket (`socket.disconnect()` / `updateSocket()`), and ensure `SyncEngine` does not keep retrying over a dead/removed session until sign-in.
   - When `CookieWatcher` reports sign-in or replacement, re-enable the socket (`reauthenticate()`), wake `SyncEngine`, and also trigger `DeviceSettingsStore.shared.refresh()` (prepares cleanly for Step 10).

### Verification & Regression Tests

- Add tests in [ios/PadSyncTests/SyncSocketTests.swift](../../ios/PadSyncTests/SyncSocketTests.swift):
  - Open a live `SyncSocket` with `FakeRoom`. Trigger session removal (`disconnect()` / sign-out handler). Assert `room.closed == true`, `socket.isLive == false`, pending `request()` throws `SyncSocket.Dropped`, and no reconnect attempt fires while signed out.
  - Trigger session replacement while live: assert the old `FakeRoom` is closed and a new connection is opened with a fresh request from `makeRequest`.
- Manual / simulator check against local Worker: sign in on iPad simulator, verify WebSocket is live, sign out in web Settings, verify the native socket closes immediately and edits made while signed out remain local (`dirty = 1`), then sign back in and verify edits resume syncing.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## PS-062 · Background flush stops after one batch even when more dirty rows remain

**Medium · Confirmed · Native background sync** — Primary: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (near line 208)

### Problem & Root Cause

- In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (lines 205–212), when `scenePhaseChanged(.background)` fires:
  ```swift
  let app = UIApplication.shared
  let task = app.beginBackgroundTask(expirationHandler: nil)
  Task {
      _ = try? await sync.syncOnce()
      if isPhone { await CardReminders.schedule(database: database) }
      if !foreground { updateSocket() }
      app.endBackgroundTask(task)
  }
  ```
- Three bugs compound here:
  1. `_ = try? await sync.syncOnce()` **discards the `Bool` return value** (`more`), so it runs at most **one** batch of 100 entities (`SyncEngine.entityBatch = 100`) or 2.5 MB (`pushBytes`) and stops even when hundreds of dirty rows remain and plenty of the ~30 s iOS background window is left.
  2. It calls `sync.syncOnce()` directly, **bypassing `SyncEngine.run`'s `running` / `again` coordinator** ([ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) lines 221–233). If a foreground sync is already in flight when the app backgrounds, the background call races it and pushes the exact same dirty rows concurrently!
  3. `beginBackgroundTask(expirationHandler: nil)` provides **no expiration handler**, so if iOS expires the background task mid-drain, the drain loop isn't cancelled and `endBackgroundTask` isn't called promptly (which can cause iOS to terminate the app).

### Affected Callers & Edge Cases

- **Concurrent foreground sync**: If `SyncEngine` is already inside `run(reason:)` when backgrounding occurs, the background drain must join/coordinate with the active run rather than starting a second overlapping `syncOnce()` call.
- **Returning to foreground during background drain**: If the user switches back to the app (`scenePhase == .active`) before the background drain finishes, `foreground` becomes `true`, so `updateSocket()` must NOT close the socket, and `endBackgroundTask` should still be called cleanly once the background task handle is done (exactly once — guard with a flag or helper so `endBackgroundTask` is never called twice or leaked).
- **Snapshot vs push priority when backgrounding**: When backgrounding, flushing local dirty rows is the top priority (if a snapshot is underway, or if `syncOnce` returns `more: true` only because of incoming remote pages vs remaining local dirty rows, draining until `!more` or until the task is cancelled / expiration fires handles both).
- **Offline / error exit**: If a batch fails with `.offline`, `.needsLogin`, `.localOnly`, or `.error`, stop draining immediately instead of spinning in a tight loop until expiration.

### Implementation Plan

1. **Add a coordinated `flushForBackground()` (or `drain()`) method on `SyncEngine`** ([ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift)):
   - Coordinate through `running` / an active `Task<Void, Never>?` handle so at most one sync loop runs at a time (if `run()` is already in flight, set `again = true` and await the active run's completion, or share a single serial `drainLoop()`).
   - Loop while `!Task.isCancelled` and `more == true`, calling `snapshotOnce() ?? syncOnce()` (and stopping immediately if `status` becomes `.offline`, `.needsLogin`, `.localOnly`, or `.error`).
   - Respect `Task.isCancelled` between batches (and cancel cleanly when the background expiration handler fires).
2. **Wire `scenePhaseChanged(.background)` with a proper expiration handler** ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift)):
   - Hold a reference to the background `Task` and a `UIBackgroundTaskIdentifier` wrapped so `endBackgroundTask` is invoked exactly once.
   - In `beginBackgroundTask(withName: "padsync.flush") { ... }` expiration handler: cancel the drain `Task`, close the socket if still `!foreground`, and end the background task.
   - Inside the `Task`: `await sync.flushForBackground()`, run `CardReminders.schedule` on iPhone if not cancelled, call `if !foreground { updateSocket() }`, and finish the background task.

### Verification & Regression Tests

- Add tests in [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) or a new `SyncEngineTests.swift` in `ios/PadSyncTests/`:
  - Seed 250 dirty entities in an in-memory `AppDatabase` with a stub `SyncTransport`.
  - Start an active `SyncEngine` sync and concurrently invoke `flushForBackground()`. Assert:
    - No two `POST /api/sync` requests overlap concurrently.
    - All 3 batches (100 + 100 + 50) are pushed until 0 dirty rows remain.
  - Repeat with cancellation triggered after batch 1 (simulating iOS background expiration): assert batch 1 commits cleanly, batch 2 is not started after cancellation, and the remaining 150 rows stay `dirty = 1` for the next launch.
  - Repeat with an offline transport error: assert `flushForBackground()` exits after 1 attempt instead of looping.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## PS-089 · Native sync decodes large snapshots and pull replies on the main actor

**High · Confirmed · Native sync performance** — Primary: [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) (near line 354)

### Problem & Root Cause

- `SyncEngine` is annotated `@MainActor` ([ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) line 77). Even though SQLite writes are dispatched with `Task.detached` (lines 320, 364, 374), **all heavy serialization and JSON decoding still run synchronously on `@MainActor`**:
  1. `snapshotOnce()` (lines 354–363): `JSONSerialization.jsonObject(with: data)` and `changes.compactMap(Entity.init(wire:))` run on `@MainActor` for snapshot replies up to **16 MB**!
  2. `syncOnce()` (lines 311–317): `JSONSerialization.jsonObject(with: data)` and `changes.compactMap(Entity.init(wire:))` run on `@MainActor` for pull replies up to **3 MB**!
  3. `syncOnce()` (lines 269–281, 297): `db.pendingBatch(...)`, `e.data.serialized().count` sizing loop, `batch.entities.map(\.wire)`, and `JSONSerialization.data(withJSONObject: request)` all run on `@MainActor` for push batches up to **2.5 MB**!
  4. `SyncSocket.received(_:generation:)` ([ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) lines 156–162): `SyncSocket` is also `@MainActor`, so parsing incoming `"rows"` frames and running `changes.compactMap(Entity.init(wire:))` happens on `@MainActor`.
- Decoding a 16 MB snapshot or encoding a 2.5 MB push on the main thread directly competes with 120 Hz ProMotion scrolling and Apple Pencil input, causing visible frame drops and input stalls.

### Affected Callers & Edge Cases

- **`SyncEngine` observable state**: Only lightweight UI-facing properties (`status`, `lastSyncedAt`, `config`) need to be mutated on `@MainActor`. Everything else (reading `pendingBatch` from SQLite, sizing/encoding the JSON body, decoding response JSON, constructing `[Entity]`, applying to SQLite) is `Sendable` and can execute on a dedicated background actor or `Task.detached(priority: .utility)`.
- **Order preservation for socket `rows` frames**: In `PadSyncApp.swift` line 66 (`socket.onRows = { [sync] rows in Task { await sync.applyRows(rows) } }`), spawning unstructured `Task`s for consecutive `rows` frames can reorder them if decoding happens asynchronously off-main-actor! Using a dedicated serial background actor (or `AsyncStream` / serial queue) for sync decoding & application preserves strict arrival order while keeping `@MainActor` completely free.
- **Socket `request` framing**: `SyncSocket.request(_ body:)` currently takes `[String: Any]` (non-`Sendable`) and calls `JSONSerialization.data` on `@MainActor`. Accepting pre-encoded UTF-8 `Data` / `String` (or encoding on the background worker) eliminates main-actor JSON serialization for WebSocket pushes too.

### Implementation Plan

1. **Create a dedicated background `SyncWorker` actor (or nonisolated helper methods)** in [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift):
   - **Push preparation** (off `@MainActor`): read `db.pendingBatch(...)`, apply the UTF-8 byte budget (`pushBytes`, accounting for framing per `PS-007`), build the wire JSON `Data` (and `String` if sending over WebSocket), and return a lightweight `Sendable` struct `{ batch, bodyData, readCount, hasMoreLocal }`.
   - **Pull decoding & apply** (off `@MainActor`): parse response `Data` with `JSONSerialization.jsonObject`, decode `[Entity]` via `Entity.init(wire:)`, extract `cursor`, `more`, `head`, `generation`, `reset`, `deferred`, apply to `db.applySync(...)` and `db.startSnapshot(ifBehind:by:)`, and return only a tiny `Sendable` summary `{ appliedCount, more, startedSnapshot }` to `@MainActor`.
   - **Snapshot decoding & apply** (off `@MainActor`): parse the 16 MB snapshot `Data`, construct `[Entity]`, and call `db.applySnapshot(...)` all in one background task; return only `{ appliedCount, done }` to `@MainActor`.
2. **Offload `SyncSocket` `"rows"` decoding** ([ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift)):
   - For `"rows"` frames, avoid running `changes.compactMap(Entity.init(wire:))` on `@MainActor`; pass raw `Data` (or decode inside the serial background sync actor) before calling `db.applyRows(...)`, preserving strict frame arrival order.
   - Update `SyncSocket.request` to accept pre-serialized JSON `Data` (or a `Sendable` payload) so `SyncEngine` encodes the push body on the background executor.
3. **Publish only minimal state on `@MainActor`**:
   - On `@MainActor`, update `status`, `lastSyncedAt`, `activeAt`, and schedule the next tick.

### Verification & Regression Tests

- Add unit tests in `ios/PadSyncTests/` verifying:
  - A large snapshot (e.g., 2,000+ strokes / multi-MB JSON) and a full dirty push batch (100 strokes) decode, apply, and encode cleanly with identical database state, cursor, and `more` semantics.
  - Consecutive `applyRows` frames execute in strict arrival order without dropping or reordering rows.
  - Assert `Thread.isMainThread == false` inside the decode/encode/apply worker path (e.g., via a test hook or `MainActor.assertIsolated` absence).
- Profile on an iPad (or iOS Simulator Instruments Time Profiler / main-thread hang check) while receiving a large snapshot and pushing a full 100-row dirty batch, recording main-thread frame intervals before and after in Handoff.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## Step-Wide Verification Gate

```bash
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
npm run typecheck
npm test
```

If testing native + web sync against the local Worker (from Step 06):
- Verify sign-out closes the native socket, backgrounding with >100 dirty rows drains all batches, and large catch-up does not stall scrolling/Pencil input.

## Handoff

Verification run (2026-12-04): iOS `xcodebuild … test` ✓ (159 tests in 44 suites; new `ios/PadSyncTests/SyncLifecycleTests.swift`: `SessionSocketTests` ×3, `SyncLifecycleTests` ×4); `npm run typecheck` ✓ and `npm test` ✓ (no web changes in this step); `node scripts/two-device/native-web.mjs` against the local Worker ✓ (5 checks — the native push now goes over the socket as pre-encoded JSON and its reply is read by `peekSync`).

- [ ] PS-041 — Fixed in code. `CookieWatcher` seeds the launch session and reports every change, including sign-out (`(String?) -> Void`). `SyncSocket.signOut()` closes the socket opened for that session, fails pending requests (`Dropped`, rows stay dirty) and blocks reconnecting and ticket requests; `reauthenticate()` closes any socket and opens a new one with a fresh ticket. `AppModel` calls `signOut()` + `SyncEngine.signedOut()` (status `needsLogin`, no timer) on sign-out and `reauthenticate()` + `wake("signed in")` on sign-in or replacement. Paths: `ios/PadSync/PadSyncApp.swift`, `ios/PadSync/Sync/SyncSocket.swift`, `ios/PadSync/Sync/SyncEngine.swift`. Tests: sign-out closes the room, fails the pending request, and nothing reconnects on `wake()`; `reauthenticate()` opens a second connection; a replaced session closes the old socket first ✓. **Pending:** the simulator sign-out / sign-in walkthrough against the local Worker. (`DeviceSettingsStore.refresh()` on sign-in is left to Step 10, which introduces it.)
- [x] PS-062 — Fixed. `SyncEngine.flushForBackground()` waits for a round under way, takes `running`, and drains snapshot-then-sync rounds until nothing is left, the task is cancelled, or the status is offline / needs login / local only / error; a follow-up asked for meanwhile is scheduled after. `AppModel` holds the drain task and a `BackgroundTask` wrapper whose `end()` runs exactly once; the expiration handler cancels the drain, closes the socket if still in the background, and ends the task. Tests: 250 dirty rows drain as 100 + 100 + 50 with at most one request in flight while the engine is started; cancelled after the first batch, 150 stay dirty and no second batch starts; offline exits after one attempt with all 250 still dirty ✓.
- [ ] PS-089 — Fixed in code. Push preparation (`preparePush`: read, set aside, budget, encode), reply decoding and applying (`applyReply`), snapshot decoding and applying (`applySnapshotReply`) and socket `rows` frames (`applyRowsFrame`) are `nonisolated static` and run in `Task.detached(priority: .utility)`; the main actor only updates `status`, `lastSyncedAt`, `heldRows`, `activeAt`. `SyncSocket` hands `rows` frames on as text (`onRowsText` → `SyncEngine.enqueueRows`, an `AsyncStream` consumed in order) and reads sync replies' id/status/time from the frame's ends (`peekSync`) instead of parsing megabytes on the main actor; `request(encoded:)` sends a body encoded off the main actor. Tests: every probe from encode/decode/apply reports off the main thread; three consecutive socket frames each continuing from the last apply in order (cursor +3, no gap); `peekSync` reads id, status and `now` and declines other frames ✓. **Pending:** the Instruments / main-thread frame-interval profile on an iPad while receiving a large snapshot and pushing a full batch.

[Previous step](08-sync-payloads-and-pagination.md) · [Next step](10-settings-backup-and-shared-defaults.md)
