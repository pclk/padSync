# 36 · Course downloads and iPhone cards

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step establishes **device-local offline readiness** for courses and ensures **all course cards are automatically available offline on iPhone** without forcing lecture PDFs onto phone storage.

- **Why grouped**: Both `FT-015` and `FT-042` govern what data is cached locally per device, how sync prioritizes lightweight study assets (`card`, `cardstate`, `folder`, `notebook`) over heavy binary blobs (`pdf-bytes:*` / `Application Support/pdfs/`), and how the UI communicates device-local readiness and partial downloads when offline.
- **Builds on**:
  - [Step 15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md) (durable IndexedDB / `Application Support/pdfs/` storage and integrity checks).
  - [Step 26 · Cards and study correctness](26-cards-and-study-correctness.md) and [Step 27 · Cards and priority performance](27-cards-and-priority-performance.md) (FSRS scheduling, `cardsAppStore()`, native GRDB storage).
  - [Step 30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md) (offline/relaunch test harness).
- **Unlocks downstream**:
  - [Step 39 · Cross-device study continuity](39-cross-device-study-continuity.md) (offline Ask AI queuing and offline phone capture rely on reliable local readiness state).
  - [Step 44 · Study exports and daily sessions](44-study-exports-and-daily-sessions.md) (daily study sessions and offline review flows).

## Existing Foundations & Key Files

- **Web persistence & PDF cache**: [`src/lib/db.ts`](../../src/lib/db.ts) (`PadDB`, `db.entities`, `db.meta`), [`src/lib/pdf.ts`](../../src/lib/pdf.ts) (`openPdf`, `cachePdf`, `forgetPdf`, `pdf-bytes:${id}` in `db.meta`), [`src/lib/sources.ts`](../../src/lib/sources.ts) (`courseNotebooks`, `courseSources`), [`src/lib/store.ts`](../../src/lib/store.ts) (`liveSections`, `listNotebooks`).
- **Cards & phone review**: [`src/lib/cards.ts`](../../src/lib/cards.ts) (`cardsAppStore`, `liveCards`, `buildQueue`, `putCardRows`, `logCardEvent`), [`src/components/cards/CardsView.tsx`](../../src/components/cards/CardsView.tsx), [`src/components/cards/PhoneCards.tsx`](../../src/components/cards/PhoneCards.tsx), [`src/components/Library.tsx`](../../src/components/Library.tsx), [`src/components/sources/SourcesView.tsx`](../../src/components/sources/SourcesView.tsx).
- **Worker sync & snapshot**: [`worker/src/core.ts`](../../worker/src/core.ts) (`snapshot({ after, upto, fresh })`, `sync`), [`worker/src/api/files.ts`](../../worker/src/api/files.ts) (`/api/pdfs`).
- **iOS native store, sync & PDFs**: [`ios/PadSync/Store/Records.swift`](../../ios/PadSync/Store/Records.swift) (`Entity.Kind`), [`ios/PadSync/Store/AppDatabase.swift`](../../ios/PadSync/Store/AppDatabase.swift), [`ios/PadSync/Sync/SyncEngine.swift`](../../ios/PadSync/Sync/SyncEngine.swift), [`ios/PadSync/Notebook/PDFStore.swift`](../../ios/PadSync/Notebook/PDFStore.swift) (`PDFStore.shared`, `localFile`, `download`), [`ios/PadSync/Web/StoreBridge.swift`](../../ios/PadSync/Web/StoreBridge.swift) (`padsyncStore`), [`ios/PadSync/Cards/CardReminders.swift`](../../ios/PadSync/Cards/CardReminders.swift).
- **Design docs & tests**: [`docs/developer/11-studying.md`](../../docs/developer/11-studying.md), [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`tests/cards.test.ts`](../../tests/cards.test.ts), [`tests/offline-build.test.ts`](../../tests/offline-build.test.ts), [`scripts/two-device/cards-phone.mjs`](../../scripts/two-device/cards-phone.mjs), [`scripts/two-device/README.md`](../../scripts/two-device/README.md).

