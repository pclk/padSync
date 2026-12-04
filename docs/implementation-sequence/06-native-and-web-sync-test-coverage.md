# 06 · Native and web sync test coverage

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

padSync's real-world workflow is a **native iPad app** (`ios/PadSync/`, using SQLite + GRDB, PencilKit + `StrokeCodec`, `SyncEngine`, and `SyncSocket`) syncing beside a **Mac web browser** (`src/`, using Dexie/IndexedDB, `perfect-freehand`, and WebSocket sync) through the Cloudflare Worker (`worker/`). Yet today:
- `scripts/two-device/` runs two **Chromium** browser profiles (`mac` and a touch-emulated `ipad`).
- `ios/PadSyncTests/` runs 131+ Swift unit tests in isolation against in-memory fakes (`FakeRoom`, stubbed `SyncTransport`).
- **Zero automated tests** exercise the real native Swift sync/serialization stack talking to the local Worker alongside a real Mac web client!

This step builds on **Step 01** (portable, isolated local Worker runner), **Step 03** (native notebook identity), **Step 04** (native storage/stroke commit reliability), and **Step 05** (production-faithful Worker room). Design the native-to-web harness cleanly here so **Step 30** ([30-signed-in-sync-and-recovery-simulations.md](30-signed-in-sync-and-recovery-simulations.md), `FT-001`–`FT-004`) can directly extend it with fault controls, lasso undo, and offline/rollback simulations without rewriting the plumbing.

**Cross-cutting invariants:**
- The native side MUST use real production code (`AppDatabase`, `StrokeCodec`, `SyncEngine`, `SyncSocket` / `HTTPTransport`) against the real local Worker (`http://localhost:8787`), never hand-crafted JSON posted from Node.
- Local HTTP/WS (`http://localhost:8787`, `ws://localhost:8787/ws`) overrides in Swift MUST be strictly gated to `#if DEBUG` / test configuration so production builds always require `https://` and `wss://`.

## Key Files & References

- [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) — `BASE`, `sessionToken()`, Playwright Mac browser setup, `importFile`, `until`
- [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) — existing web-to-web ink check (reference for indexed IDB stroke reads and assertions)
- [scripts/two-device/serve.mjs](../../scripts/two-device/serve.mjs) — local Worker proxy (`http://localhost:8787` + WebSocket `/ws`)
- [scripts/two-device/README.md](../../scripts/two-device/README.md) — device test documentation (update to document the native+web check)
- [ios/PadSync/Server.swift](../../ios/PadSync/Server.swift) — `Server.baseURL`, `Server.syncHost`, `Server.syncSocketRequest()`, `Server.sessionCookie()` (currently hardcodes `https://` and `wss://`!)
- [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) — `SyncEngine`, `SyncTransport`, `HTTPTransport`
- [ios/PadSync/Sync/SyncSocket.swift](../../ios/PadSync/Sync/SyncSocket.swift) — `SyncSocket` WebSocket client
- [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) — `PKStroke` <-> portable JSON entity encoding/decoding
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) — SQLite store (`save`, `applySync`, `pendingBatch`)
- [ios/project.yml](../../ios/project.yml) — `PadSync` and `PadSyncTests` targets (`TEST_HOST`)
- [ios/PadSyncTests/SyncSocketTests.swift](../../ios/PadSyncTests/SyncSocketTests.swift) — existing Swift Testing sync socket tests
- [ios/PadSyncTests/StrokeCodecTests.swift](../../ios/PadSyncTests/StrokeCodecTests.swift) — existing Swift Testing `PKStroke` codec tests
- [docs/implementation-sequence/30-signed-in-sync-and-recovery-simulations.md](30-signed-in-sync-and-recovery-simulations.md) — future `FT-001`–`FT-004` that will build on this harness

---

## PS-014 · Native-to-web sync has no end-to-end coverage in the documented device suite

**Medium · Confirmed · Native / web maintenance** — Primary: [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) (near line 46)

### Problem & Root Cause
1. In [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) lines 41–58, `devices()` launches two Chromium persistent contexts (`mac` and `ipad`). It never exercises `ios/PadSync/` (PencilKit `PKStroke` serialization via `StrokeCodec`, GRDB SQLite storage, Swift `HLC`, `SyncEngine`, or `SyncSocket`).
2. Even if you launch the native app or `PadSyncTests` in an iOS Simulator against the local Worker (`http://localhost:8787`), [ios/PadSync/Server.swift](../../ios/PadSync/Server.swift) currently blocks it in three places:
   - Line 7: `static let baseURL = URL(string: "https://\(host)")!` hardcodes `https://`.
   - Line 27: `syncSocketRequest()` hardcodes `URL(string: "wss://\(syncHost)/ws")!`, ignoring the `url` returned by `POST /api/sync/ticket` ([worker/src/api/account.ts](../../worker/src/api/account.ts) line 217 returns `ws://localhost:8787/ws` for HTTP!).
   - Line 42: `sessionCookie()` reads exclusively from `WKWebsiteDataStore.default().httpCookieStore`, which has no cookie in a headless simulator test run unless injected or overridden in test/DEBUG mode.

