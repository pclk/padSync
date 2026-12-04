# 03 · Native notebook identity and routing

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

Four confirmed native iOS/iPadOS bugs share the same root area — how `RootView`, `NotebookScreen`, `NotebookViewController`, and `AppDatabase` bind a presented editor to a notebook's identity, lifecycle, and live section list:
1. **PS-111 (High)**: Switching notebooks via Recents updates the title while keeping the old `NotebookViewController` and `onCards` closure alive — writing new pages and ink into the **wrong notebook**.
2. **PS-112 (Medium)**: Returning to **Library** from a notebook that was opened from **Cards** dismisses the cover over `/cards` instead of navigating to `/`.
3. **PS-060 (Medium)**: Remotely deleting an open notebook leaves the editor writable, and opening a deleted notebook from a stale widget link spins forever on `"Waiting for this notebook to sync…"`.
4. **PS-061 (Medium)**: `NotebookViewController.observeSections()` omits the `data["orphaned"]` filter used by `AppDatabase.notebookSummary`, leaking orphaned source pages into the editor, Contents, and Ask AI prompts.

Fixing these before **Step 04** (storage/save failures) and **Step 06** (native-to-web sync tests) guarantees that every native write targets the right notebook and only live, non-orphaned sections.

**Cross-cutting invariants:**
- Every `EditorBox` / `NotebookViewController` instance is immutably bound to a single `notebookId`. Switching notebooks MUST tear down (`controller.stop()`) the old controller and instantiate a fresh one with fresh `onClose`, `onCards`, and `onOpenNotebook` callbacks.
- All native readers of a notebook's sections MUST share one orphan-aware, live-only query helper.

## Key Files & References

- [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) — SwiftUI host for `NotebookViewController`, `@State private var editor: EditorBox?`, `.task` observer, `NotebookCanvas`
- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — `AppModel` (`openNotebook`, `webRoute`, `openWeb`, `publishRecent`) and `RootView` (`.fullScreenCover(item: $model.openNotebook)`)
- [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) — `WKWebView` wrapper and `route: WebRoute?` navigation handling
- [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — `observeSections()` (line 253), `ReaderBar` (line 187), `ToolCircles` (line 791), `ContentsSheet` (lines 2060–2087)
- [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift) — `AppDatabase.NotebookSummary`, `notebookSummary(_:id:)`, `observeNotebook(id:)`, `lastOpenNotebookId(_:)`, `recentNotebooks(_:limit:)`
- [ios/PadSync/Notebook/ContentsSheet.swift](../../ios/PadSync/Notebook/ContentsSheet.swift) — Recents switcher, Library button, Cards button
- [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) — native section query for handwriting indexing (check orphan consistency)
- [ios/PadSyncWidget/RecentNotebooksWidget.swift](../../ios/PadSyncWidget/RecentNotebooksWidget.swift) — `padsync://notebook/<id>` deep links
- [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) — existing Swift Testing suite for `AppDatabase` queries
- [ios/PadSyncTests/SectionsTests.swift](../../ios/PadSyncTests/SectionsTests.swift) — existing Swift Testing suite for section lifecycle

---

## PS-111 · After selecting another recent notebook, adding a page writes to the prior notebook

**High · Confirmed · Native notebook navigation** — Primary: [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) (near line 41)

### Problem & Root Cause
In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) lines 274–279:
```swift
.fullScreenCover(item: $model.openNotebook) { route in
    NotebookScreen(notebookId: route.id, database: model.database, sync: model.sync, readOnly: model.isPhone,
                   onClose: { model.openNotebook = nil },
                   onCards: { model.openWeb("/cards?notebook=\(route.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? route.id)") },
                   onOpenNotebook: { model.openNotebook = NotebookRoute(id: $0) })
}
```
When the user switches from notebook A to notebook B via `ContentsSheet`'s Recents list (`onOpen` -> `onOpenNotebook(id)` -> `model.openNotebook = NotebookRoute(id: B)`), SwiftUI keeps the same `.fullScreenCover` presented and updates `NotebookScreen` in place:
1. `@State private var editor: EditorBox?` in [NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) line 19 is **never reset** when `notebookId` changes.
2. Line 41 checks `if editor == nil, next.notebook != nil`, which is false because `editor` still holds notebook A's `EditorBox` (whose `EditorContext.notebookId` is A and whose `onCards` closure captured A's `route.id`).
3. Lines 48–53 overwrite `editor.controller.notebookTitle` with B's title, so the UI displays **Beta's title** while **Alpha's controller** receives every added page, stroke, and Cards tap!
4. `.task` (line 37) has no `id: notebookId` parameter, and `NotebookCanvas` (lines 71–75) is a `UIViewControllerRepresentable` whose `updateUIViewController` is empty (`{}`), so even if `editor` were replaced, UIKit would keep displaying the old `NotebookViewController` unless `NotebookCanvas` (or `NotebookScreen`) has `.id(notebookId)`!
5. Because `.onDisappear` only fires when the entire `fullScreenCover` dismisses, switching A -> B never calls `oldEditor.controller.stop()`, leaking observers and socket callbacks from A.