---

## FT-015 · Download a course for offline study

**After issue fixes · Offline library** — Environment & input: Course library on the target device | Related issues: None listed.

### User & System Goal

Allow a learner to explicitly download an entire course folder (its notebooks, sections, linked PDF backgrounds, and flashcards) for offline study on the current device, with a **device-local readiness check** that reports complete, partial, or missing assets before going offline—and clearly identifies missing material if a download was interrupted or partially completed.

### Codebase Integration Points

- **Course & notebook discovery**: `courseNotebooks` in [`src/lib/sources.ts`](../../src/lib/sources.ts), `liveSections` in [`src/lib/store.ts`](../../src/lib/store.ts), `liveCards` in [`src/lib/cards.ts`](../../src/lib/cards.ts).
- **Web PDF cache**: `openPdf` and `db.meta` key `pdf-bytes:${documentId}` in [`src/lib/pdf.ts`](../../src/lib/pdf.ts). Currently PDFs download lazily when a section is rendered; there is no batch prefetcher or readiness inspection API.
- **iOS PDF cache & bridge**: [`ios/PadSync/Notebook/PDFStore.swift`](../../ios/PadSync/Notebook/PDFStore.swift) (`PDFStore.folder`, `localFile(_:)`, `download(_:to:)`) and [`ios/PadSync/Web/StoreBridge.swift`](../../ios/PadSync/Web/StoreBridge.swift) (`padsyncStore` message handler, bridged via [`src/lib/native-store.ts`](../../src/lib/native-store.ts)).
- **UI surfaces**: Course folder header in [`src/components/Library.tsx`](../../src/components/Library.tsx) and/or [`src/components/sources/SourcesView.tsx`](../../src/components/sources/SourcesView.tsx).

### Architecture, Data Model & Edge Cases

1. **Device-local readiness state (never synced)**:
   - Readiness is strictly **per device** (a course downloaded on iPad is not downloaded on Mac or iPhone). Store download state and manifest metadata in `db.meta` (web: `course-offline:${courseId}`) and/or compute live readiness by inspecting local stores (`db.entities` / `AppDatabase`, `db.meta` `pdf-bytes:*` on web, `FileManager.default.fileExists` in `PDFStore.folder` on iOS).
   - Define a pure readiness computation (`CourseReadiness` in a new module e.g. `src/lib/course-offline.ts`):
     - `notebooksTotal`, `notebooksReady` (sections present locally in `db.entities` / SQLite)
     - `pdfsTotal`, `pdfsReady`, `missingPdfs: { documentId: string; name: string; notebookId: string; notebookTitle: string }[]`
     - `cardsTotal`, `cardsReady` (approved + pending cards + `cardstate` rows present locally)
     - `status: "not_downloaded" | "downloading" | "partial" | "ready"`
     - `lastCheckedAt`, `estimatedBytes` (when known)
2. **Deterministic batch downloader with cancellation & resume**:
   - Collect all unique `section.data.pdf.documentId` values across every live notebook in `courseNotebooks(courseId)` (deduplicating shared PDFs).
   - Ensure entity sync has caught up first (`syncNow()` / `SyncEngine`) so notebooks, sections, `card`, and `cardstate` rows are locally durable.
   - Fetch missing PDFs sequentially (or with bounded concurrency ≤ 2 to respect iOS memory and R2 rate limits), verifying `%PDF-`, byte size, and SHA-256 exactly as `openPdf` ([`src/lib/pdf.ts`](../../src/lib/pdf.ts)) and `PDFStore.download` ([`ios/PadSync/Notebook/PDFStore.swift`](../../ios/PadSync/Notebook/PDFStore.swift)) already do.
   - Support **cancel/abort** and **partial failure** (e.g., network drop mid-course or a single PDF unavailable on server): successfully downloaded PDFs remain cached; failed/skipped PDFs are listed explicitly in `missingPdfs` so the UI shows `"Partial — N of M PDFs ready"` with the exact missing items and a **Retry missing** action.
