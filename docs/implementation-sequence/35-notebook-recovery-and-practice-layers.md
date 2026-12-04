# 35 · Notebook recovery and practice layers

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 35 delivers two high-value, ink-centric notebook capabilities that share the same entity-level ink storage and rendering architecture — while keeping their mental models and data semantics **strictly distinct**:
- **FT-014 (Notebook recovery history)** lets learners inspect earlier versions of a page and **selectively restore** individual deleted or overwritten strokes, textboxes, or sections without rolling back unrelated later edits.
- **FT-037 (Separate handwriting layers for repeat attempts)** lets learners keep **independently visible handwriting attempts and corrections** on the same notebook/exam page, hide an earlier attempt to solve fresh, and overlay prior work/corrections translucently for comparison.

**Why they are grouped — and why their models must stay separate:** Both features touch `Entity` storage (`stroke`, `textbox`, `section`), web `InkController` + tile rendering (`src/ink/render.ts`), native `SectionView` + `StrokeCodec` (`ios/PadSync/Notebook/`), and cross-device sync. However, **recovery history is temporal** (restoring past entity state via fresh HLC stamps without clobbering newer siblings), whereas **handwriting layers are structural** (filtering/compositing live strokes by `layerId` on the same page). Conflating the two would corrupt undo, sync convergence, and attempt comparisons.

**Builds directly upon:**
- [04 · Native storage and editor save failures](04-native-storage-and-editor-save-failures.md) (`PS-039`) and [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) (`PS-024`) — durable stroke commits with stable IDs.
- [12 · Lasso selection and undo](12-lasso-selection-and-undo.md) (`PS-050`) — entity-level undo rather than whole-drawing replacement.
- [30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md) (`FT-001`, `FT-002`) — three-store (SQLite, IndexedDB, Worker) convergence verification across restore, edit, and cold reopen.

**Unlocks downstream steps:** Layer support in `FT-037` directly underpins **Step 40** (`FT-035` writable problem sheets), **Step 41** (`FT-041` handwritten review worksheets from past mistakes), **Step 43** (`FT-024` method marks on handwritten working), and **Step 45** (`FT-043` blank-page handwritten recall).

## Existing Foundations & Key Files

