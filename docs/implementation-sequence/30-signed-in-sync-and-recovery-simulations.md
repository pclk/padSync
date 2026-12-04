# 30 · Signed-in sync and recovery simulations

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 30 opens the post-issue-fix feature phase by turning the single-scenario native-to-web check from **Step 06** (`PS-014`) into a reusable, fault-injectable **three-store verification harness** (iPad native SQLite, Mac web IndexedDB, and Cloudflare Worker Durable Object SQLite).

These four features are grouped together because they all share one orchestration fabric — a disposable local Worker room, controllable per-client connectivity, a `#if DEBUG` native test control surface, and deterministic three-store state comparators:
- **FT-001** builds the reusable signed-in native iPad simulator + Mac Chromium harness with state readers and mismatch reporting.
- **FT-002** layers two-writer concurrency and offscreen lasso-undo assertions directly on FT-001.
- **FT-003** adds per-client network/socket/lifecycle/room-rollback/sign-out controls on the same harness.
- **FT-004** adds commit-boundary persistence and upload fault injection with retry/idempotency verification.

**Builds directly upon:**
- [01 · Portable local device checks](01-portable-local-device-checks.md) (`PS-017`, `PS-020`, `PS-079`, `PS-080`, `PS-081`) — isolated local Worker proxy and clean per-run rooms.
- [04 · Native storage and editor save failures](04-native-storage-and-editor-save-failures.md) (`PS-039`, `PS-049`, `PS-051`) — durable native save/retry and explicit DB-open failure handling.
- [06 · Native and web sync test coverage](06-native-and-web-sync-test-coverage.md) (`PS-014`) — `#if DEBUG` local Worker targeting in `Server.swift` and the initial native+web runner.
- [07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md) (`PS-040`, `PS-042`) — room generation IDs and HLC reconciliation.
- [08 · Sync payloads and pagination](08-sync-payloads-and-pagination.md) (`PS-038`) — oversized payload splitting/isolation.
- [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (`PS-041`, `PS-062`) — sign-out socket teardown and full background drain.
- [10 · Settings backup and shared defaults](10-settings-backup-and-shared-defaults.md) (`PS-044`) — persistent native settings patches.
- [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) (`PS-024`, `PS-054`) — web stroke write retry and portable-vs-PencilKit reconciliation.
- [12 · Lasso selection and undo](12-lasso-selection-and-undo.md) (`PS-050`) — transactional entity-level lasso undo across mounted and offscreen sections.
- [14 · PDF share inbox delivery](14-pdf-share-inbox-delivery.md) (`PS-001`) and [15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md) (`PS-055`, `PS-066`) — per-file inbox acknowledgment, offline notebook handoff, and mutually exclusive PDF completion/abort.

**Unlocks downstream steps:** Every cross-device feature later in the roadmap — especially **Step 31** (`FT-005`, `FT-007`), **Step 35** (`FT-014`, `FT-037`), **Step 36** (`FT-015`, `FT-042`), and **Step 39** (`FT-021`, `FT-032`, `FT-033`) — relies on this harness to prove multi-device convergence and recovery without manual clicking.

## Existing Foundations & Key Files

- [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) — `BASE`, `sessionToken()`, Playwright browser context factory, `importFile()`, `until()`
- [scripts/two-device/serve.mjs](../../scripts/two-device/serve.mjs) — local `workerd` HTTP + WebSocket proxy (`http://localhost:8787`)
- [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) — existing web-to-web ink sync assertions and IndexedDB inspection
- [scripts/two-device/README.md](../../scripts/two-device/README.md) — local two-device setup and runbook
- [worker/src/core.ts](../../worker/src/core.ts) — Durable Object SQLite `entities`, `events`, `meta` tables, `sync()`, `snapshot()`, `SyncResult`, `WireEntity`
- [worker/src/index.ts](../../worker/src/index.ts) — `SyncRoom` Durable Object, WebSocket relay, `/api/sync`, `/api/sync/snapshot`
- [worker/src/api/files.ts](../../worker/src/api/files.ts) — R2 multipart PDF upload (`create`, part PUT, `complete`, `abort`)
- [worker/src/api/account.ts](../../worker/src/api/account.ts) — `/api/sync/ticket`, `/api/sync-config`, `/api/preferences`
- [ios/PadSync/Server.swift](../../ios/PadSync/Server.swift) — base URL, WebSocket ticket/request, session cookie lookup
- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — `AppModel`, `CookieWatcher`, `scenePhaseChanged`, `AppDatabase.openShared()`
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) — GRDB SQLite `entity`, `event`, `meta`, `inkText` tables, `save()`, `applySync()`, `pendingBatch()`
- [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift) — `Entity`, `PadEvent` GRDB record definitions
- [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) — `SyncEngine`, `SyncTransport`, `HTTPTransport`, `syncOnce()`, `applyRows()`
- [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) — WebSocket frame transport and reconnect lifecycle
- [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) — `PKStroke` <-> `StrokeData` (`pts`, `color`, `size`, `pk`, `pkAt`) conversion
- [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — section virtualization, lasso selection/move/undo
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) — `PKCanvasViewDelegate`, stroke diff/save, `TextBoxEditor` save
- [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) — native settings persistence and backup flush
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie `PadDB` (`entities`, `events`, `meta`)
- [src/lib/store.ts](../../src/lib/store.ts) — `putEntities()`, `setDeleted()`, `createNotebook()`, `moveStrokes()`
- [src/lib/sync.ts](../../src/lib/sync.ts) — web push/pull/snapshot engine and `requestSync()`
- [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts) — web WebSocket client
- [src/ink/controller.ts](../../src/ink/controller.ts) — `InkController` stroke commit, eraser, lasso, `UndoStack`
- [tests/helpers/room.ts](../../tests/helpers/room.ts) — local SQLite room helper for unit/integration tests