3. **iOS native bridge parity**:
   - Add `pdfStatus { documentIds }` and `prefetchPdf { documentId }` (or `hasPdf`) ops to [`ios/PadSync/Web/StoreBridge.swift`](../../ios/PadSync/Web/StoreBridge.swift) backed by `PDFStore.shared` so the web-rendered Library/Sources screens inside the iOS app check and populate `Application Support/pdfs/` rather than duplicating multi-MB blobs into WKWebView IndexedDB.
4. **Edge cases**:
   - **Cold launch offline**: Service worker / app bundle must serve `/`, `/notebook`, and `/cards` offline (`tests/offline-build.test.ts`), and opening a downloaded notebook must read directly from local SQLite/IndexedDB + local PDF store without blocking on `/api/sync` or `/api/pdfs`.
   - **Course updates / newly added PDFs**: Recompute readiness dynamically from current live sections; if a new PDF notebook was synced into the course after the last download, readiness automatically transitions from `ready` to `partial` and names the new missing PDF.
   - **Storage eviction / quota**: Catch `QuotaExceededError` (web) or disk-full errors (iOS) cleanly, mark remaining PDFs missing, and surface a clear recovery message.

### Step-by-Step Implementation Plan

1. **Shared readiness & downloader module (`src/lib/course-offline.ts`)**:
   - Implement `inspectCourseReadiness(courseId)` and `downloadCourseOffline(courseId, { signal, onProgress })` using `courseNotebooks`, `liveSections`, `liveCards`, and a pluggable PDF availability/prefetch adapter (IndexedDB `db.meta` on web; `nativeStore` bridge on iOS).
2. **iOS native PDF readiness & prefetch (`ios/PadSync/Notebook/PDFStore.swift`, `ios/PadSync/Web/StoreBridge.swift`, `src/lib/native-store.ts`)**:
   - Expose `hasLocalFile(_ id: String) -> Bool` and `prefetch(_ id: String) async throws` on `PDFStore`.
   - Wire `pdfStatus` and `prefetchPdf` in `StoreBridge.handle` and `NativeStore` TypeScript wrapper.
3. **Course library UI (`src/components/Library.tsx`, `src/components/sources/SourcesView.tsx`)**:
   - Add an **Offline** readiness badge and **Download for offline** / **Retry missing** control on course folders.
   - Display a breakdown drawer/popover listing ready vs. missing notebooks, PDFs, and cards, with progress during download and explicit missing-item names when `status === "partial"`.
4. **Tests**:
   - Unit tests (`tests/course-offline.test.ts`): full download, interrupted/partial download reporting exact missing PDFs, new PDF added later transitioning `ready` → `partial`, and offline open + card review with network stubbed to reject.

### Acceptance & Verification Plan

- **CSV criteria**: *"After a cold launch without connectivity, open the downloaded material and review a card. A partial download identifies missing material."*
- **Automated checks**:
  - `npx vitest run tests/course-offline.test.ts` — asserts `ready` state after full download, `partial` state with exact `missingPdfs` list when 1 of N PDF fetches fails, and offline readability of downloaded notebooks + cards.
  - Playwright / two-device offline cold-launch check: download a course with ≥2 PDF notebooks and cards, set browser context `offline: true`, reload (cold launch), open a downloaded PDF notebook and verify canvas/page renders, navigate to `/cards` and submit a review rating (saved dirty locally). Repeat with 1 PDF fetch blocked during download and assert the UI names the missing PDF.
- **iOS check**: Download a course in the iOS app, enable Airplane Mode, force-quit and cold-launch, open the downloaded PDF notebook natively (`NotebookViewController`) and review a card in `/cards`.

---

## FT-042 · All course cards available on iPhone by default

**After issue fixes · Offline study** — Environment & input: Signed-in Mac and iPhone with an initial connection | Related issues: None listed.

### User & System Goal