- [src/lib/types.ts](../../src/lib/types.ts) — `Entity`, `EntityKind`, `SectionData`, `StrokeData`, `TextBoxData`, `NotebookData`
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie `PadDB` (`entities`, `events`, `meta` tables and compound indexes)
- [src/lib/store.ts](../../src/lib/store.ts) — `putEntities()`, `setDeleted()`, `updateData()`, `liveChildren()`, `liveSections()`
- [src/lib/sync.ts](../../src/lib/sync.ts) — push/pull/snapshot sync (note: `worker/src/core.ts` `DROPPED_WHEN_DELETED` currently omits deleted ink on `fresh: true` snapshots — critical for `FT-014`!)
- [worker/src/core.ts](../../worker/src/core.ts) — `entities` SQLite table, `DROPPED_WHEN_DELETED`, `sync()`, `snapshot()`
- [src/ink/controller.ts](../../src/ink/controller.ts) — `InkController`, `SectionHandle`, gesture commit, eraser, lasso
- [src/ink/render.ts](../../src/ink/render.ts) and [src/ink/tiles.ts](../../src/ink/tiles.ts) — stroke outline caching and tile canvas painting
- [src/ink/undo.ts](../../src/ink/undo.ts) — `UndoStack`
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx), [src/components/SectionView.tsx](../../src/components/SectionView.tsx), [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx), [src/components/Toolbar.tsx](../../src/components/Toolbar.tsx) — web notebook editor, section rendering, and side panel UI
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) and [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift) — native SQLite schema (`entity`, `event`, `meta`, `inkText`), `save()`, `applySync()`
- [ios/PadSync/Store/Queries.swift](../../ios/PadSync/Store/Queries.swift) — native entity observation queries
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) — `PKCanvasView`, live stroke observation, `known` / `idsByKey` / `erased` tracking
- [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — section column, controls overlay, lasso/undo
- [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) — `PKStroke` <-> `StrokeData` codec
- [ios/PadSync/Notebook/InkMerge.swift](../../ios/PadSync/Notebook/InkMerge.swift) — native ink diff/merge logic

---

## FT-014 · Notebook recovery history

**After issue fixes · Recovery** — Environment & input: Notebook editor and durable revision storage | Related issues: PS-024, PS-039, PS-050

### User & System Goal
Allow learners to open a **Page History / Recovery** view for any section, scrub or preview earlier versions of that page (including erased strokes, deleted/edited textboxes, and deleted sections), and **selectively restore** specific strokes, textboxes, or sections while preserving all later unrelated edits across sync and cold reopen.

### Codebase Integration Points
- **Durable revision storage**:
  - **Already available for soft-deleted items**: `entities` in Dexie ([src/lib/db.ts](../../src/lib/db.ts)), SQLite ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift)), and Worker ([worker/src/core.ts](../../worker/src/core.ts)) already retain soft-deleted rows (`deleted = 1`) with their last `hlc` and full `data`!
  - **What is missing today**:
    1. **Overwritten versions**: When a textbox is edited or a stroke is moved/recolored, `entities` is overwritten in place (LWW by `id`). To preview earlier versions of *modified* items (not just soft-deleted ones), add a bounded, append-only local + Worker revision log table (e.g., `entity_revisions` in Worker SQLite and Dexie/GRDB, keyed by `(entityId, hlc)` storing `{ entityId, kind, notebookId, parentId, hlc, deleted, data, savedAt }`, pruned by retention policy such as last N revisions per entity or 30 days so storage stays bounded).
    2. **Fresh-snapshot caveat in [worker/src/core.ts](../../worker/src/core.ts) line 21**: `DROPPED_WHEN_DELETED` currently excludes deleted `stroke`/`textbox`/`image` rows on `fresh: true` snapshots. Add a dedicated on-demand Worker endpoint `GET /api/notebooks/:id/history?sectionId=...` (reading from `entities` + `entity_revisions` in the Durable Object) so a newly signed-in device can browse and restore page history without bloating initial sync snapshots!
- **Selective restore write path**:
  - Restoring a deleted stroke, textbox, or section MUST call the standard write path (`putEntities` on web in [src/lib/store.ts](../../src/lib/store.ts); `AppDatabase.save` on native in [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift)) with:
    - The **original entity `id`** (preserving references, layer membership, and avoiding duplicate copies),
    - `deleted: 0`,
    - The selected revision's `data` and `parentId`,
    - A **brand-new `hlc`** stamped via `hlcNow(device)` (after `hlcObserve` of current entity HLC) so it cleanly wins LWW sync on all peers without touching any unrelated sibling entities!
- **Editor UI**:
  - Web: Add a "History" drawer/panel entry in [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) (or section menu in [src/components/SectionView.tsx](../../src/components/SectionView.tsx)) rendering a timeline of page snapshots/changes, a read-only visual preview canvas of the selected point in time (reusing `paintStrokes` from [src/ink/render.ts](../../src/ink/render.ts)), item checkboxes/click-selection for deleted/changed strokes, textboxes, or sections, and a **Restore selected** action.
  - Native: Add a SwiftUI `PageHistorySheet` accessible from `NotebookViewController` / `ContentsSheet` backed by `AppDatabase` + `/api/notebooks/:id/history`.