---

## FT-001 · Signed-in native iPad and Mac test harness

**After issue fixes · Native sync** — Environment & input: Automated on a Mac with Xcode and Chromium | Related issues: PS-014, PS-054

### User & System Goal
Provide a single, repeatable, automated harness that launches the real native iPad Simulator app (SQLite + GRDB + `StrokeCodec` + `SyncEngine` + `SyncSocket`) alongside a real signed-in Mac Chromium browser (Dexie + `InkController` + web sync) against one **disposable local Worker room**. Any divergence in entity IDs, stroke geometry, color, or deletion state across SQLite, IndexedDB, and the Worker is surfaced immediately with the exact first mismatch, and the room is cleaned up on exit.

### Codebase Integration Points
- **Local Worker & disposable rooms**: Extend [scripts/two-device/serve.mjs](../../scripts/two-device/serve.mjs) and [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) so each harness run signs a unique ephemeral login (e.g., `sessionToken("test-" + randomUUID().slice(0, 8))`) mapping to its own isolated Durable Object room in `worker/src/index.ts`, plus a local-only/dev-gated room inspection & teardown helper (reading Worker state via `/api/sync/snapshot?after=0&fresh=false` and deleting/wiping the test room on exit).
- **Native test control endpoint (`#if DEBUG`)**: Extend [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) and [ios/PadSync/Server.swift](../../ios/PadSync/Server.swift) with a `#if DEBUG`-only local loopback control server (e.g., `NWListener` on `127.0.0.1:<port>` enabled only when launch arg `-testControlPort <port>` is present) that exposes structured JSON commands against the live `AppModel`, `AppDatabase`, `SyncEngine`, and `NotebookViewController`:
  - `GET /state` — dumps normalized `entity` rows (or filtered by `notebookId`), `meta` (`cursor`, `device`, `lastOpen`), `sync.status`, and active `openNotebook?.id`.
  - `POST /action` — create notebook/section, inject a real `PKStroke` via `SectionView` / `StrokeCodec`, recolor/move/delete a stroke, open/close a notebook, force `syncOnce()`, or trigger a clean shutdown so the harness can cold-relaunch via `xcrun simctl terminate` + `xcrun simctl launch`.
