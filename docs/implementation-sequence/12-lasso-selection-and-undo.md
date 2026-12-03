# 12 · Lasso selection and undo

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step replaces whole-drawing lasso undo on native iPad with transactional entity-level undo (`PS-050`), eliminates quadratic array copying during bulk remote erasures on web (`PS-018`), and optimizes web freehand lasso scanline construction from $O(H \cdot E)$ to edge-driven $O(\sum \Delta y)$ (`PS-095`):

- **Builds on**: [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) (consistent stroke IDs, `StrokeCodec` parity, and reliable erase convergence).
- **Enables**: [13 · Ink rendering and live statistics](13-ink-rendering-and-live-statistics.md) (smooth 60 Hz+ ink interaction and rendering on dense pages).
- **Cross-cutting invariants**:
  - **Entity-level undo vs concurrent peers**: Never overwrite a whole section's `PKDrawing` on undo/redo. Follow the entity-level pattern already used by `saveImages` in `NotebookViewController.swift` (line 1331) and `restyleSelection` in `src/ink/controller.ts` (line 814), so undoing a local move/recolor/resize/paste/delete touches ONLY the entities belonging to that action and works even when an affected section has been scrolled offscreen and recycled!
  - **Exact behavioral equivalence for optimizations**: Both `PS-018` and `PS-095` are performance fixes with strict correctness contracts — `emitRemoteActivity` must emit the exact same payload shape and order, and `loopTester` must select the exact same stroke IDs across both `"enclose"` and `"touch"` modes, including concave polygons, horizontal edges, and tall pages.
  - **Two-device verification**: Verify cross-section lasso move + concurrent Mac stroke + scroll offscreen + undo on iPad against a local Worker.

Use overlapping and concave selections with a concurrent peer stroke. Preserve selection identity and undo semantics before comparing large-page timings.

## Key Files & References