### Architecture, Data Model & Edge Cases
- **Preserving later unrelated edits**: Restoring item `A` writes **only** `A` (with a fresh `hlc` and `deleted = 0`). Sibling strokes `B`, `C` created or edited after `A` was deleted are never rewritten or touched.
- **Restoring a deleted section**: Restoring a soft-deleted `section` sets `deleted = 0` on the section row (and optionally lets the user restore its child strokes/textboxes that were deleted at the same timestamp, without reviving items the user had intentionally erased earlier).
- **Undo integration**: A selective restore pushes an entry onto `UndoStack` (web) / `UndoManager` (native) so an accidental restore can itself be undone cleanly.
- **Storage bounds**: Cap `entity_revisions` (e.g., max 50 revisions per entity or 30-day rolling window, coalescing rapid textbox keystroke saves within a 5 s window) so revision storage never causes Worker SQLite or iOS disk bloat.
- **Worker schema migration**: Follow Step 05 (`PS-073`) ordered schema upgrade conventions when adding `entity_revisions` to `worker/src/core.ts` / `worker/src/index.ts`, and test upgrading a populated prior-version room fixture.

### Step-by-Step Implementation Plan
1. **Worker revision log & history API**: Add `entity_revisions` table via ordered migration in `worker/src/core.ts` (capturing prior state on entity updates/deletes in `sync()`) and expose `GET /api/notebooks/:id/history?sectionId=...` in `worker/src/api/`.
2. **Client local revision capture & restore helpers**: Add `src/lib/history.ts` (`listSectionHistory`, `previewSnapshotAt`, `restoreEntities`) and matching Swift helpers in `ios/PadSync/Store/` using Dexie/GRDB local revisions + Worker history fetch.
3. **Web & native History UI**: Build `src/components/PageHistory.tsx` (timeline scrubber, read-only preview of strokes/textboxes/sections, selective item picker, **Restore selected** button) wired into `SidePanel.tsx`/`NotebookEditor.tsx`, and a corresponding native sheet in `ios/PadSync/Notebook/`.
4. **Tests**:
   - Vitest (`tests/notebook-history.test.ts`): delete stroke A -> add unrelated stroke B & edit textbox C -> restore A -> assert A is live with original ID/geometry, B and C are untouched, and revision pruning respects bounds.
   - Swift Testing (`ios/PadSyncTests/HistoryRestoreTests.swift`): same invariants in SQLite.
   - Two-device native+web check (reusing `FT-001` harness): restore deleted item on one device, verify it syncs to the peer, preserves later unrelated edits, and survives cold reopen on both devices.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/notebook-history.test.ts` passes.
  - `xcodebuild ... -only-testing:PadSyncTests/HistoryRestoreTests` passes.
  - Two-device check against `npm run serve:devices`: restore one deleted stroke/textbox, preserve later unrelated edits, and confirm all three stores (SQLite, IndexedDB, Worker) agree after sync and cold reopen.

---

## FT-037 · Separate handwriting layers for repeat attempts

**After issue fixes · Practice** — Environment & input: Annotated notebook or exam paper | Related issues: None listed

### User & System Goal
Let learners keep **multiple independent handwriting layers** (e.g., "Attempt 1", "Attempt 2", "Corrections") on the same notebook or exam paper, hide an earlier attempt to solve the problem fresh, and toggle a **translucent comparison overlay** of earlier attempts or corrections — with all layers, visibility states, and strokes syncing cleanly across devices and surviving cold reopen.

### Codebase Integration Points
- **Backwards-compatible data model** (in [src/lib/types.ts](../../src/lib/types.ts) and [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift)):
  - **Layer metadata on `NotebookData` (or `SectionData`)**:
    ```ts
    export interface InkLayer {
      id: string;        // e.g. "default", or nanoid()
      name: string;      // e.g. "Attempt 1", "Attempt 2", "Corrections"
      kind?: "attempt" | "correction" | "notes";
      createdAt: number;
    }
    ```
    Store `layers?: InkLayer[]` on `NotebookData` (with an implicit default layer `"default"` when absent, so 100% of existing notebooks require zero migration!).
  - **Layer tag on `StrokeData` (and optionally `TextBoxData`)**:
    Add optional `layerId?: string` to `StrokeData` in [src/lib/types.ts](../../src/lib/types.ts). Missing `layerId` means `"default"`. Because `StrokeData` is stored in `entity.data` JSON, this requires **no SQLite/Dexie table migration** and is fully backwards-compatible with existing strokes and `StrokeCodec.swift` (`data["layerId"]?.string`).
  - **Per-device view state (what is active / visible / translucent)**:
    Store `{ activeLayerId: string; hiddenLayerIds: string[]; overlayLayerIds: string[]; overlayOpacity: number }` per notebook in local device state (or synced lightweight view preference) — persisted across cold reopen in `db.meta` / `AppDatabase.meta` (`"layers:<notebookId>"`).
- **Web rendering & interaction**:
  - [src/ink/render.ts](../../src/ink/render.ts) (`paintStrokes`) and [src/ink/tiles.ts](../../src/ink/tiles.ts): Filter out strokes in `hiddenLayerIds`; render strokes in `overlayLayerIds` **underneath** the active layer with reduced alpha (`ctx.globalAlpha = overlayOpacity`, e.g., `0.3`–`0.35`, optionally tinted or badged) so they are clearly distinguishable from active ink.
  - [src/ink/controller.ts](../../src/ink/controller.ts):
    - New strokes inherit `activeLayerId` in `StrokeData.layerId`.
    - **Eraser and lasso safety**: Eraser (`hitStrokes`) and lasso (`lassoStrokes`) MUST ONLY hit strokes on the **active layer** — never accidentally erasing or moving a hidden or translucent comparison layer!
- **Native rendering & interaction**:
  - [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift):
    - Keep `canvas` (`PKCanvasView`) populated **only** with the active layer's strokes so PencilKit's native eraser and lasso naturally operate exclusively on the active layer!
    - Render any visible non-active / translucent comparison layers onto a non-interactive underlay `UIImageView` (or secondary read-only `PKCanvasView` with `isUserInteractionEnabled = false` and `alpha = overlayOpacity`) directly beneath `canvas`!
    - Tag newly committed strokes in [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) with `layerId` from `EditorContext.activeLayerId`.
- **Layer switcher UI**:
  - Web: Compact layer pill/popover in [src/components/Toolbar.tsx](../../src/components/Toolbar.tsx) / [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) ("+ New attempt", "+ Corrections", eye toggle to hide/show, ghost/overlay toggle for translucent comparison, opacity slider).
  - Native: Matching layer control in [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) / `ReaderBar.swift`.

### Architecture, Data Model & Edge Cases
- **Active-layer isolation invariant**: Drawing, erasing, and lasso-moving on "Attempt 2" MUST NOT modify, delete, or tombstone any stroke belonging to "Attempt 1" or "Corrections", even when "Attempt 1" is overlaid translucently.
- **Switching layers is NOT revision restore**: Switching `activeLayerId` or toggling `hiddenLayerIds`/`overlayLayerIds` never mutates stroke HLCs or `deleted` flags; it only changes which live strokes are active/visible/translucent.
- **Export & Ask AI interaction**:
  - PDF/PNG export ([src/lib/export.ts](../../src/lib/export.ts)) should respect visible layers by default (excluding hidden layers, compositing translucent overlays at their configured opacity).
  - Deleting a layer soft-deletes its strokes (recoverable via `FT-014`!) and never deletes the last remaining layer.
- **Persistence across reopen**: Both the layer definitions (`NotebookData.layers`), every stroke's `layerId`, and the selected active/visible/overlay view state survive cold reopen and sync between Mac and iPad.

### Step-by-Step Implementation Plan
1. Add `InkLayer` to `NotebookData` and optional `layerId?: string` to `StrokeData` in [src/lib/types.ts](../../src/lib/types.ts) (plus Zod schema updates in [src/lib/schema.ts](../../src/lib/schema.ts) if validated there).
2. Add layer state helpers (`src/lib/layers.ts`: create/rename/delete layer, persist active/hidden/overlay state in `db.meta`, filter strokes by layer role).
3. Update web [src/ink/controller.ts](../../src/ink/controller.ts), [src/ink/render.ts](../../src/ink/render.ts), [src/ink/tiles.ts](../../src/ink/tiles.ts), and [src/lib/export.ts](../../src/lib/export.ts) to tag new strokes with `activeLayerId`, restrict eraser/lasso to the active layer, and paint overlay layers translucently beneath active ink.
4. Update native [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift), [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift), and [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) with `activeLayerId`, read-only translucent overlay rendering, and layer persistence in `AppDatabase.meta`.
5. Build the Layer switcher UI in web (`Toolbar.tsx` / `NotebookEditor.tsx`) and native (`NotebookViewController.swift`).
6. Add Vitest tests (`tests/ink-layers.test.ts`), Swift Testing tests (`ios/PadSyncTests/InkLayerTests.swift`), and a two-device test verifying: draw Attempt 1 -> hide Attempt 1 -> draw Attempt 2 -> erase on Attempt 2 (Attempt 1 untouched) -> enable translucent overlay of Attempt 1/Corrections -> sync & cold-reopen both clients -> verify both attempts survive with exact `layerId`s and geometry.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/ink-layers.test.ts` passes (stroke tagging, eraser/lasso isolation from hidden and translucent layers, export visibility, persistence).
  - `xcodebuild ... -only-testing:PadSyncTests/InkLayerTests` passes.
  - Two-device check against `npm run serve:devices`: hide first attempt, solve again on second attempt, overlay earlier corrections translucently, cold-reopen both clients, and verify both attempts survive identically in SQLite, IndexedDB, and Worker.