Automatically sync **all** course flashcards (both due and non-due) from Mac to iPhone by default so the learner can cold-open the iPhone offline and access both due and non-due cards immediately, with review progress syncing back later—**without** automatically downloading full lecture PDFs onto the phone.

### Codebase Integration Points

- **Worker snapshot & sync ordering**: [`worker/src/core.ts`](../../worker/src/core.ts) (`snapshot({ after, upto, fresh })` currently iterates `order by seq limit ?`). As documented in [`docs/developer/11-studying.md`](../../docs/developer/11-studying.md), on a fresh iPhone this causes large ink histories to stream before `card` and `cardstate` rows.
- **iOS native sync & store**: [`ios/PadSync/Sync/SyncEngine.swift`](../../ios/PadSync/Sync/SyncEngine.swift) (snapshot catch-up + incremental `/api/sync`), [`ios/PadSync/Store/Records.swift`](../../ios/PadSync/Store/Records.swift), [`ios/PadSync/Web/StoreBridge.swift`](../../ios/PadSync/Web/StoreBridge.swift), [`ios/PadSync/Notebook/PDFStore.swift`](../../ios/PadSync/Notebook/PDFStore.swift).
- **Phone cards UI & review**: [`src/lib/cards.ts`](../../src/lib/cards.ts) (`cardsAppStore`, `liveCards`, `liveCardStates`, `buildQueue`, `answerCard`), [`src/components/cards/PhoneCards.tsx`](../../src/components/cards/PhoneCards.tsx), [`src/components/cards/CardsView.tsx`](../../src/components/cards/CardsView.tsx).
- **Existing phone check**: [`scripts/two-device/cards-phone.mjs`](../../scripts/two-device/cards-phone.mjs).

### Architecture, Data Model & Edge Cases

1. **Priority sync for cards on fresh/behind devices (Worker + SyncEngine)**:
   - Extend `GET /api/sync/snapshot` in [`worker/src/core.ts`](../../worker/src/core.ts) (or add an optional `priorityKinds` query param / two-phase snapshot ordering) so a fresh iPhone (or any client requesting fast card availability) receives `folder`, `notebook`, `card`, and `cardstate` rows **first** before heavy `stroke`/`image` history, while still preserving a consistent `upto` cursor so no rows are skipped or duplicated.
   - Verify that **no** sync path on iPhone ever invokes `PDFStore.download` or `openPdf` during background sync or `/cards` load—PDFs remain strictly opt-in via explicit open or `FT-015` course download.
2. **Accessing both due and non-due cards offline on iPhone**:
   - Confirm `PhoneCards.tsx` + `CardsView.tsx` load all `card` and `cardstate` rows from `cardsAppStore()` (native SQLite in iOS app, Dexie in browser) without requiring network calls.
   - In `PhoneCards.tsx`, verify that both **due** cards (Review tab queue) and **non-due** cards (Browse tab, plus an optional "Study ahead / Practice non-due" or filter in Browse showing due vs. upcoming cards) are accessible offline and render math/cloze/source quotes cleanly without hitting the network.
3. **Offline review progress & later sync**:
   - Grading a card offline writes the updated `cardstate` row (`dirty = 1`) and appends a `card_review` `PadEvent` (`synced = 0`) to the native SQLite store via `StoreBridge` (`put`, `log`) or Dexie.
   - On reconnect, `SyncEngine.swift` (or `src/lib/sync.ts`) pushes dirty `cardstate` rows and unsynced `card_review` events to `/api/sync`, and the Mac receives the updated FSRS schedule via WebSocket/poll without any `/api/pdfs` requests being made by the phone.
4. **Edge cases**:
   - **Deck with 0 due cards (all non-due)**: Phone must still show the deck offline in Browse (and indicate when the next card is due in Review), not an empty/loading state.
   - **Cold-open offline after initial sync**: On iOS, `StoreBridge` and the offline web bundle must hydrate `/cards` immediately even if `/api/auth/me` or `/api/sync` fails with network error.
   - **Concurrent card edit on Mac + offline review on iPhone**: Because `card` (content) and `cardstate` (FSRS schedule) are separate entities, both converge cleanly via HLC without overwriting each other.