### Affected Callers & Edge Cases
- **All notebook-to-notebook transitions**: Switching via `ContentsSheet` Recents (`onOpenNotebook`), tapping a `padsync://notebook/<id>` widget link while another notebook is already open (`RootView.onOpenURL` -> `model.open(notebook:)`), or `-openNotebook` launch arguments.
- **Re-selecting the currently open notebook**: If the user taps the already-open notebook in Recents, avoid tearing down and losing scroll position (check `if id != currentId` or let `AppModel.open(notebook:)` no-op when `openNotebook?.id == id`).
- **Teardown ordering**: Before replacing `editor`, call `editor?.controller.stop()` so `NotebookViewController` cancels its `observation`, `dialogueObservation`, `views.values.forEach { $0.teardown() }`, and resets `context.sync.isInking`.
- **Callback freshness**: `onClose`, `onCards`, and `onOpenNotebook` must always correspond to the active `notebookId`.

### Implementation Plan
1. In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) line 275, attach `.id(route.id)` to `NotebookScreen(...)` inside `.fullScreenCover(item: $model.openNotebook)`. This forces SwiftUI to run `.onDisappear` (calling `editor?.controller.stop()`) on the old screen and construct a completely fresh `NotebookScreen` with fresh `@State` and callbacks for the new `route.id`.
2. Also make [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) defensively self-contained (in case it is ever reused without an outer `.id`):
   - Change `.task` (line 37) to `.task(id: notebookId)`.
   - At the start of `.task(id: notebookId)`, if `editor?.controller.context.notebookId != notebookId`, call `editor?.controller.stop()`, set `editor = nil`, and reset `summary = nil`.
   - Attach `.id(notebookId)` to `NotebookCanvas(controller: editor.controller)` (line 25) so UIKit always mounts the new `NotebookViewController`.
   - Keep `editor.controller.onClose`, `onCards`, and `onOpenNotebook` synced on creation (and update if needed).
3. In `AppModel.open(notebook:)` / `onOpenNotebook`, guard `guard openNotebook?.id != id else { return }` so tapping the active notebook in Recents doesn't unnecessarily reload it.

### Verification & Regression Tests
- Add a Swift unit test in `ios/PadSyncTests/` verifying that switching `NotebookRoute` / `EditorBox` identity creates a `NotebookViewController` whose `context.notebookId` matches the new ID and stops the previous controller.
- Simulator UI regression check: Seed two notebooks (`Alpha` and `Beta`, 12 sections each). Open `Alpha`, switch to `Beta` via Recents, add a blank page and draw a stroke, switch back to `Alpha`, add a blank page. Inspect SQLite (`entity` table) and assert each new section/stroke row has the expected `notebookId`, `Contents` shows the right pages, and tapping **Cards** from `Beta` opens `/cards?notebook=<betaId>`.

---

## PS-112 · Library reopens Cards after returning from Cards to a notebook

**Medium · Confirmed · Native library navigation** — Primary: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (near line 276)

