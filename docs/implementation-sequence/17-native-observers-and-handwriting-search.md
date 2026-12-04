# 17 · Native observers and handwriting search

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step cleans up five native iOS observer, query, and handwriting-indexing defects:
1. **PS-016** fixes a `NotificationCenter` observer token leak in `StoreBridgeHandler` whenever web bridges are recreated.
2. **PS-065** ensures `HandwritingIndex.search` never returns handwriting from deleted sections and keeps `inkText` reconciled across deletion and restoration.
3. **PS-088** replaces `NotebookScreen`'s whole-notebook section-and-stroke aggregate observation with a single-row notebook metadata observation so drawing strokes no longer triggers repeated full-notebook SQLite grouping.
4. **PS-090** eliminates full-library correlated stroke-clock scans in `HandwritingIndex.stale` on foreground by adding a covering index (and/or write-dirty tracking).
5. **PS-091** reduces memory and main-actor contention in `HandwritingReader.image(of:)` by bounding OCR resolution, avoiding double 32 MiB main-actor bitmap buffers, and moving compositing/OCR work off `@MainActor`.

**Sequencing context:** Builds on Step 03 ([03 · Native notebook identity and routing](03-native-notebook-identity-and-routing.md), PS-060 notebook deletion handling in `NotebookScreen`) and Step 14 ([14 · PDF share inbox delivery](14-pdf-share-inbox-delivery.md), `StoreBridgeHandler`). Make sure PS-088 preserves PS-060's deletion/tombstone behavior in `NotebookScreen`!

**Cross-cutting invariants:**
- Measure observer SQL queries, index freshness query plans (`EXPLAIN QUERY PLAN`), and OCR memory/frame-time separately.
- Preserve Step 03's notebook identity switching (PS-111) and remote deletion handling (PS-060) when simplifying `NotebookScreen`'s observation in PS-088.
- Preserve handwriting search case-insensitivity, notebook deduplication, and recognition accuracy.

## Key Files & References

- [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — `StoreBridgeHandler` `NotificationCenter` registration and GRDB `observer` (lines 134–177).
- [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) — creates and attaches `StoreBridgeHandler` in `makeUIView` (lines 31–35).
- [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) — `.task` observing `database.observeNotebook(id: notebookId)` (lines 37–57).
- [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift) — `NotebookSummary`, `notebookSummary(_:id:)`, `observeNotebook(id:)` (lines 6–36).
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) — GRDB `migrator` (`v1`–`v4` indexes and `inkText` table, lines 47–98).
- [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) — `HandwritingReader.image(of:)` (lines 29–48), `HandwritingIndex.pass()` (lines 88–102), `stale(_:)` (lines 105–114), `search(_:query:)` (lines 117–133).
- [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift) — existing `StoreBridge` tests.
- [ios/PadSyncTests/NativeExtrasTests.swift](../../ios/PadSyncTests/NativeExtrasTests.swift) — existing `HandwritingIndexTests` (lines 47–95).
- [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) — existing `AppDatabase` and `notebookSummary` tests.

## PS-016 · Web bridge observer registrations accumulate

**Low · Confirmed · Native lifecycle** — Primary: [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) (near line 146)

### Problem & Root Cause
In [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L146-L148):
```swift
NotificationCenter.default.addObserver(forName: Inbox.waiting, object: nil, queue: .main) { [weak self] _ in
    MainActor.assumeIsolated { _ = self?.web?.evaluateJavaScript(StoreBridge.inboxScript) }
}
```
The block-based `addObserver(forName:object:queue:using:)` API returns an opaque `NSObjectProtocol` token that **must** be explicitly removed via `removeObserver(_:)`. Discarding the token leaves the closure registered in `NotificationCenter.default` for the lifetime of the process even after `StoreBridgeHandler` is deallocated. Repeatedly recreating `WebScreen` / `StoreBridgeHandler` accumulates dead observer blocks.

