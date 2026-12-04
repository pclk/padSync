# 04 · Native storage and editor save failures

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

All three issues in this step are **High-severity silent data-loss bugs** in the native iPadOS app's persistence layer:
1. **PS-051**: When `AppDatabase.openShared()` fails at launch (disk full, corrupt SQLite file, permission issue), `AppModel.init()` silently falls back to `AppDatabase.inMemory()` and hands it to the normal writable editor and `SyncEngine` — silently losing every offline edit on process exit.
2. **PS-039**: `SectionView.canvasViewDrawingDidChange(_:)` updates `idsByKey`, `transforms`, `colors`, `erased`, and `liveWatcher.ink?.saved(drawn)` **before** `context.database.save(writes)` commits. When a write throws, the failed stroke is already marked as tracked, so subsequent callbacks never retry it — visible ink disappears on reopen and never syncs.
3. **PS-049**: `SectionView.editText(_:)` removes the `TextBoxEditor` from the superview and clears `self.editor = nil` **before** calling `finishEdit` -> `write(next)`. When `context.database.save([box])` throws, `write` swallows the error with `try?` and calls `layoutTextboxes()` with the old stored text, permanently discarding the user's typed draft.

This step builds on **Step 03** (which made notebook identity and routing reliable) and provides the durability/failure-injection foundation needed by **Step 06** (native-to-web sync tests) and **Step 30** (`FT-004` persistence fault injection).

**Cross-cutting invariants:**
- **Commit-before-bookkeeping**: Never advance in-memory tracking (`idsByKey`, `transforms`, `colors`, `erased`), emit live-saved notifications, log `PadEvent`s, or dismiss user drafts until `AppDatabase.save(_:)` returns without throwing.
- **No silent ephemeral writes**: If durable SQLite cannot be opened, the user must see an explicit storage failure state and must never be led to believe edits are safely saved to disk.

## Key Files & References

- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — `AppModel.init()` (lines 57–75), `RootView` (lines 265–285)
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) — `openShared()` (lines 29–35), `inMemory()` (lines 37–39), `save(_:)` (lines 118–128)
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) — `canvasViewDrawingDidChange(_:)` (lines 479–560), `editText(_:)` / `finishEdit(_:text:)` / `write(_:)` (lines 801–857)
- [ios/PadSync/Notebook/TextBoxes.swift](../../ios/PadSync/Notebook/TextBoxes.swift) — `TextBoxEditor`, `TextBoxes.edited(_:text:)`, `TextBoxView`
- [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) — `readOnly` propagation and status overlays
- [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — `EditorContext` and `SectionView` hosting
- [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) — `AppDatabase` persistence tests
- [ios/PadSyncTests/TextBoxTests.swift](../../ios/PadSyncTests/TextBoxTests.swift) — existing textbox unit tests
- [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift) — existing ink diff/merge tests

---

## PS-051 · Opening the database can silently fall back to editable temporary storage

**High · Confirmed · Native persistence** — Primary: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (near line 62)

### Problem & Root Cause
In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) lines 57–64:
```swift
init() {
    do {
        database = try AppDatabase.openShared()
    } catch {
        // A store that can't open (disk full, corrupt file) shouldn't keep the web screens from working.
        database = try! AppDatabase.inMemory()
    }
    sync = SyncEngine(db: database)
```
When `AppDatabase.openShared()` throws (e.g. disk full, corrupted `padsync.sqlite`, failed migration, or file-protection error):
1. `AppModel` silently substitutes `AppDatabase.inMemory()`, sets no error flag, and shows no warning anywhere in the UI.
2. `SyncEngine` starts against the empty in-memory DB (with a newly minted device ID and cursor `0`), and `NotebookScreen` opens in normal writable mode (`readOnly: model.isPhone`).
3. Any offline edits made during this session appear saved in memory and vanish permanently when the app terminates.