### Affected Callers & Edge Cases
- **Simulator-to-host networking**: Inside an iOS Simulator on macOS, `http://127.0.0.1:8787` and `http://localhost:8787` reach the host Mac's `serve.mjs` directly, and iOS App Transport Security (ATS) permits plaintext HTTP to `localhost`/`127.0.0.1` by default.
- **No external network calls in ordinary unit tests**: Keep the new native-to-web integration test opt-in (e.g., skipped or only executed when `PADSYNC_LOCAL_WORKER_URL` is set in the test environment, or invoked via `-only-testing:PadSyncTests/NativeWebSyncTests`) so normal `xcodebuild test` without a running local Worker remains fast and self-contained!
- **Real `PKStroke` encoding**: Construct a real `PKStroke` (using `PKStrokePath` + `PKStrokePoint` + `PKInk`, just like [ios/PadSyncTests/StrokeCodecTests.swift](../../ios/PadSyncTests/StrokeCodecTests.swift)), encode it with `StrokeCodec.data(for:device:)`, save it through `AppDatabase.save([entity])`, and push it through `SyncEngine` + `SyncSocket` (or `HTTPTransport`) to the local Worker. Then tombstone the exact same entity (`deleted = true`) via `AppDatabase.save([tombstone])` and sync again!
- **Web-side verification**: The Mac Chromium page (launched via `devices.mjs`, signed into the same local Worker with `sessionToken()`) opens `/notebook?id=<notebookId>`:
  1. Verifies the native stroke entity arrives in IndexedDB (`"[notebookId+kind]"` index) with the **exact same entity ID**, `deleted: false`, and valid portable points/color decoded from `StrokeCodec`, AND renders on the Mac editor's canvas.
  2. After the native side erases/tombstones that stroke and syncs, verifies the Mac client receives the **exact same entity ID** with `deleted: true` (and removes it from the rendered canvas).
- **Forward compatibility with Step 30 (`FT-001`)**: Keep the native driver's configuration interface clean and extensible via environment variables or a small local control protocol (e.g., `PADSYNC_LOCAL_WORKER_URL`, `PADSYNC_SESSION_COOKIE`, `PADSYNC_NOTEBOOK_ID`, `PADSYNC_SECTION_ID`, and a scratch state/command file or local HTTP control endpoint) so Step 30 can reuse the exact same runner for multi-step concurrent edits, cold reopens, and fault injection.

### Implementation Plan
1. **Enable local-Worker targeting in DEBUG/test builds** in [ios/PadSync/Server.swift](../../ios/PadSync/Server.swift) (and/or `SyncEngine.swift` / `SyncSocket.swift`):
   - Under `#if DEBUG`, allow overriding the base URL (supporting `http://127.0.0.1:<port>` / `http://localhost:<port>`), sync WebSocket URL (honoring the `url` field returned by `POST /api/sync/ticket` when present, or deriving `ws://` for `http://` loopback), and session cookie value via a `Server.TestOverride` or `ProcessInfo.processInfo.environment` (`PADSYNC_TEST_BASE_URL`, `PADSYNC_TEST_SESSION`).
   - Keep release builds completely unchanged (`https://` / `wss://` / `WKWebsiteDataStore` only).
2. **Add a native simulator integration test** in `ios/PadSyncTests/NativeWebSyncTests.swift`:
   - Guards on `ProcessInfo.processInfo.environment["PADSYNC_TEST_BASE_URL"]` (returns early / skips cleanly when unset so regular `xcodebuild test` stays offline).
   - Opens a disposable SQLite `AppDatabase`, configures `SyncEngine` + `SyncSocket` against the local Worker using the provided `PADSYNC_TEST_SESSION` cookie.
   - Pulls the notebook/section created by the harness (`PADSYNC_NOTEBOOK_ID`, `PADSYNC_SECTION_ID`) and verifies they arrive in SQLite.
   - Builds a real `PKStroke`, encodes it via `StrokeCodec.data(for:device:)`, saves it via `AppDatabase.save(...)` (writing its entity ID to a coordination file or stdout marker), and syncs until acknowledged (`dirty == false`).
   - Waits for a coordination signal (or performs the erase step after confirming push, e.g., once the web runner acknowledges seeing the live stroke, or in two sequenced simulator invocations sharing a persisted SQLite file — the latter also tests cold-reopen durability!).
   - Tombstones that exact stroke entity (`deleted = true`), saves via `AppDatabase.save(...)`, and syncs until acknowledged.