### Affected Callers & Edge Cases
- **Swift 6 `@MainActor` `deinit` safety**: `StoreBridgeHandler` is `@MainActor`. Store `nonisolated(unsafe) private var inboxToken: NSObjectProtocol?` and `private let notificationCenter: NotificationCenter` (defaulting to `.default`), and unregister inside `deinit` (`if let inboxToken { notificationCenter.removeObserver(inboxToken) }`). `NotificationCenter.removeObserver(_:)` is thread-safe.
- **Explicit teardown**: Also provide a `func teardown()` method that removes `inboxToken` (setting it to `nil`), cancels `observer` (`AnyDatabaseCancellable`), and clears `web = nil`. Call `teardown()` in `WebScreen.dismantleUIView` (and remove the script message handler `padsyncStore` from `userContentController` so `WKUserContentController` does not retain `StoreBridgeHandler`!).
- **Wait—check `WKUserContentController` retention!**: In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift#L31-L32), `scripts.addScriptMessageHandler(store, contentWorld: .page, name: StoreBridge.handlerName)` **strongly retains** `store` until `removeScriptMessageHandler(forName:contentWorld:)` is called (or the `WKWebView` is deallocated). Calling `store.teardown()` and `removeScriptMessageHandler` in `dismantleUIView` guarantees prompt deallocation and observer cleanup.

### Implementation Plan
1. In [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L135-L153):
   - Add `private let notificationCenter: NotificationCenter` (default `.default`) to `StoreBridgeHandler.init`.
   - Store `nonisolated(unsafe) private var inboxToken: NSObjectProtocol?` from `notificationCenter.addObserver(...)`.
   - Add `func teardown()` that removes `inboxToken`, sets `inboxToken = nil`, cancels `observer`, and sets `observer = nil`.
   - Add `deinit` that calls `if let inboxToken { notificationCenter.removeObserver(inboxToken) }`.
2. In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift):
   - Store a reference to `StoreBridgeHandler` on `Coordinator` (or `WebContainer`) and implement `static func dismantleUIView(_ container: WebContainer, coordinator: Coordinator)` to call `store.teardown()` and `container.web.configuration.userContentController.removeScriptMessageHandler(forName: StoreBridge.handlerName, contentWorld: .page)`.

### Verification & Regression Tests
- Add a test in [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift):
  - Use a dedicated `NotificationCenter()` instance and an injectable callback or spy `WKWebView` hook; create and destroy (release) N `StoreBridgeHandler` instances (and also test explicit `teardown()`).
  - Post `Inbox.waiting` on that `NotificationCenter` and assert **0** callbacks fire for destroyed/torn-down handlers while **1** callback fires for a live handler.

---

## PS-065 · Search can return handwriting from a deleted page

**Low · Confirmed · Native handwriting search** — Primary: [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) (near line 104)

### Problem & Root Cause
In [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L117-L125):
```sql
SELECT t.notebookId, t.sectionId, t.text FROM inkText t
JOIN entity n ON n.id = t.notebookId AND n.kind = 'notebook' AND n.deleted = 0
WHERE instr(lower(t.text), lower(?)) > 0
```
`search(_:query:)` joins live notebooks (`n.deleted = 0`) but never checks whether the section `t.sectionId` is still live (`deleted = 0`). Meanwhile, `stale(_:)` (line 111) only inspects live sections (`WHERE s.kind = 'section' AND s.deleted = 0`), so deleting a section leaves its row in `inkText` forever and search continues returning hits from the deleted page.

### Affected Callers & Edge Cases
- **Immediate consistency on delete and restore**: Joining `entity s ON s.id = t.sectionId AND s.kind = 'section' AND s.deleted = 0` inside `search(_:query:)` immediately hides hits from deleted sections even before `HandwritingIndex.update()` runs—and if the section is restored (`deleted = 0`), the hit immediately returns (or is reindexed on the next `update()` if pruned).
- **Orphaned sections**: Also check whether sections with `data.orphaned` (course orphan tray, see Step 03 PS-061) should be excluded or only `s.deleted = 0`—at minimum `s.deleted = 0` is mandatory, and `json_extract` or matching `NotebookSummary`'s orphan filter keeps search aligned with visible pages.
- **Reconciling stale `inkText` rows**: In `HandwritingIndex.pass()` (lines 88–102), prune `inkText` entries whose section is deleted or gone (`DELETE FROM inkText WHERE NOT EXISTS (SELECT 1 FROM entity s WHERE s.id = inkText.sectionId AND s.kind = 'section' AND s.deleted = 0)`). If a deleted section is later restored, `stale(_:)` sees `t.stamp IS NULL` and re-indexes it automatically.
- **Note on `HandwritingIndex.text(_:sectionIds:)`**: Callers pass explicit live section IDs, so pruning deleted sections also keeps `inkText` storage tidy.

### Implementation Plan
1. In [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L120-L124):
   - Update `HandwritingIndex.search(_:query:)` SQL to join live sections:
     ```sql
     SELECT t.notebookId, t.sectionId, t.text FROM inkText t
     JOIN entity n ON n.id = t.notebookId AND n.kind = 'notebook' AND n.deleted = 0
     JOIN entity s ON s.id = t.sectionId AND s.kind = 'section' AND s.deleted = 0
     WHERE instr(lower(t.text), lower(?)) > 0
     ```