---

## Step-Wide Verification Gate

Before marking Step 35 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `npx vitest run tests/notebook-history.test.ts tests/ink-layers.test.ts`
4. `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
5. `npm run build`, start `npm run serve:devices`, and run the two-device verification checks for both `FT-014` (selective restore + preserve unrelated edits + cold reopen) and `FT-037` (hide attempt 1 + draw attempt 2 + translucent overlay + cold reopen).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04, Xcode 27.2, "iPad Pro 11-inch (M5)" for unit tests, the harness's simulator for the device checks): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (163 files, 1,528 tests, 1 skipped); `npx vitest run tests/notebook-history.test.ts tests/worker-history.test.ts tests/ink-layers.test.ts tests/ink-layers-store.test.ts` ✓ (4 + 4 + 8 + 5); `xcodegen` + `xcodebuild test … CODE_SIGNING_ALLOWED=NO` ✓ (210 tests in 60 suites, including `HistoryRestoreTests` 4 and `InkLayerTests` 3); `npm run check:ios-renderer` ✓; `npm run build` ✓, then `node scripts/two-device/ft014-history-restore.mjs` ✓ (23 checks) and `node scripts/two-device/ft037-layers.mjs` ✓ (23 checks), both in the new `npm run check:native-recovery`.

- [x] FT-014 — Done. **Room**: `entity_revisions` (migration v6, `worker/src/schema.ts`; `REVISIONS_SCHEMA` in `worker/src/core.ts`): `SyncStore.sync` keeps the row each accepted write replaces (not a retry with the same content; one per row per 5 s burst), only when the room turns it on (`room.ts`), so direct-store tests are unchanged. `worker/src/api/history.ts` (new area): `GET /api/notebooks/:id/history?sectionId=` (session auth) returns the page and its rows, deleted ones too, plus their kept versions — on demand, so fresh snapshots stay lean; housekeeping keeps 50 versions per row and 30 days. **Web**: `db.revisions` (Dexie v6, `src/lib/db.ts`) filled by `putEntities` through `src/lib/revisions.ts` (same coalescing and bounds); `src/lib/history.ts` merges local rows, local versions and the room's (`listSectionHistory`), shows the page at any moment (`previewSnapshotAt`), lists what differs now (`restorableAt`: erased/deleted or changed since), and restores chosen versions under their own ids, live, with a stamp past the newest known one — even one only the room had (found by the native test: a restore could otherwise lose to a tombstone stamped ahead of this device's clock; fixed on both platforms) — writing nothing else; `unrestore` is its undo. `src/components/PageHistory.tsx`: a moment slider, a read-only canvas preview (chosen items outlined), checkboxes, Restore selected (on the editor's undo stack), and the notebook's deleted pages with Restore page; opened from the side panel's Page history button (`SidePanel.tsx`, `NotebookEditor.tsx` passes its undo). **iPad**: `revision` table (GRDB v6) kept by `AppDatabase.save`; `ios/PadSync/Store/History.swift` (`PageHistory`, `localHistory`, `restore`/`unrestore`, `RemoteHistory.fetch`); `Notebook/PageHistorySheet.swift` from the page menu's Page history…, restore registered on the window's undo manager (`NotebookViewController.restoreHistory`). Tests: `tests/worker-history.test.ts` (kept once per burst, not for retries, served per page, pruned to 50 and to 30 days, v5→v6 upgrade of a room holding rows, the route), `tests/notebook-history.test.ts` (erase A → add B, edit C → restore A: A live with its id and geometry and a newer stamp, B and C byte-identical; undo; a row only the room had; a deleted page back without reviving ink erased before; local bounds), `HistoryRestoreTests.swift` (the same on SQLite). Two-device (`ft014-history-restore.mjs`): the iPad restores a stroke it erased while the Mac drew another; the Mac restores one it erased through the Page history dialog while the iPad drew another; each comes back under its own id on the other device, the later strokes untouched, and the three stores agree (6 rows) after both reopen cold, every stroke drawn on the reopened iPad.
- [x] FT-037 — Done. `InkLayer` and `NotebookData.layers`, `StrokeData.layerId` (`src/lib/types.ts`; missing = the first layer, `"default"`, so existing notebooks and strokes need nothing). `src/lib/layers.ts`: layers (add attempt/corrections, rename, delete = erase that layer's ink, recoverable with page history, never the first), this device's view in `db.meta` `layers:<notebookId>` (active, hidden, overlaid, opacity), `splitByLayer`, `shownStrokes`. Web: sections hand the controller only the active layer's strokes (`SectionView.tsx` via `LayerContext`), so the eraser, lasso, copy and moves can't reach other layers; other shown layers paint as separate tile groups underneath, overlays at the view's opacity; new and pasted ink is tagged (`controller.ts` `setActiveLayer`, which also lets a selection go); exports and copied images follow the view (`export.ts`: hidden out, overlays faint); `LayerControl.tsx` in the toolbar (sidebar and floating pill): write on a layer, hide/show, faint for comparison, opacity, + New attempt (earlier ones hidden), + Corrections, delete. iPad: `Notebook/InkLayers.swift` (model, view in meta, add/delete); each canvas holds only the active layer's strokes (`SectionView.reload`), so PencilKit's eraser and lasso can't touch the rest; shown layers are drawn into image views under the canvas, overlays at the view's alpha; every stroke the canvas encodes keeps the active layer (`StrokeCodec.data(…, layerId:)`; a cross-page lasso move keeps each stroke's own); the notebook's layers are followed from its row; the page menu's Handwriting layers. Changing the view writes no stroke (tested on both). Tests: `tests/ink-layers.test.ts` (tagging, eraser and lasso over three overlapping layers reach only the active one's stroke, view normalisation), `tests/ink-layers-store.test.ts` (adding, deleting, view across reopen, exports), `InkLayerTests.swift` (canvas holds only the active layer, erase over overlapping ink, new ink tagged, faint underlay at the view's alpha, view kept). Two-device (`ft037-layers.mjs`): Attempt 1 on the iPad; a new attempt hides it; Attempt 2 over the same spot; the eraser there takes only Attempt 2's stroke; the Mac adds Corrections through its layer control and draws on it; the iPad overlays Corrections faintly (alpha 0.3) with only Attempt 2 on its canvas; after both reopen cold the three stores agree (6 rows), every stroke on the same layer in each, and the iPad still writes on Attempt 2 with Corrections faint.

[Previous step](34-content-reference-corpus-and-conversion-preview.md) · [Next step](36-course-downloads-and-iphone-cards.md)