3. **Add the orchestrator script** `scripts/two-device/native-web.mjs`:
   - Reuses `BASE`, `sessionToken()`, `importFile()`, `until()`, and Playwright Mac browser setup from [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) (exporting a single-device `macOnly()` helper or reusing `devices()`).
   - Creates a notebook via `importFile` on the Mac page, opens `/notebook?id=<id>`, and captures the first `sectionId`.
   - Generates `ios/PadSync.xcodeproj` if missing (`xcodegen`), discovers an available iPad Simulator UDID via `xcrun simctl list devices available`, and runs `xcodebuild test-without-building` / `xcodebuild test -only-testing:PadSyncTests/NativeWebSyncTests` with `TEST_RUNNER_PADSYNC_TEST_BASE_URL=$BASE`, `TEST_RUNNER_PADSYNC_TEST_SESSION=<sessionToken>`, `TEST_RUNNER_PADSYNC_NOTEBOOK_ID=<id>`, `TEST_RUNNER_PADSYNC_SECTION_ID=<sectionId>`, and a temp coordination directory.
   - Verifies on the Mac Chromium page (IndexedDB via `"[notebookId+kind]"` index + `db.close()`):
     1. The native stroke arrives with the **exact same entity ID** and `deleted === false`.
     2. After the native erase/tombstone syncs, the Mac receives the **exact same entity ID** with `deleted === true`.
   - Prints `✓`/`✗` checks and exits non-zero on any failure.
4. **Wire up docs & scripts**:
   - Add an npm script in [package.json](../../package.json), e.g. `"check:native-web": "node scripts/two-device/native-web.mjs"` (kept separate from Linux `check:devices` since it requires macOS + Xcode Simulator, and runnable on macOS CI / developer Macs).
   - Document it in [scripts/two-device/README.md](../../scripts/two-device/README.md).

### Verification & Regression Tests
- Run `npm run build` and `npm run serve:devices`.
- Run `node scripts/two-device/native-web.mjs` on macOS with an iPad Simulator available:
  - Verify the native simulator pulls the Mac-imported notebook, pushes a `StrokeCodec`-encoded `PKStroke` through the local Worker, and the Mac web client receives the exact same entity ID (`deleted: false`).
  - Verify the native simulator tombstones that stroke, pushes the tombstone through the local Worker, and the Mac web client updates that exact entity ID to `deleted: true`.
- Run normal `xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test` **without** `PADSYNC_TEST_BASE_URL` set and confirm the full unit test suite still passes offline with zero network dependency.

---

## Step-Wide Verification Gate

Before marking Step 06 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test` (offline unit suite passes cleanly)
4. `npm run build`, start `npm run serve:devices`, and run `node scripts/two-device/native-web.mjs` (both draw persistence and erase tombstone verified end-to-end with matching entity IDs)

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04, macOS arm64, iPad Pro 11-inch (M5) simulator): `npm run typecheck` ✓; `npm test` ✓ (134 files, 1247 tests); `cd ios && xcodegen && xcodebuild … test` without the variables ✓ — 142 tests, `aStrokeAndItsEraseReachTheWeb` reported skipped, no network; `npm run build`, `npm run serve:devices`, `node scripts/two-device/native-web.mjs` ✓ (5 checks, below).

- [x] PS-014 — Fixed. Debug builds read `PADSYNC_TEST_BASE_URL` / `PADSYNC_TEST_SESSION` (`ios/PadSync/Server.swift`: `testBase`, `testSession`): `baseURL`, `host`, `isServer` (scheme, host and port), the session cookie, and `socketURL(offered:)`, which takes the ticket's `url` on that host or derives `ws://…/ws`; release builds are unchanged (`https`, `wss://<syncHost>/ws`, the web view's cookie). The test host app doesn't start its own sync while those variables are set under XCTest. New opt-in `ios/PadSyncTests/NativeWebSyncTests.swift` (`.enabled(if:)`): its own `DatabasePool` file, `SyncEngine` + `SyncSocket`; pulls the web's notebook and section, saves a real `PKStroke` through `StrokeCodec.data(for:device:)`, syncs until clean, hands the id over a coordination folder, waits for `seen`, tombstones the same entity and syncs it, and expects the socket to have been live. New `scripts/two-device/native-web.mjs` (`npm run check:native-web`): imports a notebook in one signed-in Mac browser (`mac()` in `devices.mjs`, plus a shared indexed `rows()` reader), finds its section, runs `xcodebuild test -only-testing:PadSyncTests/NativeWebSyncTests` with `TEST_RUNNER_PADSYNC_*` on an available iPad simulator (`SIMULATOR_ID` to choose), and checks IndexedDB. Result: ✓ the native test drew and synced a stroke; ✓ the Mac has it under the same id (150 points, `#1d4ed8`, right section); ✓ its points and colour decode as the web's; ✓ the Mac has the erase on the same id (270 ms); ✓ xcodebuild exit 0. Documented in `scripts/two-device/README.md`. Not checked: the stroke's pixels on the Mac canvas (the check reads the synced row the editor draws from).

[Previous step](05-worker-schema-and-routing-tests.md) · [Next step](07-sync-clocks-and-room-recovery.md)