### Problem & Root Cause
In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) lines 275–277:
```swift
NotebookScreen(notebookId: route.id, database: model.database, sync: model.sync, readOnly: model.isPhone,
               onClose: { model.openNotebook = nil },
               onCards: { model.openWeb("/cards?notebook=\(route.id.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? route.id)") },
               onOpenNotebook: { model.openNotebook = NotebookRoute(id: $0) })
```
When a user taps **Cards** inside a notebook, `model.openWeb("/cards?notebook=...")` sets `openNotebook = nil` and loads `/cards?notebook=...` in the underlying `WKWebView` ([WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) lines 50–53). If the user then opens a notebook from Cards, `WKWebView` stays on `/cards?notebook=...` underneath the `fullScreenCover`.

Later, when the user explicitly selects **Library** from any native entry point:
- `ReaderBar` (`NotebookViewController.swift:187` -> `self.onClose()`)
- `ToolCircles` panel (`NotebookViewController.swift:791` -> `self.onClose()`)
- `ContentsSheet` (`NotebookViewController.swift:2075` -> `onLibrary` -> `self.onClose()`)
- `NotebookScreen` waiting/deleted screen (`NotebookScreen.swift:31` -> `"Back to the library"` -> `onClose`)

`onClose` only sets `model.openNotebook = nil`, revealing the `/cards?...` page still loaded in `WKWebView` instead of the Library (`/`).

### Affected Callers & Edge Cases
- **Preserving Library state when already on `/`**: If the user opened a notebook from the Library (`/`), `WKWebView` is already on `/`. Unconditionally reloading `Server.baseURL` on every close would reset the web Library's scroll position or active search filter. Instead, navigate to `/` when `web.url?.path != "/"` (or when `web.url?.query` is non-empty, or via a `WebRoute(path: "/", onlyIfDifferentPath: true)` / `model.openLibrary()` helper)!
- **Every native Library entry point**: Verify all four entry points above (`ReaderBar`, `ToolCircles`, `ContentsSheet`, and `NotebookScreen`'s `"Back to the library"` button) call the library-routing action.
- **Same-path reloads for explicit deep links**: Keep `openWeb("/cards?...")` (e.g. from notifications or `onCards`) able to load its route even if previously visited, since `WebRoute` uses a fresh `UUID()`.

### Implementation Plan
1. Add `func openLibrary()` on `AppModel` in [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift):
   - Sets `routedAt = .now`, `openNotebook = nil`, and `webRoute = WebRoute(path: "/", reloadIfCurrent: false)` (or unconditionally `openWeb("/")` if reloading `/` is acceptable — checking current `web.url?.path != "/"` in `WebScreen.updateUIView` when `reloadIfCurrent == false` gives the best of both worlds: zero reload when returning to Library from Library, guaranteed navigation to `/` when returning from `/cards` or `/settings`).
2. Update `RootView` line 276: change `onClose: { model.openNotebook = nil }` to `onClose: { model.openLibrary() }`.
3. In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) lines 50–53, honor `reloadIfCurrent`: if `!route.reloadIfCurrent`, skip `container.web.load(...)` only when `container.web.url` is on `Server.baseURL` with matching `path` and no query/fragment mismatch.

### Verification & Regression Tests
- Unit test `AppModel.openLibrary()` (sets `openNotebook == nil` and `webRoute?.path == "/"`).
- Simulator UI check: Open a notebook -> tap **Cards** -> reopen a notebook from Cards -> select **Library** via each native entry point (`ToolCircles` panel, `ContentsSheet`, `ReaderBar` on iPhone, and `"Back to the library"`). Confirm the Library search input and notebook list are visible and usable every time.

---

## PS-060 · Deleting an open notebook remotely leaves its native editor writable

**Medium · Confirmed · Native notebook lifecycle** — Primary: [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) (near line 39)

### Problem & Root Cause
In [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift) lines 14–28:
```swift
let notebook = try Entity.filter(key: id).fetchOne(db)
...
return NotebookSummary(notebook: notebook?.deleted == false ? notebook : nil, sections: sections, strokeCounts: counts)
```
`NotebookSummary` collapses "not yet synced" (`notebook == nil`) and "tombstoned/deleted" (`notebook?.deleted == true`) into the same `notebook == nil` state.