2. Add `nonisolated static func pruneDeleted(_ db: Database) throws` executing:
   ```sql
   DELETE FROM inkText
   WHERE NOT EXISTS (
       SELECT 1 FROM entity s WHERE s.id = inkText.sectionId AND s.kind = 'section' AND s.deleted = 0
   )
   ```
   and call it at the start of `HandwritingIndex.pass()` (line 93).

### Verification & Regression Tests
- Expand `HandwritingIndexTests` in [ios/PadSyncTests/NativeExtrasTests.swift](../../ios/PadSyncTests/NativeExtrasTests.swift):
  - Index a unique phrase (`"eigenvalue"`) in section `s1` of notebook `nb`. Assert `search` returns `s1`.
  - Soft-delete `s1` (`deleted = true`). Assert `search` immediately returns empty (even before `pruneDeleted`).
  - Run `pruneDeleted`, verify the `inkText` row is removed, then restore `s1` (`deleted = false`). Assert `stale(_:)` now includes `s1` as a reindex candidate, and after re-inserting `inkText` (or restoring before prune), `search` returns `s1` again.

---

## PS-088 · The editor observes whole-notebook section and stroke summaries for notebook metadata

**Medium · Confirmed · Native notebook performance** — Primary: [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) (near line 39)

### Problem & Root Cause
In [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift#L39-L54), `NotebookScreen` observes `database.observeNotebook(id: notebookId)`, which executes `AppDatabase.notebookSummary(_:id:)` ([ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift#L14-L28)). That query:
1. Fetches the notebook entity.
2. Fetches, decodes, filters, and sorts **every section** in the notebook.
3. Runs `SELECT parentId, count(*) AS n FROM entity WHERE notebookId = ? AND kind = 'stroke' AND deleted = 0 GROUP BY parentId` (which builds a temporary B-tree).

Yet `NotebookScreen` **never reads `sections` or `strokeCounts`**—it only checks whether the notebook exists (or was deleted, per Step 03 PS-060) and passes `title` and `notebook.data["reading"]` to `editor.controller`! Because GRDB's `ValueObservation` tracks the `entity` table regions queried by `notebookSummary`, **every single stroke drawn** re-runs the full summary query (4.067 ms median vs **0.009 ms** for a single-row notebook lookup on a 50-section / 10,000-stroke notebook—a ~450× regression!).

### Affected Callers & Edge Cases
- **Step 03 compatibility (PS-111 & PS-060)**:
  - Ensure `NotebookScreen` still reacts immediately to notebook title edits, reading-mode changes, and remote deletion (tombstone `deleted == true` or missing row).
  - Ensure `.task(id: notebookId)` (from Step 03 PS-111) restarts the observation cleanly when switching notebooks.
- **Other callers of `notebookSummary`**: `SectionsTests.swift` and `StoreTests.swift` call `AppDatabase.notebookSummary` directly. Keep `notebookSummary` intact for tests and any actual summary consumers; add a focused metadata query/observation for `NotebookScreen`.
- **GRDB row-level tracking**: `ValueObservation.tracking { db in try Entity.filter(key: id).fetchOne(db) }` (or a small `NotebookMeta: Equatable, Sendable` struct fetched by primary key `id`) tracks **only the row with primary key `id`**, so writing strokes or sections in the same notebook does not even fire the observation callback!

### Implementation Plan
1. In [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift):
   - Add a lightweight query and observation:
     ```swift
     static func notebookRow(_ db: Database, id: String) throws -> Entity? {
         try Entity.filter(key: id).fetchOne(db)
     }

     func observeNotebookRow(id: String) -> AsyncValueObservation<Entity?> {
         ValueObservation
             .tracking { db in try Self.notebookRow(db, id: id) }
             .removeDuplicates()
             .values(in: writer)
     }
     ```
     (Returning the raw `Entity?`—or a `NotebookMeta` struct with `exists`, `deleted`, `title`, `reading`—lets `NotebookScreen` distinguish "not yet synced" `nil` from "deleted tombstone" `deleted == true` for Step 03 PS-060.)
2. In [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift#L18-L55):
   - Replace `@State private var summary: AppDatabase.NotebookSummary?` and `database.observeNotebook(id: notebookId)` with `database.observeNotebookRow(id: notebookId)`.
   - Keep `title` (`row.data["title"]?.string ?? "Untitled notebook"`), `reading` (`row.data["reading"]`), and deletion handling identical.

### Verification & Regression Tests
- Add a test in [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift):
  - Seed a notebook with sections and strokes, start `observeNotebookRow(id: "nb")`, and attach a SQL trace counter (GRDB `Configuration.prepareDatabase { $0.trace { ... } }`).
  - Insert 20 strokes into a section of `"nb"` -> assert `observeNotebookRow` emits **0** additional values and executes **0** `GROUP BY` / section queries!
  - Update the notebook's `title` -> assert `observeNotebookRow` emits the updated title.
  - Soft-delete the notebook -> assert `observeNotebookRow` emits the tombstone (`deleted == true`).

---

## PS-090 · Index freshness checks recompute stroke clocks across the library on foreground

**Medium · Confirmed · Native handwriting indexing** — Primary: [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) (near line 109)

### Problem & Root Cause
In [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L105-L114), `HandwritingIndex.stale(_ db:)` runs on every foreground (`PadSyncApp.swift` line 197) and notebook close:
```sql
SELECT * FROM (
    SELECT s.id, s.notebookId, t.stamp AS done,
           coalesce((SELECT max(e.hlc) FROM entity e WHERE e.parentId = s.id AND e.kind = 'stroke'), '') AS newest
    FROM entity s LEFT JOIN inkText t ON t.sectionId = s.id
    WHERE s.kind = 'section' AND s.deleted = 0
) WHERE done IS NULL OR done != newest
```
The existing `entity_parent` index ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift#L62)) is on `(parentId, kind, deleted)`—it does **not** include `hlc`. For every live section in the library, SQLite executes a correlated subquery that must fetch table rows to compute `max(e.hlc)`. On 500 sections and 100,000 strokes, this took **50.85 ms** median even when zero pages changed.

### Affected Callers & Edge Cases
- **Covering index win**: Adding a covering index `entity_parent_kind_hlc` on `entity (parentId, kind, hlc)` (via GRDB migration `v5`) allows SQLite to answer `SELECT max(e.hlc) FROM entity e WHERE e.parentId = s.id AND e.kind = 'stroke'` with a single B-tree seek to the rightmost index entry—zero table row lookups! In the M5 Pro SQLite rerun across 500 sections / 100,000 strokes, median query time dropped from **50.85 ms → 1.78 ms** (28.5× faster) with identical results for both new and erased strokes.
- **Note on erased strokes**: Notice `stale(_:)` intentionally omits `AND e.deleted = 0` in the `max(e.hlc)` subquery because erasing a stroke stamps a newer `hlc` on the tombstoned row, which must trigger re-OCR so the erased word disappears from `inkText`! Therefore the covering index MUST be `(parentId, kind, hlc)` (without `deleted` in the way of `hlc`).
- **Optional dirty-section fast path**: You can keep `stale(_:)` fast with the covering index AND optionally avoid running `stale(_:)` at all on foreground if no stroke/section writes occurred since the last completed pass (tracking a generation counter in `AppDatabase` or `HandwritingIndex`). Ensure cold launch always runs at least one pass to catch anything missed before termination.
- **Query plan verification**: Check `EXPLAIN QUERY PLAN` in a unit test to assert SQLite uses `COVERING INDEX entity_parent_kind_hlc` for the correlated `max(e.hlc)` lookup.

### Implementation Plan
1. In [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift#L94-L98):
   - Register migration `"v5"` creating index `"entity_parent_kind_hlc"` on `"entity"` with columns `["parentId", "kind", "hlc"]`.
2. Verify `HandwritingIndex.stale(_:)` in [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L105-L114) uses `entity_parent_kind_hlc` via `EXPLAIN QUERY PLAN`.
3. Optionally, add a dirty flag / write counter check so repeated foregrounds with zero `stroke`/`section` mutations since the last completed pass return immediately without even running SQL.

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/NativeExtrasTests.swift](../../ios/PadSyncTests/NativeExtrasTests.swift):
  - Assert `EXPLAIN QUERY PLAN` for `HandwritingIndex.stale` mentions `COVERING INDEX entity_parent_kind_hlc`.
  - Seed 500 sections with strokes, index them, edit 1 stroke (and separately erase 1 stroke), and verify `stale(_:)` returns the exact single affected section ID and matching `max(hlc)`.

---

## PS-091 · Handwriting OCR prepares two page-sized images on the main actor

**Medium · Confirmed · Native OCR preparation** — Primary: [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) (near line 36)

### Problem & Root Cause
In [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L29-L48), `HandwritingReader.image(of drawing:)` is annotated `@MainActor` and executes two consecutive full-page bitmap allocations synchronously on the main actor:
1. `drawing.image(from: bounds, scale: scale)` at up to **8 million pixels** (4 B/px ≈ **32 MiB** RGBA).
2. `UIGraphicsImageRenderer(size: size, format: format).image { ... }` allocating a **second 8 million pixel (32 MiB)** opaque bitmap just to paint a white background behind `ink` before extracting `.cgImage`.

Peak transient memory reaches ~64 MiB per page while blocking the UI executor during foreground indexing of stale pages.

### Affected Callers & Edge Cases
- **Light-mode ink color**: PencilKit adapts black ink to white in dark mode; `UITraitCollection(userInterfaceStyle: .light).performAsCurrent` ensures black ink stays dark against the white OCR background.
- **Reducing pixel budget without hurting OCR accuracy**: Vision `RecognizeTextRequest` (`.accurate`) reads handwriting reliably at ~1.25–1.5× scale capped at ~2.5–4 million pixels (versus 2× / 8 MP). Make the cap a named constant (e.g., `static let maxOCRScale: CGFloat = 1.5`, `static let maxOCRPixels: CGFloat = 3_000_000`) and verify recognition accuracy on handwritten test fixtures!
- **Eliminating main-actor compositing & cutting buffer size**:
  - Render `PKDrawing` to a `UIImage` (minimal step), then immediately hop off `@MainActor` into a background `Task.detached(priority: .utility)` + `autoreleasepool` to composite onto a **single-channel 8-bit grayscale `CGContext`** (`CGColorSpaceCreateDeviceGray()`, 1 byte/pixel instead of 4 bytes/pixel — 75% smaller!) filled with white, and release the `UIImage` before calling `RecognizeTextRequest.perform(on: cgImage)`.
  - Even better: check if `drawing.image(from: bounds, scale: scale)` itself can run safely off `@MainActor` inside `UITraitCollection(userInterfaceStyle: .light).performAsCurrent` (which uses thread-local trait storage on iOS 17+); if tested safe on simulator/device, the entire `image(of:)` pipeline runs off `@MainActor` with **zero** main-thread work!
- **Task priority & yielding**: In `HandwritingIndex.pass()` (line 94), run the loop in a `.utility` background task and `await Task.yield()` between sections so indexing never starves interactive UI or sync.

### Implementation Plan
1. In [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift#L27-L48):
   - Add pure testable helper `static func ocrScale(for bounds: CGRect, maxScale: CGFloat = 1.5, maxPixels: CGFloat = 3_000_000) -> CGFloat`.
   - Move white-background compositing off `@MainActor` into a `CGContext` with `CGColorSpaceCreateDeviceGray()` (8 bits per component, `bitmapInfo: CGImageAlphaInfo.none.rawValue`), filling white and drawing the `PKDrawing` image inside an `autoreleasepool`, returning the grayscale `CGImage`.
   - If `PKDrawing.image(from:scale:)` is verified safe off-main-actor with `UITraitCollection.performAsCurrent`, remove `@MainActor` from `image(of:)` entirely; otherwise keep only the `drawing.image(from:scale:)` call on `@MainActor` and do the `CGContext` composite + Vision `RecognizeTextRequest` off `@MainActor`.
2. In `HandwritingIndex.pass()` (lines 88–102): run the per-section `drawing` load + `read` + `INSERT OR REPLACE INTO inkText` loop at `.utility` priority off `@MainActor`.

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/NativeExtrasTests.swift](../../ios/PadSyncTests/NativeExtrasTests.swift):
  - Test `HandwritingReader.ocrScale(for:)` bounds very large drawings (e.g., `2000 × 6000` pt) to `<= maxOCRPixels` and small drawings to `<= maxOCRScale`.
  - Test `HandwritingReader.image(of:)` produces a valid non-nil grayscale (1 byte/pixel) `CGImage` within the pixel budget for a synthetic `PKDrawing`, and returns `nil` for an empty `PKDrawing`.
  - Verify `HandwritingReader.read(_:)` still recognizes clear handwritten text accurately at the bounded resolution.

## Step-Wide Verification Gate

Before marking Step 17 complete, run:
```bash
xcodebuild test -project ios/padSync.xcodeproj -scheme padSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' \
  -only-testing:PadSyncTests/StoreBridgeTests \
  -only-testing:PadSyncTests/NativeExtrasTests \
  -only-testing:PadSyncTests/StoreTests
```

## Handoff

Verification run (2026-12-04): `cd ios && xcodegen && xcodebuild test -project PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M5)' CODE_SIGNING_ALLOWED=NO` ✓ — 187 tests in 53 suites (the whole native suite, which includes `StoreBridgeTests`, `NativeExtrasTests` and `StoreTests`), 3.9 s.

- [x] PS-016 — Fixed. `StoreBridgeHandler` (`ios/PadSync/Web/StoreBridge.swift`) keeps the `Inbox.waiting` token and its `NotificationCenter` (injectable, default `.default`), removes it in `teardown()` (which also cancels the store observation and drops the web view) and in `deinit`. `WebScreen` (`ios/PadSync/Web/WebScreen.swift`) keeps the handler on its `Coordinator`, and `dismantleUIView` tears it down and removes the `padsyncStore` and `padsync` script message handlers, so the content controller no longer keeps it alive. Test `StoreBridgeHandlerTests.inboxRegistrationsGoWithTheirHandler`: on a private center, 5 released handlers and 1 torn-down handler get 0 callbacks, the live one exactly 1 (the callback is captured by the block itself, so a leaked registration would fire) ✓.
- [x] PS-065 — Fixed. `HandwritingIndex.search` (`ios/PadSync/Notebook/Handwriting.swift`) joins live sections and skips sections in the orphan tray (`Entity.isOrphaned`, as `liveSections` shows pages); `pruneDeleted` drops `inkText` rows of deleted or missing sections at the start of every pass, so a restored section has no stamp and `stale` reads it again. Tests: a deleted page stops matching at once, is pruned, is stale again when restored and then matches; an orphaned page isn't a hit while another page of the notebook is ✓.
- [x] PS-088 — Fixed. `AppDatabase.notebookMeta` / `observeNotebookMeta` (`ios/PadSync/Store/Queries.swift`) read the notebook's row by key only (`NotebookMeta`: live notebook or nil, `deleted`, `title`); `NotebookScreen` uses it instead of `observeNotebook`, with the same deletion handling (PS-060) and `.task(id: notebookId)` restart (PS-111). `notebookSummary`/`observeNotebook` stay for their other users. Test `NotebookMetaTests.inkDoesNotWakeTheEditorsNotebookObservation` (SQL traced): 20 strokes emit nothing and run none of the summary's section or `GROUP BY parentId` queries; the rename (with reading) is the next value; the tombstone emits `deleted == true` with no notebook ✓.
- [x] PS-090 — Fixed. Migration `v5` (`ios/PadSync/Store/AppDatabase.swift`) adds `entity_parent_kind_hlc (parentId, kind, hlc)`. Test: `EXPLAIN QUERY PLAN` for the `max(hlc)` lookup and for `stale`'s correlated subquery uses `COVERING INDEX entity_parent_kind_hlc`; with 500 indexed sections, editing a stroke on one and erasing a stroke on another makes exactly those two stale with their new stamps ✓. Measured with the `sqlite3` CLI on the same schema, 500 sections / 100,000 strokes, nothing stale (M-series Mac): 26 ms per `stale` run before, 0.35 ms after (median of 3). The optional dirty-counter fast path was not added: at 0.35 ms a foreground check isn't worth a second source of truth.
- [x] PS-091 — Fixed. `HandwritingReader.image(of:)` is no longer `@MainActor`: it renders the ink in light mode at `ocrScale(for:)` (≤ 1.5×, ≤ 3 M pixels; was 2× / 8 M) inside an `autoreleasepool` and composites it onto an 8-bit grey `CGContext` filled white, so the colour bitmap is let go before Vision runs and the second page-sized RGBA buffer is gone (worst case ~12 MB colour + 3 MB grey, was ~32 + 32 MB). `read` is nonisolated, and `HandwritingIndex.update` runs each pass in a `.utility` task off the main actor (`pass(_:)`), yielding between sections. Tests: `ocrScale` caps a 2000×6000 pt drawing at 3 M pixels and small drawings at 1.5×; the image of a 5000 pt tall drawing is 8-bit monochrome within budget with ink and white paper; an empty drawing gives nil; block capitals still read "HELLO" on the main actor and from a detached utility task ✓. Recognition was checked on synthetic simulator fixtures; real handwriting on a device is worth a look during Step 31's hardware profiling.

[Previous step](16-native-rendering-and-snapshot-recovery.md) · [Next step](18-markdown-and-epub-fidelity.md)