### Affected Callers & Edge Cases
- **Web screens vs. native editor**: The comment notes web screens shouldn't crash when SQLite fails to open. Keeping a fallback in-memory DB solely so `WebScreen` can render while **explicitly blocking/restricting native editing and pausing/guarding sync** preserves web access without risking silent data loss.
- **Retry / recovery**: If the failure was transient (e.g. disk was full and the user freed space), a **Retry** button on the storage-error banner/screen should re-attempt `AppDatabase.openShared()` and re-initialize `database` + `sync` cleanly (or guide the user to restart after recovery).
- **Testability**: `AppModel.init()` currently calls `AppDatabase.openShared()` directly with no injection point. Adding an `openDatabase: () throws -> AppDatabase = AppDatabase.openShared` parameter lets Swift unit tests inject an open failure deterministically without corrupting real files.
- **StoreBridge writes**: Remember [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) also writes to `model.database` from the web view; if `storageError != nil`, native writes from the web bridge should either fail with a clear error or be blocked so the web library doesn't silently write into an ephemeral DB either.

### Implementation Plan
1. On `AppModel` ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift)):
   - Add `private(set) var storageError: String?` (and `var isStorageDurable: Bool { storageError == nil }`).
   - Accept an injectable `openDatabase: () throws -> AppDatabase = AppDatabase.openShared` parameter in `init`.
   - When `openDatabase()` throws:
     - Store a user-readable error summary (including `error.localizedDescription`) in `storageError`.
     - Do **not** call `sync.start()` or `updateSocket()` against the ephemeral fallback DB (keep `sync` stopped and `socket.active = false`), and do **not** auto-resume a notebook (`resumeNotebook`).
   - Add `func retryOpenDatabase() -> Bool` that retries `openDatabase()` and, if it succeeds, swaps in the durable store (or updates state cleanly) and clears `storageError`.
2. In `RootView` ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) lines 265–285):
   - When `model.storageError != nil`:
     - Show a prominent, non-dismissible storage-failure banner/overlay explaining that local storage could not be opened and editing is disabled to prevent data loss, with the error details and a **Retry** button.
     - Pass `readOnly: model.isPhone || !model.isStorageDurable` to `NotebookScreen` (or prevent opening writable notebooks while `!model.isStorageDurable`).
3. Ensure `StoreBridge` refuses writes (returning an explicit error) when storage is non-durable, rather than writing to ephemeral RAM.

### Verification & Regression Tests
- Add a Swift unit test in [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) (or a new `StorageRecoveryTests.swift`) that instantiates `AppModel(openDatabase: { throw TestError.diskFull })` and asserts:
  - `model.isStorageDurable == false` and `model.storageError != nil`.
  - Editing is restricted (`readOnly` enforced) and sync is not started against the ephemeral DB.
  - After restoring the opener to return a durable temporary `DatabasePool` and calling `retryOpenDatabase()`, `isStorageDurable == true`, `storageError == nil`, and a subsequent write survives closing and reopening that SQLite file.
- Simulator check: Inject an open failure offline, verify the explicit restriction/banner appears and prevents silent ephemeral edits, then recover and relaunch to confirm durability.

---

## PS-039 · A failed write leaves new strokes marked as already tracked

**High · Confirmed · Native ink** — Primary: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (near line 489)

### Problem & Root Cause
In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) lines 479–560 (`canvasViewDrawingDidChange(_:)`):
- Lines 489–541 iterate `canvasView.drawing.strokes`, mint new entity IDs, detect moves/recolors/erases, and **immediately mutate instance state before saving**:
  - `transforms[id] = stroke.transform` (lines 509, 518, 526, 537)
  - `colors[id] = stroke.ink.color.hex` (lines 510, 519, 527, 538)
  - `erased[key] = ...` / `erased.removeValue(forKey: key)` (lines 497, 511, 536)
  - `idsByKey = nextKeys` (line 541)
- Line 543 calls `liveWatcher.ink?.saved(drawn)` **before** saving.
- Only on line 547 does `try context.database.save(writes)` run.
- When `save(writes)` throws, lines 558–560 catch and ignore the error with the **incorrect** comment:
  ```swift
  } catch {
      // The canvas keeps the ink; the next change retries the whole diff from what's stored.
  }
  ```
Because `idsByKey`, `transforms`, `colors`, and `erased` were already mutated to match the canvas, the next `canvasViewDrawingDidChange` (e.g. drawing a second stroke) sees the first stroke's key already in `idsByKey` with matching `transforms`/`colors`, so it **never writes the first stroke**! The first stroke stays visible on `PKCanvasView` until the section reloads or the app restarts, then vanishes forever and never syncs to the Mac.