Then in [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) lines 39–54:
- When a notebook is **already open** (`editor != nil`) and a remote tombstone (`kind == .notebook && deleted == true`) arrives via sync, `next.notebook` becomes `nil`, `if editor == nil` is skipped, and `editor` stays mounted and **completely writable**! Because deleting a notebook on Mac tombstones the notebook row without necessarily tombstoning every child section/stroke row, the iPad user can keep drawing and adding pages inside a deleted notebook.
- When a user taps a **stale widget link** (`padsync://notebook/<id>` in [RecentNotebooksWidget.swift](../../ios/PadSyncWidget/RecentNotebooksWidget.swift)) for a deleted notebook, `editor` stays `nil` and `NotebookScreen` displays `"Waiting for this notebook to sync…"` with a spinner forever instead of reporting that the notebook was deleted.

### Affected Callers & Edge Cases
- **Transient vs. deleted**:
  - Row absent (`notebookRow == nil`): genuinely not yet synced -> keep showing `"Waiting for this notebook to sync…"`.
  - Row present with `deleted == true`: explicitly deleted -> tear down any active `editor` (`editor?.controller.stop(); editor = nil`) and show a clear deleted-notebook view (e.g. `"This notebook was deleted"` with a `"Back to the library"` button calling `onClose`).
- **Restore after deletion**: If the user restores the notebook on Mac (a newer HLC sets `deleted = false`) while the deleted screen is still showing, the active `observeNotebook` stream will emit `isDeleted == false, notebook != nil`, allowing the editor to reopen cleanly.
- **Widget refresh**: When a deletion is observed (or when `NotebookScreen` detects a deleted notebook), call `publishRecent()` (or let `AppModel` refresh recents) so the Home Screen widget drops the stale notebook entry.
- **Stale `lastOpen` metadata**: `AppDatabase.lastOpenNotebookId` ([Queries.swift](../../ios/PadSync/Store/Queries.swift) line 50) already checks `!row.deleted`, so relaunching will not reopen the deleted notebook.
- **Performance note (forward look to Step 17 / PS-088)**: Keep `NotebookSummary`'s API clean — adding `var deleted: Bool = false` (or `enum Availability { case waiting, live(Entity), deleted }`) is backward-compatible with existing tests in `StoreTests.swift` and easy to slim down in Step 17.

### Implementation Plan
1. In [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift), add `var deleted: Bool = false` (set to `notebook?.deleted == true`) to `AppDatabase.NotebookSummary`.
2. In [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift):
   - Track deleted state from `summary?.deleted == true`.
   - When `next.deleted` is `true`, immediately stop and clear the active editor: `editor?.controller.stop(); editor = nil`.
   - Render three distinct states in `body`:
     1. `summary?.deleted == true`: clear message (`"This notebook was deleted"` / subtitle explaining it was removed on another device) + `"Back to the library"` button (`onClose`).
     2. `let editor`: `NotebookCanvas(controller: editor.controller)`.
     3. Otherwise: existing `"Waiting for this notebook to sync…"` view.
3. Trigger `publishRecent()` when a deleted notebook is encountered (or via a callback / `onClose`) so the widget timeline updates.

### Verification & Regression Tests
- Add a Swift test in [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) verifying `AppDatabase.notebookSummary` distinguishes missing (`notebook == nil, deleted == false`), live (`notebook != nil, deleted == false`), and tombstoned (`notebook == nil, deleted == true`) notebooks.
- Cross-device check: Open a notebook on iPad (simulator/device) and delete it on Mac. Verify the iPad editor immediately stops accepting input, displays the deleted state, and `"Back to the library"` returns to `/`. Open the same ID via `padsync://notebook/<id>` (stale widget entry) and confirm it immediately shows the deleted state rather than spinning forever.

---

## PS-061 · The editor includes sections already moved to the orphan tray