- **Web state reader**: Add a reusable helper in `scripts/two-device/` (e.g., `scripts/two-device/harness.mjs`) that reads all `entities` for a `notebookId` from Dexie (`[notebookId+kind]` index, closing the IDB handle after read per `PS-020`), reads Worker entities via authenticated `GET /api/sync/snapshot?after=0&fresh=false`, and reads native SQLite entities via the native control endpoint (or direct `sqlite3` read of the Simulator app container's `Application Support/padsync.sqlite` after cold terminate).

### Architecture, Data Model & Edge Cases
- **Canonical three-store entity comparator**:
  - Normalize entities by `id` across `{ sqlite, indexeddb, worker }`.
  - Compare `kind`, `notebookId`, `parentId`, `deleted` (0/1 vs bool normalized to boolean), `hlc` (exact match after convergence), and for `kind === "stroke"`:
    - `tool`, `color` (normalized lowercase 6-digit hex), `size` (within `1e-2` tolerance for floating-point round-trip), and `pts` geometry (bounding box & sampled point tolerance `<= 0.5` CSS px, verifying `PS-054` so Mac recolor/resize is NOT masked by stale `pk` on iPad reopen!).
    - Also verify on iPad after cold reopen that the decoded `PKStroke` (`StrokeCodec.stroke(id:data:)`) matches the canonical `color`, `size`, and bounding box, not just the raw JSON blob.
  - Report the **first mismatch** with `{ id, field, sqlite, indexeddb, worker }` and dump a concise artifact JSON in a temp directory for debugging.
- **Cold reopen**: Both clients must be genuinely closed and reopened — Chromium via `ctx.close()` + fresh page against the same persistent profile dir (to verify IndexedDB durability, not just in-memory React state), and iPad via `xcrun simctl terminate <udid> <bundleId>` + `xcrun simctl launch` against the same Simulator container (to verify SQLite durability and `StrokeCodec` decode on launch).
- **Room cleanup**: In `finally`, terminate the simulator app, close Chromium, delete temporary user-data directories, and clear/expire the disposable Worker room (either via a local-only test cleanup endpoint or by using a per-run `wrangler`/miniflare state directory or deleting the test room's entities).
- **Security invariant**: Guard the native control server strictly with `#if DEBUG` and bind exclusively to `127.0.0.1`. Never ship it in Release builds.

### Step-by-Step Implementation Plan
1. **Native `#if DEBUG` control server** (`ios/PadSync/Debug/TestControlServer.swift` or similar, wired in [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift)):
   - Start only when `-testControlPort <port>` is passed on launch.
   - Support `/health`, `/state?notebookId=...`, `/rendered-strokes?sectionId=...` (inspecting actual `PKCanvasView.drawing.strokes` bounds/color/count), and `/action` (`createNotebook`, `drawStroke`, `editStroke`, `deleteStroke`, `openNotebook`, `syncNow`).
2. **Three-store reader & comparator module** (`scripts/two-device/native-harness.mjs`):
   - Manage disposable Worker room login (`sessionToken("ft-" + runId)`), Simulator discovery/boot/install/launch/relaunch (`xcrun simctl`), and Mac Chromium context with persistent profile for cold-reopen testing.
   - Implement `readSqlite(harness, notebookId)`, `readIndexedDb(page, notebookId)`, `readWorker(login, notebookId)`, and `compareThreeStores(notebookId)` returning `{ ok, firstMismatch, summary }`.
3. **FT-001 end-to-end test script** (`scripts/two-device/ft001-native-mac-harness.mjs`):
   - Direction A: Create notebook + native `PKStroke` on iPad -> sync -> recolor + resize + translate on Mac -> sync -> cold-reopen both clients -> `compareThreeStores()` + verify native `PKCanvasView` renders the Mac-updated color & geometry (`PS-054`).
   - Direction B: Create stroke on Mac -> edit/erase on iPad -> sync -> cold-reopen both -> `compareThreeStores()`.
   - Verify first-mismatch reporting with a unit test (or intentional mutation check) and verify room cleanup in `finally`.
4. **Update docs & `package.json`**: Document the harness in [scripts/two-device/README.md](../../scripts/two-device/README.md) and expose an npm script (e.g. `check:native-harness`).

### Acceptance & Verification Plan
- **Automated run**:
  1. `npm run build` and start `npm run serve:devices`.
  2. Run `node scripts/two-device/ft001-native-mac-harness.mjs`.
- **Assertions**:
  - Notebook and stroke created on iPad appear on Mac with identical `id`, `geometry`, `color`, `deleted: false`.
  - Recolor/resize/move performed on Mac converges back to iPad SQLite **and** rendered `PKStroke` after cold reopen.
  - Stroke created on Mac and deleted on iPad is tombstoned (`deleted: true`) identically in SQLite, IndexedDB, and Worker after cold reopen.
  - Comparator unit test (in `tests/`) confirms `compareThreeStores` pinpoints the exact first mismatching entity ID and field when one store diverges.
  - Disposable room is empty/cleaned up after teardown.

---

## FT-002 · Concurrent ink edits and lasso undo

**After issue fixes · Native sync** — Environment & input: Automated with the native device harness | Related issues: PS-050, PS-054

### User & System Goal
Prove that concurrent multi-device ink editing combined with a native lasso move and undo — including when one endpoint of the move has been scrolled offscreen and unmounted by section virtualization — never loses or corrupts the peer's stroke and leaves all three stores in exact agreement.

### Codebase Integration Points
- **Native harness**: Extend the `FT-001` native control endpoint (`TestControlServer`) with actions for:
  - `lassoSelectAndMove(strokeId, targetSectionId, dx, dy)` invoking the real lasso selection/move path in [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (not bypassing undo registration).
  - `scrollToSection(sectionId)` to drive `NotebookViewController.scrollView` so the origin or destination `SectionView` is genuinely virtualized offscreen (verify `views[sectionId] == nil`).
  - `undo()` invoking the real `undoManager?.undo()` on `NotebookViewController`.
- **Mac writer**: Drive the Mac Chromium page via `scripts/two-device/native-harness.mjs` to draw Stroke B on the same notebook/section (via Playwright pointer drag on `[data-section-id]` so it goes through [src/ink/controller.ts](../../src/ink/controller.ts) and [src/lib/store.ts](../../src/lib/store.ts)).
- **Transactional entity-level undo** (fixed in Step 12 `PS-050`): Verify the `UndoManager` action in [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) reverses only the moved entities (`parentId`, `pts`, `pk`/`pkAt` transform) in SQLite without replacing whole `PKDrawing`s.

### Architecture, Data Model & Edge Cases
- **Both required orderings** (explicitly required by the CSV acceptance check):
  1. **Ordering 1 (`B arrives before Undo`)**:
     - Seed a multi-section notebook (enough sections that section 1 and section N cannot both be mounted simultaneously in `NotebookViewController.views`).
     - Draw stroke `A` in section 1 on iPad and sync.
     - On iPad, lasso-select `A` and move it (either within section 1 or across to section 2) and sync.
     - On Mac, create stroke `B` in the affected section and wait until `B` arrives in iPad SQLite and renders.
     - On iPad, scroll far down so one endpoint section of `A`'s move is unmounted (`views[originOrDest] == nil`).
     - Trigger `Undo` on iPad.
     - Reconnect/sync and cold-reopen both clients.
  2. **Ordering 2 (`Undo executes while B is in flight / arrives after Undo`)**:
     - Pause/gate sync briefly (or disconnect iPad socket/HTTP via the `FT-003` fault proxy or Mac delay), perform Mac create `B` and iPad `Undo A` concurrently while partitioned, then reconnect both clients and cold-reopen.
- **Invariants checked after both orderings**:
  - Stroke `A` has its exact original `parentId` (section), original `pts` geometry (within tolerance), original `color`, and `deleted === false`.
  - Stroke `B` is live (`deleted === false`) with its exact original `parentId` and `pts` geometry — never tombstoned by `A`'s undo.
  - `compareThreeStores(notebookId)` passes with zero mismatches across SQLite, IndexedDB, and Worker.

### Step-by-Step Implementation Plan
1. Add `lassoMove`, `scrollToSection`, `mountedSections`, and `undo` actions to the `#if DEBUG` native control server in `ios/PadSync/`.
2. Write `scripts/two-device/ft002-concurrent-lasso-undo.mjs` built on `native-harness.mjs`.
3. Run Ordering 1 (B received on iPad -> scroll endpoint offscreen -> verify endpoint unmounted -> Undo A -> sync -> cold-reopen -> three-store compare).
4. Run Ordering 2 (partition/concurrent B on Mac + offscreen Undo A on iPad -> reconnect -> sync -> cold-reopen -> three-store compare).
5. Assert both orderings pass cleanly and clean up the disposable room.

### Acceptance & Verification Plan
- Run `node scripts/two-device/ft002-concurrent-lasso-undo.mjs` against a running `npm run serve:devices`.
- **Pass criteria**:
  - Both orderings confirm `views[offscreenSectionId] == nil` immediately prior to `Undo`.
  - After reconnect and cold reopen, `A` has its original geometry and `parentId`, `B` is live and unchanged, and SQLite, IndexedDB, and Worker match 100% on `id`, `parentId`, `pts`, `color`, `deleted`, and `hlc`.

---

## FT-003 · Offline, rollback and session lifecycle simulation

**After issue fixes · Recovery** — Environment & input: Automated simulator scenarios plus a physical lock and network-handoff check | Related issues: PS-040, PS-041, PS-044, PS-055, PS-062

### User & System Goal
Verify that every real-world connectivity and lifecycle disruption — offline editing, dropped WebSockets, iOS background suspension/relaunch, Worker room rollback/restore behind live clients, and web sign-out while a native socket is open — preserves user work, converges automatically on recovery, and immediately halts account data exchange after sign-out.

### Codebase Integration Points
- **Per-client fault proxy**: Add a programmable HTTP + WebSocket fault proxy in `scripts/two-device/fault-proxy.mjs` sitting between each client (iPad and Mac get separate local ports, e.g., `:8791` for iPad, `:8792` for Mac) and `serve.mjs` (`:8787`). It supports per-client runtime controls:
  - `setOffline(client, true|false)` — drops active WebSocket frames/connections and rejects HTTP requests with `ECONNRESET` or 503.
  - `dropSocket(client)` — cleanly or abruptly terminates only the `/ws` connection while leaving HTTP up (or vice versa).
  - `recordLog()` — captures an ordered timeline of `{ ts, client, method, path, status, wsDirection, frameType, ackCursor }` so the test can assert exact actions and acknowledgments.
- **Room rollback control**: Add a local/dev-only room snapshot/restore mechanism in `scripts/two-device/` (or via `worker/src/core.ts` generation metadata introduced in Step 07 `PS-040`) that snapshots the disposable test room's Durable Object state at cursor `C1`, advances to `C2 > C1`, and rolls the room back to `C1` (with a new room generation ID) while clients still hold cursor `C2`.
- **Native lifecycle & session hooks**:
  - Background flush & relaunch: Exercise [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) `scenePhaseChanged(.background)` (with >100 dirty rows to cover `PS-062`), `xcrun simctl terminate`, and relaunch.
  - Offline notebook creation & settings: Exercise offline creation (`PS-055`) and offline native settings change + quit + relaunch + reconnect (`PS-044`, [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift)).
  - Sign-out with open socket: Clear the session cookie while `SyncSocket` is `.live` and verify [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) `CookieWatcher` closes the socket immediately (`PS-041`), and verify the fault proxy records **zero** subsequent authenticated sync pushes/pulls or WebSocket frames until sign-in resumes.

### Architecture, Data Model & Edge Cases
- **Structured event & acknowledgment ledger**: Every scenario records `{ action, localWriteId, ackedAt, cursorBefore, cursorAfter, generationBefore, generationAfter }` and writes a JSON trace on failure.
- **Scenarios to automate**:
  1. **Offline edit + suspension + relaunch**: Take iPad offline -> create >105 dirty strokes + change a native setting (`DeviceSettings`) -> background app -> terminate app -> relaunch offline -> verify all pending edits and settings patches remain in SQLite -> bring iPad online -> verify every edit and setting reaches Worker and Mac.
  2. **Socket drop during active edits**: Drop iPad WebSocket mid-session -> edit on Mac -> verify HTTP fallback or socket reconnect delivers Mac's edit without losing iPad's local writes.
  3. **Room rollback behind live clients (`PS-040`)**: Advance room to head `H2`, sync both clients to `H2`, roll room back to `H1 < H2` (new generation), make a new edit on Mac (producing `H1+1 < H2`), and verify iPad detects the generation change, reconciles without discarding its own pending local edits, and receives Mac's new edit automatically.
  4. **Sign-out with open socket (`PS-041`)**: With iPad `SyncSocket` live, trigger sign-out -> make an edit on Mac and an edit on iPad -> assert proxy observes socket close within 1 s and **zero** sync frames or `/api/sync` payloads exchanged for the signed-out account -> sign back in -> verify sync resumes cleanly.
- **Physical device check (cannot be faked in Simulator)**: Document a concise operator checklist for a physical iPad lock/unlock (30+ seconds asleep) and Wi-Fi -> cellular/hotspot network handoff, verifying `NWPathMonitor` in `SyncEngine.swift` / `SyncSocket.swift` reconnects and flushes pending ink.

### Step-by-Step Implementation Plan
1. Build `scripts/two-device/fault-proxy.mjs` supporting independent per-client ports, HTTP/WS interception, disconnect controls, and request/frame audit logging.
2. Add native control commands for `simulateBackground`, `changeSetting`, `signOut`, and `signIn` (under `#if DEBUG`).
3. Add a disposable-room rollback endpoint/hook (strictly dev/test-only) so `FT-003` can deterministically restore a test room behind connected clients.
4. Implement `scripts/two-device/ft003-offline-rollback-lifecycle.mjs` running all four automated scenarios and asserting the action/acknowledgment log + `compareThreeStores()`.
5. Add a physical-device lock & network-handoff check protocol to [scripts/two-device/README.md](../../scripts/two-device/README.md) and record results in Handoff.

### Acceptance & Verification Plan
- **Automated**: Run `node scripts/two-device/ft003-offline-rollback-lifecycle.mjs`.
  - Assert action & acknowledgment trace shows pending edits survive terminate + relaunch and drain completely (>100 rows) on reconnect.
  - Assert restored room accepts and distributes subsequent edits to both clients automatically.
  - Assert signed-out native client closes its WebSocket and sends/receives zero account data until re-authenticated.
- **Physical hardware check**: Perform lock/unlock and Wi-Fi-to-hotspot handoff on a physical iPad; record observations and pass/fail in Handoff.

---

## FT-004 · Persistence fault injection and retry

**After issue fixes · Recovery** — Environment & input: Automated with local stores and a disposable Worker | Related issues: PS-001, PS-024, PS-038, PS-039, PS-049, PS-051, PS-066

### User & System Goal
Prove that storage and upload failures at known commit boundaries — a failed ink write, a failed textbox write, a failed native database open, an oversized HTML section, and a partial/aborted PDF upload — never silently lose user work, never duplicate entities on retry, and never block unrelated edits from syncing.

### Codebase Integration Points
- **Web persistence fault hooks**:
  - In [src/lib/store.ts](../../src/lib/store.ts) / [src/ink/controller.ts](../../src/ink/controller.ts), support a test-only fault injector (or Vitest/Playwright hook on `db.entities.bulkPut`) that rejects one targeted stroke or textbox write (`PS-024`) while leaving unrelated writes intact.
  - In [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) and [worker/src/api/files.ts](../../worker/src/api/files.ts), exercise partial multipart PDF upload failure + retry and concurrent `complete` vs `abort` (`PS-001`, `PS-066`).
  - In [src/lib/html-page.ts](../../src/lib/html-page.ts), exercise an oversized HTML section fixture (`PS-038`) alongside an unrelated notebook edit.
- **Native persistence fault hooks (`#if DEBUG`)**:
  - In [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (`save(_:)`, `openShared()`), add a `#if DEBUG` fault-injection switch (e.g., `TestFaults.nextSaveError`, `TestFaults.failNextOpen`) that throws a simulated SQLite/disk-full error at the exact commit boundary for:
    1. A native stroke save in [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (`PS-039`).
    2. A native textbox save in [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (`PS-049`).
    3. `AppDatabase.openShared()` in [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (`PS-051`).

### Architecture, Data Model & Edge Cases
- **Commit-boundary fault matrix** — every injected fault must yield either **durable success** or an **explicit, recoverable failure** (never silent drop, never silent in-memory fallback presented as saved):
  1. **Web ink write failure (`PS-024`)**: Reject `putEntities` for stroke `S1` -> assert `S1` stays visibly recoverable with an error notice -> clear fault & trigger retry -> cold-reopen -> count **exactly 1** copy of `S1` (preserving original `id`) in IndexedDB and Worker.
  2. **Native ink write failure (`PS-039`)**: Inject SQLite failure on stroke `S2` -> assert `S2` is NOT marked as tracked/clean -> clear fault, draw `S3` (or retry `S2`) -> cold-reopen -> assert both `S2` and `S3` exist **exactly once** in SQLite, Worker, and Mac IndexedDB.
  3. **Native textbox write failure (`PS-049`)**: Inject SQLite failure on textbox edit -> assert edited draft remains visible/editable with retry affordance -> clear fault & retry -> cold-reopen -> assert exact draft text saved **once**.
  4. **Native DB open failure (`PS-051`)**: Inject `openShared()` failure at launch -> assert app surfaces explicit storage failure and restricts durable editing (does NOT silently accept edits into `AppDatabase.inMemory()`) -> clear fault & relaunch -> verify normal editing and sync recover.
  5. **Partial PDF upload & concurrent abort (`PS-001`, `PS-066`)**: Fail part 2 of a 2-part PDF upload (or interleave `complete` and `abort`) -> assert inbox/import reports recoverable failure without losing the pending PDF -> clear fault & retry -> cold-reopen -> count **exactly 1** notebook and **1** readable PDF object in R2/Worker.
  6. **Oversized section isolation (`PS-038`)**: Import an oversized HTML fixture while editing an unrelated notebook `N2` -> assert `N2`'s edit still syncs to the peer device without being wedged behind the oversized payload.

### Step-by-Step Implementation Plan
1. Add `#if DEBUG` `TestFaults` hooks to `AppDatabase.swift` and wire them to the `FT-001` `TestControlServer` (`POST /fault`).
2. Add Vitest unit/integration tests (`tests/ft004-persistence-faults.test.ts`) covering web ink write failure/retry (`PS-024`), partial PDF upload + `complete`/`abort` race (`PS-066`), and oversized HTML isolation (`PS-038`).
3. Add Swift Testing tests in `ios/PadSyncTests/` covering `AppDatabase` open failure (`PS-051`), stroke commit failure/retry (`PS-039`), and textbox draft preservation (`PS-049`).
4. Add end-to-end harness script `scripts/two-device/ft004-fault-injection.mjs` exercising each fault against the disposable local Worker, restoring storage, retrying, cold-reopening both clients, and asserting exact entity/file counts (`=== 1`) plus unrelated-edit sync.

### Acceptance & Verification Plan
- Run:
  - `npx vitest run tests/ft004-persistence-faults.test.ts`
  - `cd ios && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
  - `node scripts/two-device/ft004-fault-injection.mjs` against `npm run serve:devices`
- **Pass criteria**:
  - Every injected fault produces durable success or an explicit recoverable failure (zero silent data loss).
  - After retry and cold reopen, every intended stroke, textbox, notebook, and PDF exists **exactly once** across SQLite, IndexedDB, and Worker.
  - Unrelated edits in another notebook sync cleanly during and after each fault.

---

## Step-Wide Verification Gate

Before marking Step 30 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
4. `npm run build`, start `npm run serve:devices`, and run:
   - `node scripts/two-device/ft001-native-mac-harness.mjs`
   - `node scripts/two-device/ft002-concurrent-lasso-undo.mjs`
   - `node scripts/two-device/ft003-offline-rollback-lifecycle.mjs`
   - `node scripts/two-device/ft004-fault-injection.mjs`
5. Record the physical iPad lock/unlock and network-handoff check result for `FT-003` (or leave `FT-003` open with pending device check noted).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04, Xcode 27.2, simulator "iPad mini (A20 Pro)" for the harness and "iPad Pro 11-inch (M5)" for unit tests): `npm test` ✓ (151 files, 1,440 tests); `npm run typecheck` ✓; `npm run lint` ✓; `npm run check:ios-renderer` ✓; `xcodegen` + `xcodebuild test … CODE_SIGNING_ALLOWED=NO` ✓ (192 tests in 54 suites); `npm run build` then `npm run check:native-harness` (all four scripts in a row) ✓, 75 checks, 0 failed.

Shared pieces: `ios/PadSync/Debug/TestControlServer.swift` (Debug only, 127.0.0.1 only, only with `-testControlPort`): `/health`, `/state`, `/rendered`, `/action` (createNotebook, openNotebook, drawStroke, eraseStroke, lassoMove, scrollToSection, mounted, undo, syncNow, background/foreground, setSession, setSectionSpan/settings/flushSettings, fault, retryUnsaved); `TestFaults` in the same file (`AppDatabase.save` and `openShared` consult it in Debug builds); `NotebookViewController.current`, `AppModel.testSetSession` and a mutable `Server.testSession`, all `#if DEBUG`. `scripts/two-device/native-harness.mjs` (a Worker with a room of its own via `PADSYNC_STATE_DIR` in `worker/vite.config.ts`, `--bypass-lock` in `serve.mjs` so it runs beside `serve:devices`; simulator build, fresh install and cold relaunch; Mac Chromium on a persistent profile with cold reopen; readers for SQLite, IndexedDB and the Worker snapshot; room snapshot/restore), `fault-proxy.mjs`, `compare.mjs` (+ `tests/three-store-compare.test.ts`, 5 tests: first mismatch by id and field, colour/rounding/presence normalisation). The Mac's lasso edits go through `InkController` via a hook `NotebookEditor.tsx` exposes only when `localStorage["padsync.testHooks"] === "1"`. Docs: `scripts/two-device/README.md` (harness, scripts, physical-device protocol); `npm run check:native-harness`.

- [x] FT-001 — Done. `scripts/two-device/ft001-native-mac-harness.mjs`: A. notebook + PencilKit stroke made on the iPad reach the Mac under the same id (≈0.3 s); the Mac recolours, resizes ×1.5 and moves it; the iPad's store has it (≈0.2 s); after both reopen cold the three stores agree (3 rows each) and the iPad's canvas draws #dc2626 at 179,219–525,283 against stored 181,222–523,280 (PS-054). B. a Mac stroke reaches the iPad's canvas (≈2 s), the iPad erases it, the tombstone is identical in all three after cold reopens. The run's room and profiles are removed at the end (checked).
- [x] FT-002 — Done. `ft002-concurrent-lasso-undo.mjs`, 14-section notebooks: A lasso-moved from section 1 into 2; B drawn by the Mac in section 1, (1) arriving before the undo and (2) drawn while the iPad is offline (fault proxy); the iPad scrolls to the last section (4 of 14 mounted, section 1 not), undoes; reconnect, cold reopens: in both orders the three stores agree (17 rows), A is back in section 1 with its original geometry and colour, B live and unchanged.
- [ ] FT-003 — Automated part done; **pending: the physical iPad lock/unlock and Wi-Fi → hotspot handoff check** (protocol in `scripts/two-device/README.md`). `ft003-offline-rollback-lifecycle.mjs`: (1) 106 strokes + a setting offline, backgrounded, terminated, relaunched offline: all 106 still dirty in SQLite, setting still pending, nothing in the Worker; online: all reach the Worker (≈0.25 s) and Mac, marked synced, the setting reaches `/api/prefs`. (2) socket dropped: Mac's edit reaches the iPad, the iPad's reaches the Mac, the socket comes back. (3) room restored to an earlier copy behind both devices: **found a data-loss bug** — rows the room took after its copy stayed on both devices but were never sent back, so the room lacked them for good. Fixed in `src/lib/sync.ts` and `ios/PadSync/Store/AppDatabase.swift` (`applySync`): on a `reset` reply every row except presence is marked to go up again; the room treats one it has (same stamp and content) as a no-op (`worker/src/core.ts`). Tests: `tests/sync-recovery.test.ts` "sends a restored room what it lost…" (and the restore test now runs to completion), `tests/sweep-client.test.ts` updated (its cursor past the head is a restore), `SyncRecoveryTests.aRestoredRoomGetsEverySyncedRowAgain`. After the fix the three stores agree (116 rows) and both devices' edits from between snapshot and restore are kept. (4) sign-out with the socket open: closed in 200 ms; 0 sync exchanges either way in 6 s; the Mac's edit doesn't arrive; signed in, it arrives (≈0.26 s); stores agree (118 rows). Each run writes a trace of every request and frame plus an action ledger. Not covered: events (the analytics log) aren't re-sent after a restore.
- [x] FT-004 — Done. `ft004-fault-injection.mjs`: (1) native ink save fails (PS-039): reported unsaved, nothing stored; retry stores it; after cold reopens it and the next stroke exist exactly once in SQLite, IndexedDB and the Worker. (2) native store can't open (PS-051, `-testFailOpen`): health reports it, a write is refused (read-only stand-in); the next launch opens it, editing and sync work. (3) web ink write fails (PS-024, IndexedDB put made to throw once): the "Couldn't save" notice with Retry shows, nothing stored; Retry stores it; exactly once in all three after cold reopens. (4) a 9.4 MB PDF's second upload part fails (PS-001/PS-066, proxy `failNext`): the import says so, no notebook, the upload isn't ready (404); importing again gives exactly one notebook and one readable PDF of the full size. (5) a 7 MB section waiting on the Mac (PS-038): set aside (not in the room) while an edit in another notebook reaches the iPad (≈2 s). Native text box drafts (PS-049) are covered by `SaveFailureTests.aFailedTextSaveKeepsTheDraftAndRetryStoresItWithARemoteMove` (in the 192 iOS tests above), not driven end to end (the harness has no text box action). Web-side faults already had unit tests (`tests/ink-save-failure.test.ts`, `tests/worker-api-files.test.ts`, `tests/sync-recovery.test.ts`), so no separate `tests/ft004-persistence-faults.test.ts` was added.

[Previous step](29-architecture-and-roadmap-corrections.md) · [Next step](31-pencil-replay-and-hardware-profiling.md)