### Step-by-Step Implementation Plan

1. **Worker fast card availability (`worker/src/core.ts`, `worker/src/api/`)**:
   - Add support for fetching lightweight metadata & card kinds (`folder`, `notebook`, `card`, `cardstate`) ahead of ink history during initial catch-up (e.g., `GET /api/sync/snapshot?kinds=folder,notebook,card,cardstate` or prioritized snapshot pass) with unit tests in `tests/sync-snapshot.test.ts`.
2. **iOS `SyncEngine.swift` & `PadSyncApp.swift`**:
   - On iPhone (`UIDevice.current.userInterfaceIdiom == .phone`), run the card-priority sync pass automatically on sign-in and foreground resume so all course cards land locally within seconds, while ensuring `PDFStore` is never triggered automatically.
3. **Phone UI (`src/components/cards/PhoneCards.tsx`, `src/components/cards/CardsView.tsx`)**:
   - Ensure Browse view on phone clearly separates or labels due vs. non-due cards, works completely offline from local store, and allows reviewing/inspecting both groups without network requests.
   - Verify no lecture PDF fetch (`/api/pdfs`) is triggered when syncing or browsing/reviewing course cards on phone.
4. **Automated two-device & unit tests**:
   - Extend [`scripts/two-device/cards-phone.mjs`](../../scripts/two-device/cards-phone.mjs) (or add a dedicated scenario) to seed a course with a PDF notebook + a deck containing both due and non-due cards on Mac, sync to the phone client, monitor network requests to assert **zero** `/api/pdfs` downloads on phone, take the phone offline, cold-reload `/cards`, verify both due and non-due cards are accessible, grade a due card offline, reconnect, and verify the updated `cardstate` and `card_review` event sync back to Mac.

### Acceptance & Verification Plan

- **CSV criteria**: *"Sync a deck with due and non-due cards. Cold-open the phone offline, access both groups and verify later review progress syncs without downloading lecture PDFs."*
- **Automated checks**:
  - `npx vitest run tests/sync-snapshot.test.ts tests/cards.test.ts tests/cards-ui.test.ts`
  - `node scripts/two-device/cards-phone.mjs` (against `npm run serve:devices`) asserting:
    1. Mac creates a PDF notebook + course deck with both due and non-due cards.
    2. Phone syncs with zero `/api/pdfs` requests.
    3. Phone goes offline + cold reloads `/cards`: both due and non-due cards are visible and inspectable.
    4. Phone grades a card offline, reconnects, and Mac reflects the new FSRS `due`/`reps` state.

---

## Step-Wide Verification Gate

Run all of the following before marking Step 36 done:

```bash
npm run typecheck
npm test
npm run build
# In a separate terminal: npm run serve:devices
node scripts/two-device/cards-phone.mjs
```

For iOS changes, also run the native test suite (`xcodebuild test` on the `PadSync` scheme) and verify offline cold-launch on iOS Simulator.

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (165 files, 1,539 tests, 1 skipped); `npx vitest run tests/course-offline.test.ts tests/sync-snapshot.test.ts` ✓ (8 + 7); `xcodebuild test` ✓ (211 tests in 60 suites); `npm run build`, `npm run serve:devices`, then `node scripts/two-device/cards-phone.mjs` ✓ (5 checks, unchanged), `node scripts/two-device/cards-phone-deck.mjs` ✓ (5) and `node scripts/two-device/course-offline.mjs` ✓ (4), the two new ones added to `npm run check:devices`; `node scripts/two-device/ft037-layers.mjs` ✓ again (a fresh iPad app taking the new cards-first snapshot from the Worker).