### Affected Callers & Edge Cases
- **All four mutation kinds must survive a failed save**:
  1. Newly drawn stroke (not in `idsByKey`, not in `erased`).
  2. Erased stroke (in `unmatched` -> `e.deleted = true`).
  3. Restored stroke (undo of an erase, in `erased`).
  4. Lasso-moved or recolored stroke (same `StrokeCodec.Key`, changed `transform` or `ink.color.hex`).
- **Stable entity IDs across retries**: If a new stroke fails to save and is retried on the next callback (or via an explicit retry trigger), reusing the same pre-assigned entity ID for that `StrokeCodec.Key` (stored in a `pendingIds: [StrokeCodec.Key: String]` map cleared on commit) ensures the retry is idempotent and matches any live-ink reference.
- **Standalone retry without needing a second stroke**: If the user draws a final stroke, its save fails, and they don't draw another stroke, `SectionView` should also expose a retry path (e.g. an explicit `retryPendingInkSave()` triggered by a save-error banner/toast or automatic retry on `canvasViewDidEndUsingTool` / next foreground) rather than waiting solely for another stroke.
- **Live-ink notification**: Only call `liveWatcher.ink?.saved(drawn)` **after** `context.database.save(writes)` succeeds, so the Mac doesn't drop its live preview for a stroke that never persisted.
- **Testability**: Extract the pure diff/commit state transition (or inject a `saveEntities: ([Entity]) throws -> [Entity]` closure / test double on `SectionView` or a dedicated `StrokeTracker` value type) so unit tests can inject a single write failure on stroke 1, succeed on stroke 2, and assert **both** stroke IDs are committed to SQLite!

### Implementation Plan
1. Refactor the canvas-diff tracking state in [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (lines 460–560) — ideally into a small, testable struct (e.g. `StrokeDiffState` holding `idsByKey`, `transforms`, `colors`, `erased`, `entities`, `known`, and `pendingIds`):
   - Compute `nextKeys`, `nextTransforms`, `nextColors`, `nextErased`, `writes`, `drawn`, and `edited` into **local copies** without mutating `self`'s committed tracking state.
   - For newly seen strokes, reuse `pendingIds[key]` if present, otherwise mint `newId()` and record it in `pendingIds[key]`.
   - Call `let saved = try context.database.save(writes)`.
   - **Only on success**: commit `idsByKey = nextKeys`, `transforms = nextTransforms`, `colors = nextColors`, `erased = nextErased`, clear committed keys from `pendingIds`, update `entities`/`known`, call `liveWatcher.ink?.saved(drawn)`, and call `context.sync.requestEditSync()` / `requestSync()`.
   - **On `catch`**: leave `idsByKey`, `transforms`, `colors`, `erased`, `entities`, and `known` untouched (keeping only `pendingIds` for stable retry IDs), mark `hasUnsavedInk = true`, and surface a visible save-failure indicator with a retry action.
2. On the next `canvasViewDrawingDidChange` (or explicit retry), recomputing the diff against the unchanged committed state will naturally include **both** the previously failed stroke (with its preserved ID) and any new stroke in `writes`!

### Verification & Regression Tests
- Add unit tests in `ios/PadSyncTests/` (e.g. [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift) or a new `StrokeTrackingTests.swift`):
  - Inject a failing write on stroke A -> assert `idsByKey` does NOT mark A as committed and `entities` does not contain A.
  - Restore writes and add stroke B -> assert the next commit writes **both** A (preserving its original ID) and B to SQLite.
  - Repeat for a failed erase and a failed lasso transform/recolor -> verify the next save retries and commits them.
- Cross-device check: Inject one write failure, draw stroke A, restore storage, draw stroke B, and verify both stroke IDs exist in SQLite on iPad and sync to the Mac web client.

---

## PS-049 · A failed textbox save discards the edited draft

**High · Confirmed · Native text editing** — Primary: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (near line 845)

### Problem & Root Cause
In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) lines 801–857:
```swift
editor.onDone = { [weak self, weak editor] text in
    guard let self, let editor else { return }
    editor.removeFromSuperview()
    self.editor = nil
    self.finishEdit(box.id, text: text)
}
```
And in `finishEdit(_:text:)` (lines 819–829) and `write(_:)` (lines 845–851):
```swift
private func finishEdit(_ id: String, text: String) {
    guard let box = textboxes.first(where: { $0.id == id }) else { return layoutTextboxes() }
    let next = TextBoxes.edited(box, text: text)
    if next.deleted || next.data != box.data {
        write(next)
        if next.deleted { logText("text_delete", data: ["id": .string(id)]) }
        else { logText("text_edit", data: ["id": .string(id), "length": .int(Int64(text.count))]) }
    } else {
        layoutTextboxes()
    }
}

private func write(_ box: Entity) {
    guard let saved = try? context.database.save([box]).first else { return layoutTextboxes() }
    ...
}
```
When `context.database.save([box])` throws:
1. `editor` has **already been removed from the superview and set to `nil`** at lines 808–809.
2. `write(_:)` swallows the error with `try?` and calls `layoutTextboxes()`, which re-renders the old `textboxes` array — visually snapping the box back to its pre-edit text!
3. `finishEdit` still logs a spurious `text_edit` or `text_delete` event even though the save failed.
4. The user's edited draft is permanently lost with no opportunity to retry.