- **Native lasso & undo**: [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (`commit` lines 1551–1569, `saveImages` lines 1331–1342, `dragSelection` lines 1586–1640, `pasteTapped` lines 1528–1548, plus callers at lines 1280, 1291, 1986, 2035), [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (`entities`, `idsByKey`, `transforms`, `colors`, `setDrawing`, `canvasViewDrawingDidChange`), [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (`save`)
- **Web bulk erase & lasso geometry**: [src/lib/sync.ts](../../src/lib/sync.ts) (`emitRemoteActivity` lines 566–579), [src/ink/geometry.ts](../../src/ink/geometry.ts) (`loopTester` lines 102–126, `lassoStrokes` lines 149–196, `pointInPolygon`, `thinPath`)
- **Existing tests & docs**: [tests/remote-ink-erased.test.ts](../../tests/remote-ink-erased.test.ts), [tests/lasso-circle.test.ts](../../tests/lasso-circle.test.ts), [tests/lasso-move.test.ts](../../tests/lasso-move.test.ts), [tests/lasso-rect-copy.test.ts](../../tests/lasso-rect-copy.test.ts), [tests/lasso-resize.test.ts](../../tests/lasso-resize.test.ts), [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift), [ios/PadSyncTests/AskSelectionTests.swift](../../ios/PadSyncTests/AskSelectionTests.swift), [ios/PadSyncTests/ResizeTests.swift](../../ios/PadSyncTests/ResizeTests.swift)

---

## PS-050 · Lasso undo replaces entire drawings and depends on mounted sections

**High · Confirmed · Native undo** — Primary: [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (near line 1556)

### Problem & Root Cause

- In [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (lines 1555–1569), every lasso/painter/paste/rotate stroke operation goes through `commit(_ changes: [(id: String, before: PKDrawing, after: PKDrawing)], name: String)`:
  ```swift
  view.window?.undoManager?.registerUndo(withTarget: self) { vc in
      MainActor.assumeIsolated {
          vc.clearSelection()
          let back = zip(ids, befores).compactMap { id, before in vc.views[id].map { (id, $0.canvas.drawing, before) } }
          guard !back.isEmpty else { return }
          vc.commit(back, name: name)
      }
  }
  ...
  for c in changes { views[c.id]?.setDrawing(c.after, save: true) }
  ```
- This causes **two severe data-loss bugs**:
  1. **Erases collaborator / later strokes**: `before` is a full snapshot of the entire section's `PKDrawing` from before the lasso action. If a remote stroke arrives from the Mac (or another stroke is added) after the lasso move, undoing replaces `canvas.drawing` with `before` and runs `canvasViewDrawingDidChange`, which diffs `idsByKey` against `before` and **tombstones (`deleted = true`) the collaborator's newly arrived stroke**!
  2. **Depends on mounted `SectionView`s (`vc.views[id]`)**: `NotebookViewController` virtualizes sections — scrolling one endpoint of a cross-section lasso move offscreen unmounts its `SectionView` from `vc.views`. When the user taps Undo, `vc.views[id]` is `nil` for the offscreen section, so `compactMap` silently skips it! Half the cross-section move is reversed (or nothing happens at all), leaving duplicated or permanently orphaned/deleted strokes across the two sections!

### Affected Callers & Edge Cases

- **All callers of `commit(...)` in `NotebookViewController.swift`**:
  - Line 1280: Lasso delete, recolor, resize/scale (`restyleSelection` / delete).
  - Line 1291: `Duplicate` (creates new stroke entities).
  - Line 1540: `Paste` (`pasteTapped` — creates new stroke entities).
  - Line 1628 & 1632: `Move` (`dragSelection` — same-section transform update, or cross-section move updating `parentId` + `data`!).
  - Line 1986: `Paint` (multi-section Painter recoloring strokes across multiple sections).
  - Line 2035: `Rotate` (rotates selected strokes' transforms).
- **Cross-section move entity identity**: Currently, cross-section `dragSelection` (line 1632) removes strokes from `v`'s `PKDrawing` (tombstoning the old entity IDs!) and appends them to `target`'s `PKDrawing` (minting brand-new entity IDs!). With entity-level commits, a cross-section move can simply update `parentId = target.section.id` and `data = StrokeCodec.data(for: movedStroke, device: device)` on the **same** `Entity` IDs in a single `context.database.save(...)` transaction (just like `movedPictures` already does at lines 1609–1617!), preserving stroke identity across sections!
- **Mounted vs unmounted UI refresh**: After committing an entity-level change (or undo/redo) to SQLite via `context.database.save(rows)` in one transaction, `GRDB` `ValueObservation` in every currently-mounted `SectionView` already observes its section's live strokes and reconciles `canvas.drawing` via `InkMerge`! For immediate responsiveness on mounted views, you can also trigger `reload()` (or let observation fire cleanly) while unmounted sections automatically load the exact persisted state when scrolled back into view.
- **Undo/Redo symmetry & conflict safety**:
  - Store `before: [Entity]` and `after: [Entity]` (for newly created entities in Paste/Duplicate, `before` has `deleted = true` and `after` has `deleted = false`; for Delete, `before` has `deleted = false` and `after` has `deleted = true`; for Move/Recolor/Resize/Rotate/Paint, `before` and `after` hold the pre-edit and post-edit `parentId` + `data`).
  - Write all affected entities in a **single** `context.database.save(...)` transaction (which stamps fresh HLCs and marks `dirty = true`), then call `context.sync.requestEditSync()`.
  - Only touch the specific `Entity` IDs in `before`/`after` — never touch any other stroke in the section (so a collaborator's stroke added in the meantime is 100% untouched!).

### Implementation Plan

1. **Introduce transactional entity-level `commitStrokes(_ after: [Entity], undoTo before: [Entity], name: String)`** in [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) (mirroring `saveImages` at line 1331):
   - Register undo on `view.window?.undoManager` calling `vc.commitStrokes(before, undoTo: after, name: name)`.
   - Persist `after` atomically via `try context.database.save(after)` (independent of `vc.views`!).
   - Call `context.sync.requestEditSync(reason: name.lowercased())`.
   - For any affected section currently mounted in `views`, reload/merge its strokes (or let `SectionView`'s GRDB observation apply the diff cleanly without running `canvasViewDrawingDidChange` back into the store).
2. **Migrate all 6 `commit(...)` call sites** to construct exact `(before, after)` `[Entity]` pairs from `SectionView.entity(for: StrokeCodec.Key)` + `StrokeCodec.data(for:device:)`:
   - **Delete**: `before` = current live entities; `after` = same entities with `deleted = true`.
   - **Recolor / Resize / Rotate / Paint / Same-section Move**: `before` = current entities; `after` = same entities with updated `data` from `StrokeCodec.data(for: transformedStroke, device: device)`.
   - **Cross-section Move**: `before` = current entities (with `parentId = sourceSectionId`, original `data`); `after` = same entities with `parentId = targetSectionId`, translated `data`.
   - **Duplicate / Paste**: mint `Entity` rows with `newId()`; `after` has `deleted = false`; `before` has the same IDs with `deleted = true` (so Undo tombstones only the pasted/duplicated IDs and Redo restores them!).
3. **Remove the old whole-`PKDrawing` `commit(_ changes: [(id: String, before: PKDrawing, after: PKDrawing)], ...)`** once all callers are migrated.

### Verification & Regression Tests

- Add tests in [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift) (or a dedicated `LassoUndoTests.swift` in `ios/PadSyncTests/`):
  - **Cross-section move + concurrent remote stroke + offscreen endpoint + undo**:
    1. Seed section A with stroke `s1`, section B empty.
    2. Perform entity-level cross-section move of `s1` from A to B.
    3. Insert a new remote Mac stroke `s2` into section B (and optionally `s3` into section A).
    4. Unmount section A (simulate scrolling A offscreen so `views[A] == nil`).
    5. Execute Undo.
    6. Assert in SQLite: `s1` is back in section A with its original coordinates (`deleted == false`), `s2` in section B and `s3` in section A are **both intact and live**, and Redo moves `s1` back to section B cleanly without disturbing `s2` or `s3`.
  - Test Undo/Redo of Paste, Duplicate, Delete, Recolor, and multi-section Paint with concurrent remote strokes.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## PS-018 · Bulk erasure repeatedly copies the accumulated stroke IDs

**Low · Confirmed · Sync performance** — Primary: [src/lib/sync.ts](../../src/lib/sync.ts) (near line 576)

### Problem & Root Cause

- In [src/lib/sync.ts](../../src/lib/sync.ts) (line 576), inside `emitRemoteActivity`:
  ```ts
  if (e.kind === 'stroke' && e.deleted) erased.set(e.notebookId, [...(erased.get(e.notebookId) ?? []), e.id]);
  ```
- On every erased stroke in the same notebook, `[...(erased.get(e.notebookId) ?? []), e.id]` allocates a brand-new array and copies all previously accumulated IDs.
- For a single-notebook batch of $N = 1{,}000$ remote tombstones, this performs $\frac{N(N-1)}{2} = 499{,}500$ element copies and 1,000 intermediate array allocations on the browser's main UI thread.

### Affected Callers & Edge Cases

- Callers: `syncOnce` (line 407) and `applyRows` (line 544) in [src/lib/sync.ts](../../src/lib/sync.ts), plus direct unit tests in [tests/remote-ink-erased.test.ts](../../tests/remote-ink-erased.test.ts).
- Exact payload contract: `emitActivity` must still receive `erased: string[]` in the exact arrival order of `applied` when at least one stroke was erased for that notebook, and omit the `erased` key when no strokes were erased for that notebook.

### Implementation Plan

- Replace line 576 in [src/lib/sync.ts](../../src/lib/sync.ts) with in-place `push`:
  ```ts
  if (e.kind === 'stroke' && e.deleted) {
    let ids = erased.get(e.notebookId);
    if (!ids) { ids = []; erased.set(e.notebookId, ids); }
    ids.push(e.id);
  }
  ```

### Verification & Regression Tests

- Add a test in [tests/remote-ink-erased.test.ts](../../tests/remote-ink-erased.test.ts):
  - Feed a single-notebook batch of 1,000 remote stroke tombstones into `emitRemoteActivity`.
  - Assert the emitted activity payload contains all 1,000 IDs in exact order, and record comparable before/after timing in Handoff.
- Run: `npx vitest run tests/remote-ink-erased.test.ts`

---

## PS-095 · Freehand lasso tests every polygon edge on every scanline

**Medium · Confirmed · Web ink selection** — Primary: [src/ink/geometry.ts](../../src/ink/geometry.ts) (near line 105)

### Problem & Root Cause

- In [src/ink/geometry.ts](../../src/ink/geometry.ts) (lines 102–113), `loopTester(poly, minY, maxY)` builds scanlines one page unit apart by looping over **every polygon edge for every scanline**:
  ```ts
  const h = Math.ceil(maxY - minY) + 1;
  for (let r = 0; r < h; r++) {
    const y = minY + r + 0.5;
    const xs: number[] = [];
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if (yi > y !== yj > y) xs.push(((xj - xi) * (y - yi)) / (yj - yi) + xi);
    }
    rows.push(Float64Array.from(xs).sort());
  }
  ```
- Complexity is $O(h \cdot |poly|)$: on a tall page with $h = 1{,}500$ rows and a 600-point freehand lasso, it executes ~900,000 edge tests even though each short thinned edge (`LASSO_STEP = 2`) only spans 1–3 scanlines!
- In the CSV Chromium benchmark (5,000 strokes, 600-point loop, M5 Pro DPR 2), release-to-select took **28.2 ms** (missing a 16.6 ms 60 Hz frame) vs **1.7 ms** when inverting the loop to iterate edges first and visit only the scanlines each edge intersects.

### Affected Callers & Edge Cases

- **Exact half-open crossing rule preservation**: The current crossing predicate is `yi > y !== yj > y` at `y = minY + r + 0.5` for integer `r` in `[0, h - 1]`.
  - When inverting the loop to iterate edges `(xi, yi) -> (xj, yj)` first:
    - **Horizontal edges (`yi === yj`)**: `yi > y !== yj > y` is always `false`, so skip immediately (`if (yi === yj) continue;`).
    - **Exact row index bounds**: Let `yLo = Math.min(yi, yj)` and `yHi = Math.max(yi, yj)`. We need all integers `r` in `[0, h - 1]` such that `yLo < minY + r + 0.5 <= yHi` (Wait: check carefully! `yi > y !== yj > y` is true iff `yLo <= y < yHi`! Let's verify: if `yLo === y`, then `yLo > y` is `false` and `yHi > y` is `true` -> `false !== true` -> **TRUE**! If `yHi === y`, then `yLo > y` is `false` and `yHi > y` is `false` -> **FALSE**! That half-open `[yLo, yHi)` rule is what prevents double-counting shared vertices!).
    - Therefore, `r` satisfies `yLo <= minY + r + 0.5 < yHi`, which means:
      - `rStart = Math.max(0, Math.ceil(yLo - minY - 0.5))`
      - `rEnd = Math.min(h - 1, Math.ceil(yHi - minY - 0.5) - 1)` (strictly `< yHi`: verify boundary when `yHi - minY - 0.5` is an exact integer, e.g., `3.0` -> `Math.ceil(3.0) - 1 = 2`, so `minY + 2 + 0.5 < yHi`, whereas `r = 3` gives `y === yHi`, excluded!).
    - Double-check with `if (yi > y !== yj > y)` or exact arithmetic so floating-point rounding at boundary scanlines can **never** differ by even 1 ULP from the original condition!
- **Sorting each scanline**: Only sort non-empty `xs` arrays (in-place `xs.sort((a, b) => a - b)` or convert to `Float64Array` only if needed; plain `number[]` or `Float64Array` works identically with the binary search). Empty rows can stay `undefined` / empty so `if (!row || !row.length) return false;` short-circuits immediately.
- **Both selection modes**: `lassoStrokes` uses `inLoop` for both `"enclose"` and `"touch"` modes, and `lassoImages` (if present in `controller.ts`) may also depend on `geometry.ts` exports.

### Implementation Plan

1. **Invert `loopTester` in [src/ink/geometry.ts](../../src/ink/geometry.ts) (lines 102–126)**:
   - Allocate `const buckets: number[][] = Array.from({ length: h }, () => []);` (or lazily allocate `buckets[r]` on first push to avoid empty-array churn on tall pages).
   - Iterate each edge `i = 0 .. poly.length - 1` (`j = (i === 0 ? poly.length - 1 : i - 1)`):
     - If `yi === yj`, `continue`.
     - Compute `yLo = Math.min(yi, yj)`, `yHi = Math.max(yi, yj)`.
     - Compute `rStart = Math.max(0, Math.floor(yLo - minY - 0.5))` and `rEnd = Math.min(h - 1, Math.ceil(yHi - minY - 0.5))` (a 1-row conservative bracket), and inside that tiny 1–3 row loop still check the exact original predicate `if (yi > y !== yj > y)` before pushing `((xj - xi) * (y - yi)) / (yj - yi) + xi` (or precompute `invDy = (xj - xi) / (yj - yi)`). This guarantees **bit-for-bit identical** crossings to the original algorithm while visiting only the $O(1)$ rows each edge actually spans!
   - Sort each populated row ascending (`Float64Array.from(b).sort()` or `b.sort((a, b) => a - b)`).
   - Keep the lookup binary search identical.

### Verification & Regression Tests

- Add tests in [tests/lasso-circle.test.ts](../../tests/lasso-circle.test.ts) (or a dedicated test block):
  - Compare `lassoStrokes` results against a reference `pointInPolygon`-based / brute-force scanline implementation across **both** `"enclose"` and `"touch"` modes on:
    - 100+ deterministic concave and self-intersecting polygons,
    - Polygons with exact horizontal edges and vertices landing on `minY + k + 0.5` scanline boundaries,
    - Tall pages (e.g., `maxY - minY > 3000`) with 5,000 strokes and a 600-point loop.
  - Benchmark release-to-select on the 5,000-stroke / 600-point fixture and record comparable before/after timings in Handoff.
- Run: `npx vitest run tests/lasso-circle.test.ts tests/lasso-move.test.ts tests/lasso-rect-copy.test.ts tests/lasso-resize.test.ts`

---

## Step-Wide Verification Gate

```bash
npm run typecheck
npx vitest run tests/remote-ink-erased.test.ts tests/lasso-circle.test.ts tests/lasso-move.test.ts tests/lasso-rect-copy.test.ts tests/lasso-resize.test.ts
npm test
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
```

Two-device check against local Worker (`npm run serve:devices`, then):

```bash
npm run check:devices
```

## Handoff

- [ ] PS-050 — record outcome, changed paths, test commands/results, and any pending checks.
- [ ] PS-018 — record outcome, changed paths, test commands/results, and any pending checks.
- [ ] PS-095 — record outcome, changed paths, test commands/results, and any pending checks.

[Previous step](11-ink-persistence-and-eraser-convergence.md) · [Next step](13-ink-rendering-and-live-statistics.md)