- [ ] FT-015 — Web done and checked; **pending: the iOS app check** (download a course from its Sources page in the app, Airplane Mode, force-quit, cold launch, open the PDF notebook natively and review a card) — the bridge ops it uses are unit-tested, the run in the simulator wasn't done. `src/lib/course-offline.ts`: `inspectCourseReadiness` (this device only: the course's notebooks in its folder tree, their live pages, each PDF once with the first notebook using it, cards on the course or its notebooks and how many have review state; `not_downloaded` / `downloading` / `partial` / `ready`, missing PDFs by name, notebook and why) and `downloadCourseOffline` (rows caught up first, PDFs one at a time; cancel keeps what's done; a failed PDF is skipped and named with its error; storage full stops the rest, each named as such; a Local only PDF is "Kept on another device only", never asked for; retry fetches only what's missing; a PDF added to the course later turns `ready` into `partial` naming it). Record in `db.meta` `course-offline:<id>`, never synced. PDFs through an adapter: the browser's cache (`downloadPdf`, factored out of `openPdf` in `src/lib/pdf.ts` with the same size/signature/SHA-256 checks, and `storedPdfs`) or, in the app (bridge version 6), `pdfStatus` / `prefetchPdf` (`ios/PadSync/Web/StoreBridge.swift`, `PDFStore.hasLocalFile` / `prefetch`, `src/lib/native-store.ts`), so the web view never holds the bytes. `src/components/sources/CourseOffline.tsx` on the course page (`SourcesView.tsx`): status and PDF count, Download for offline / Retry missing / Cancel, progress, the missing PDFs by name. Tests: `tests/course-offline.test.ts` (8: counts, full download, a failure named then retried alone, a PDF added later, storage full, cancel, Local only, and the real browser cache with fetch mocked then failing: readiness, pages and a saved card review offline); `StoreBridgeTests.reportsWhichPdfsTheAppKeeps`. Browser check (`course-offline.mjs`): two lecture notebooks on PDFs uploaded to the local Worker and a deck; with lecture B's download failing the course page says partly downloaded and names "lectureB.pdf in Lecture B — Storage is unavailable"; Retry missing fetches only lecture B and is ready; offline, a cold reload of Lecture B's notebook draws its PDF page; a card reviewed offline is saved for sync.
- [x] FT-042 — Done. Snapshots can be limited to kinds (`worker/src/core.ts` `snapshotQuery.kinds`, validated against the entity kinds; `GET /api/sync/snapshot?kinds=`; index `entities (kind, seq)`, migration v7). A store that never synced now takes `folder, notebook, card, cardstate` first, up to the room's head, then the whole snapshot from 0 to the same head; the cursor moves only when that finishes, and rows seen twice are ignored by the usual newer-wins check (`src/lib/sync.ts` `PRIORITY_KINDS`; `AppDatabase.SnapshotProgress.kinds` and `SyncEngine.snapshotOnce` on iOS — every fresh store, iPad or iPhone, not only phones). Nothing in sync or the cards screens fetches a PDF. Browse separates due, coming-up and new cards with counts (`CardsView.tsx` filter; it's what the phone's Browse tab shows). Tests: `tests/sync-snapshot.test.ts` (the deck arrives before 300 strokes and the cursor waits; every row once at the end; a card changed between the passes ends at its newest; the room answers only the asked kinds and refuses an unknown one with 400), `SyncEngineTests.aStoreThatNeverSyncedCatchesUpFromASnapshot` (the same on SQLite). Phone check (`cards-phone-deck.mjs`): an account holding a PDF lecture notebook with 400 strokes and a deck (one card due, one in 10 days, one new); a new phone's first snapshot request is the cards-first one and it shows the due card; offline and reloaded it lists All 3 / Due 1 / Coming up 1 / New 1 and each group; it reviews the due card offline; online, the Mac has that review; the phone made no `/api/pdfs` request. Seen while writing the check: a review whose stored scheduler state can't be read fails without a message (the card stays due, nothing is lost) — not changed here.

[Previous step](35-notebook-recovery-and-practice-layers.md) · [Next step](37-citation-navigation-and-evidence-checks.md)