### Affected Callers & Edge Cases
- **All textbox write paths in `SectionView.swift`**:
  - `editText(_:)` / `finishEdit(_:text:)` (text content edit or clearing text to delete)
  - `addTextBox(_:)` (line 793 — fails silently on `try?`)
  - `saveText(_:_:)` (lines 831–835 — move/resize fails silently)
  - `deleteText(_:)` (lines 837–842 — logs `text_delete` even if `write` failed!)
- **Concurrent remote move while draft is pending**: `finishEdit` reads the latest `box` from `textboxes.first(where: { $0.id == id })` before applying `TextBoxes.edited(box, text: draft)`. Preserving that pattern on retry means a remote move from Mac is preserved when the draft finally commits!
- **Editor dismissal while retrying**: Do not remove `TextBoxEditor` (or keep a `failedDraft: (id: String, text: String)` state visibly rendered with an inline **Retry Save** / **Discard** bar) when `write` fails. Keeping `TextBoxEditor` open (or retaining `pendingDraft` and showing a retry affordance) ensures the exact typed string is never lost and the user can keep editing or tap Retry once storage recovers.
- **Re-entry guard**: When `TextBoxEditor.resignFirstResponder()` triggers `onDone` while a user taps outside or taps another textbox, make sure a failed save does not trigger an infinite `resignFirstResponder` -> `onDone` loop!