**Medium · Confirmed · Native notebook contents** — Primary: [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (near line 253)

### Problem & Root Cause
Course source removal moves emptied source sections to the orphan tray by setting `data["orphaned"]` to a non-null value (see `src/lib/sources.ts`).
- [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift) lines 16–21 (`notebookSummary`) correctly excludes orphaned sections:
  ```swift
  .filter { $0.data["orphaned"] == nil || $0.data["orphaned"] == .null }
  ```
- [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) lines 253–265 (`observeSections`) queries SQLite directly **without** that filter:
  ```swift
  try Entity.filter(sql: "notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [id]).fetchAll(db)
  ```
Because `NotebookViewController.sections` drives the rendered page column, `ContentsSheet` (`NotebookContents.entries(sections: sections, ...)` at line 2063), and Ask AI (`AskBundle` context building), orphaned sections remain visible in the editor, appear in Contents, and get sent to AI prompts!

### Affected Callers & Edge Cases
- **All native section readers**: Audit every query on `kind = 'section'` in `ios/PadSync/`:
  - `Queries.swift:17` (`notebookSummary`) — already filters orphaned.
  - `NotebookViewController.swift:257` (`observeSections`) — **missing filter**.
  - `Handwriting.swift:111` (stale-section check for OCR) — check whether orphaned sections should be excluded from handwriting search/indexing too (see also PS-065 in Step 17; excluding orphaned sections via a shared helper or SQL check keeps search consistent).
- **Orphaned value types**: In `src/lib/sources.ts`, `orphaned` can be a timestamp, string, object, or `true` (and cleared by setting it to `null` or removing the key). Checking `data["orphaned"] != nil && data["orphaned"] != .null && data["orphaned"] != .bool(false)` (or a shared `Entity.isOrphaned: Bool` property) handles all JSON representations cleanly.
- **Restoring from orphan tray**: Because `observeSections` uses GRDB `ValueObservation`, once `orphaned` is cleared/null on a restored section, `liveSections(_:notebookId:)` automatically re-emits it in its original `order` position!

### Implementation Plan
1. Add a shared helper on `Entity` and `AppDatabase` in [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift):
   ```swift
   extension Entity {
       /// True when a course source removal moved this section to the orphan tray (src/lib/sources.ts).
       var isOrphaned: Bool {
           guard let v = data["orphaned"] else { return false }
           switch v {
           case .null, .bool(false): return false
           default: return true
           }
       }
   }

   static func liveSections(_ db: Database, notebookId: String) throws -> [Entity] {
       try Entity
           .filter(sql: "notebookId = ? AND kind = 'section' AND deleted = 0", arguments: [notebookId])
           .fetchAll(db)
           .filter { !$0.isOrphaned }
           .sorted { ($0.data["order"]?.double ?? 0) < ($1.data["order"]?.double ?? 0) }
   }
   ```
2. Call `AppDatabase.liveSections(db, notebookId: id)` in BOTH:
   - `AppDatabase.notebookSummary(_:id:)` ([Queries.swift](../../ios/PadSync/Store/Queries.swift) line 16)
   - `NotebookViewController.observeSections()` ([NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) line 257)
3. Verify `ContentsSheet` and `AskBundle` receive sections from `NotebookViewController.sections` (so fixing `observeSections()` automatically fixes page order, Contents, and Ask AI context).

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/SectionsTests.swift](../../ios/PadSyncTests/SectionsTests.swift) (and/or [ios/PadSyncTests/ContentsTests.swift](../../ios/PadSyncTests/ContentsTests.swift)):
  - Seed a notebook with 3 sections; set `data["orphaned"]` to a non-null value on section 2; assert `AppDatabase.liveSections` and `AppDatabase.notebookSummary` return only `[s1, s3]`.
  - Clear `data["orphaned"]` (both removing key and setting `.null`); assert `[s1, s2, s3]` returns in order.
- Manual/simulator check: Move a section to the orphan tray on web/course sources, confirm it disappears from the native editor column, `Contents`, and Ask AI prompt context, then restore it and confirm it reappears.

---

## Step-Wide Verification Gate

Before marking Step 03 complete, run:
1. `cd ios && xcodegen`
2. `xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
3. Verify all new tests in `StoreTests`, `SectionsTests`, and notebook-identity/routing tests pass.
4. Perform the simulator checks for PS-111 (two unmistakable notebooks, inspecting SQLite `notebookId` on new sections/strokes), PS-112 (Cards -> notebook -> Library), PS-060 (remote tombstone + stale widget link), and PS-061 (orphan/restore).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination "platform=iOS Simulator,id=<iPad Pro 11-inch (M5)>" CODE_SIGNING_ALLOWED=NO test` ✓ — 136 tests in 37 suites, including the new `ios/PadSyncTests/NotebookIdentityTests.swift` (5 tests). The step's simulator UI walkthroughs were not run yet; each item below names its pending check, and the boxes stay unchecked until they are.

- [ ] PS-111 — Fixed in code. `RootView` gives `NotebookScreen` `.id(route.id)` (a fresh screen, editor and callbacks per notebook; the old one's `onDisappear` stops its controller), and Recents goes through `AppModel.open(notebook:)`, which ignores the notebook already open. `NotebookScreen` is self-contained too: `.task(id: notebookId)` stops and drops an editor bound to another id, and `NotebookCanvas` carries `.id(controller.context.notebookId)`. Paths: `ios/PadSync/PadSyncApp.swift`, `ios/PadSync/Notebook/NotebookScreen.swift`. Test: `eachEditorIsBoundToItsOwnNotebook` ✓. **Pending:** simulator check (Alpha → Recents → Beta, add a page and a stroke, back to Alpha, inspect `entity.notebookId`; Cards from Beta opens `/cards?notebook=<beta>`).
- [ ] PS-112 — Fixed in code. `AppModel.openLibrary()` closes the notebook and routes the web view to `/` with `reloadIfCurrent: false`; `WebRoute.needsLoad(from:)` skips the load only when the web view is already on `/` with no query, so returning from the Library keeps its scroll and search. Every native Library entry point (ReaderBar, ToolCircles, ContentsSheet, "Back to the library") calls the screen's `onClose`, now `openLibrary`. Paths: `ios/PadSync/PadSyncApp.swift`, `ios/PadSync/Web/WebScreen.swift`. Test: `libraryLoadsTheRootOnlyWhenTheWebViewIsElsewhere` ✓. **Pending:** simulator check (notebook → Cards → notebook → Library from each entry point).
- [ ] PS-060 — Fixed in code. `NotebookSummary.deleted` is true when the notebook's row is present but tombstoned (missing rows still read as "waiting"). `NotebookScreen` stops and drops the editor on a deletion, shows "This notebook was deleted" with "Back to the library", reopens if a newer restore arrives (the observation keeps running), and calls `onDeleted` → `AppModel.publishRecent()` so the widget drops the entry. Paths: `ios/PadSync/Store/Queries.swift`, `ios/PadSync/Notebook/NotebookScreen.swift`, `ios/PadSync/PadSyncApp.swift`. Test: `summaryTellsMissingFromDeleted` ✓. **Pending:** cross-device check (delete on the Mac while open on the iPad simulator; stale `padsync://notebook/<id>` link).
- [ ] PS-061 — Fixed in code. `AppDatabase.liveSections(_:notebookId:)` (live, not orphaned, in order) is used by both `notebookSummary` and `NotebookViewController.observeSections()`, so the page column, Contents and Ask AI context drop orphaned pages; `Entity.isOrphaned` follows JavaScript truthiness like `src/lib/sources.ts` / `store.ts`. Handwriting search (`Handwriting.swift`) is left to PS-065 in Step 17. Paths: `ios/PadSync/Store/Queries.swift`, `ios/PadSync/Notebook/NotebookViewController.swift`. Tests: `orphanedSectionsLeaveTheEditorAndComeBackInOrder`, `orphanMarksAreTruthyAsInJavaScript` ✓. **Pending:** simulator check (orphan a page from the web, watch it leave the editor and Contents, restore it).

[Previous step](02-worker-install-and-ci-coverage.md) · [Next step](04-native-storage-and-editor-save-failures.md)