### Implementation Plan
1. Change `write(_ box: Entity)` in [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) line 845 to return `@discardableResult func write(_ box: Entity) -> Bool` (or `throws`), logging/propagating the failure instead of silently returning on `try?`.
2. In `editText(_:)` (lines 801–816):
   - Do **not** remove `editor` or clear `self.editor` before attempting the save!
   - Call `finishEdit(box.id, text: text)` first and check whether it committed.
   - Only when commit succeeds (or when there were no changes): remove `editor` from superview, set `self.editor = nil`, clear any failed-draft banner, and log `text_edit` / `text_delete`.
   - When commit fails: keep the `TextBoxEditor` (with the user's exact `text` intact) visible, display a clear inline failure indicator with a **Retry** button (and optional **Discard** button) that re-invokes `finishEdit(box.id, text: editor.text)` against the latest stored `box`!
3. Also gate `logText(...)` in `deleteText(_:)` and `finishEdit(_:text:)` on `write(...) == true`, and surface a non-intrusive error if `addTextBox` / `saveText` / `deleteText` fails.
4. Keep the save/commit logic injectable or testable (e.g. helper or `saveEntities` hook) so [ios/PadSyncTests/TextBoxTests.swift](../../ios/PadSyncTests/TextBoxTests.swift) can test failure + retry directly.

### Verification & Regression Tests
- Add unit tests in [ios/PadSyncTests/TextBoxTests.swift](../../ios/PadSyncTests/TextBoxTests.swift):
  - Inject a failing write on `finishEdit` -> assert the draft text is retained, `editor` / pending draft is not discarded, no `text_edit` event is logged, and the stored entity is unchanged.
  - Restore writes and trigger retry -> assert the exact draft commits to SQLite, `text_edit` is logged once, and the committed entity matches the draft.
  - Verify a remote position update arriving before retry is preserved when the draft commits.
- Simulator check: Fail a textbox save, verify the exact draft remains visible with a retry action, restore storage, tap Retry, reopen the notebook, and verify the exact draft persisted.

---

## Step-Wide Verification Gate

Before marking Step 04 complete, run:
1. `cd ios && xcodegen`
2. `xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
3. Confirm all new unit tests for `AppModel` storage open failure (PS-051), stroke diff/retry (PS-039), and textbox draft retention/retry (PS-049) pass.
4. Verify each injected-failure scenario against a real reopened SQLite database (`DatabasePool`).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination "platform=iOS Simulator,id=<iPad Pro 11-inch (M5)>" CODE_SIGNING_ALLOWED=NO test` ✓ — 141 tests in 39 suites, including `ios/PadSyncTests/SaveFailureTests.swift` (`StorageRecoveryTests` ×2, `SaveFailureTests` ×3). The recovery test reopens a real `DatabasePool` file. Simulator walkthroughs are pending (below), so the boxes stay unchecked.

- [ ] PS-051 — Fixed in code. `AppModel.init(openDatabase:)` (default `AppDatabase.openShared`) no longer falls back to a writable in-memory store: on failure it sets `storageError`, uses `AppDatabase.unavailable()` (in memory with `PRAGMA query_only`, so every write — editor, web store bridge, sync apply — throws), never starts sync, keeps the socket off, skips resume and the background push. `RootView` shows a non-dismissible `StorageErrorBanner` with Retry, opens notebooks read-only while `!isStorageDurable`, and gives the web view a fresh identity per store so its bridge follows a reopened one. `retryOpenDatabase()` swaps in the opened store, rewires the socket to a new `SyncEngine` and starts it. Paths: `ios/PadSync/PadSyncApp.swift`, `ios/PadSync/Store/AppDatabase.swift`, `ios/PadSync/Sync/SyncEngine.swift` (`started` readable). Tests: `theStandInRefusesEveryWrite`, `aFailedOpenTurnsEditingAndSyncOffUntilRetryOpensTheStore` ✓. **Pending:** simulator check with an injected open failure (banner, read-only editor, Retry, relaunch).
- [ ] PS-039 — Fixed in code. `SectionView.saveInk()` computes the diff into local copies and commits `idsByKey`/`transforms`/`colors`/`erased`/`entities`/`known` only after `context.save` succeeds; new strokes whose save failed keep their ids (`pendingIds`) for the retry; `liveWatcher.ink?.saved` runs only after the save. A failure shows a "Not saved · Retry" button on the section and retries on its own with backoff (1 s → 30 s); a remote reload waits while ink is unsaved, so a merge can't wipe it. All editor writes go through `EditorContext.save` (injectable). Paths: `ios/PadSync/Notebook/SectionView.swift`. Tests: `aStrokeWhoseSaveFailedIsStoredWithTheNextOneUnderItsOwnId`, `aFailedEraseMoveOrRecolourIsRetried` (erase, lasso move, recolour) ✓. **Pending:** cross-device check (failure on the iPad, both strokes reaching the Mac).
- [ ] PS-049 — Fixed in code. `finishEdit` returns whether the edit was stored and logs `text_edit`/`text_delete` only then; on failure the `TextBoxEditor` stays with the exact draft, a red border and a "Not saved · Retry / Discard" bar (`TextBoxEditor.reopen()` lets leaving it again retry, with no resign loop). `retryDraft()` applies the draft to the newest copy of the box, so a remote move survives. `addTextBox`, `saveText` and `deleteText` report failures and no longer log on a refused write. Paths: `ios/PadSync/Notebook/SectionView.swift`, `ios/PadSync/Notebook/TextBoxes.swift`. Test: `aFailedTextSaveKeepsTheDraftAndRetryStoresItWithARemoteMove` ✓. **Pending:** simulator check (fail, Retry, reopen the notebook).

[Previous step](03-native-notebook-identity-and-routing.md) · [Next step](05-worker-schema-and-routing-tests.md)
