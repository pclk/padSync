# 11 · Ink persistence and eraser convergence

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step closes four high-impact ink correctness bugs spanning web stroke persistence (`PS-024`), two-device web erasing (`PS-002`), native PencilKit provisional erase reconciliation (`PS-052`), and native rendering of strokes edited on Mac (`PS-054`):

- **Builds on**: [04 · Native storage and editor save failures](04-native-storage-and-editor-save-failures.md) (which addressed native stroke write-failure tracking in `SectionView.swift` `PS-039`), [06 · Native and web sync test coverage](06-native-and-web-sync-test-coverage.md), and [07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md)–[09 · Native sync lifecycle](09-native-sync-lifecycle.md).
- **Enables**: [12 · Lasso selection and undo](12-lasso-selection-and-undo.md) (entity-level native lasso undo and fast freehand lasso) and [13 · Ink rendering and live statistics](13-ink-rendering-and-live-statistics.md).
- **Cross-cutting invariants**:
  - **Visible canvas == persisted store == remote peer**: Neither a rejected IndexedDB write (`PS-024`), a broken web eraser gesture (`PS-002`), a PencilKit near-miss/cancelled provisional erase (`PS-052`), nor a stale `pk` blob after a Mac recolor/resize (`PS-054`) may leave the visible ink disagreeing with local storage or the peer device.
  - **Two-device verification**: Per [AGENTS.md](../../AGENTS.md) and [scripts/two-device/README.md](../../scripts/two-device/README.md), run `node scripts/two-device/ink.mjs` (twice with fresh profiles) and `npm run check:devices` against a local Worker.

Check visible ink, persisted stroke IDs and peer state. Include a rejected web write and a native erase that produces no PencilKit change.

## Key Files & References

- **Web ink**: [src/ink/controller.ts](../../src/ink/controller.ts) (`InkController.down`, `InkController.move`, `InkController.commitInk`, `InkController.eraseAlong`, `InkController.commitErase`, `InkController.recolorSelection`, `InkController.scaleSelection`, `InkController.transformSelection`, `InkController.restyleSelection`, `pending`), [src/ink/geometry.ts](../../src/ink/geometry.ts) (`hitStrokes`), [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) (keyboard shortcuts `p`/`e`, `controller.setTool`, save failure banner/toast)
- **Two-device harness**: [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs), [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs)
- **Native ink**: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (`canvasViewDidBeginUsingTool`, `canvasViewDidEndUsingTool`, `canvasViewDrawingDidChange`, `eraserMoved`, `erased`, `entities`, `idsByKey`), [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) (`StrokeCodec.stroke`, `StrokeCodec.original`, `StrokeCodec.data`)
- **Existing tests & docs**: [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts), [tests/live-ink.test.ts](../../tests/live-ink.test.ts), [tests/lasso-resize.test.ts](../../tests/lasso-resize.test.ts), [tests/native-strokes.test.ts](../../tests/native-strokes.test.ts), [tests/remote-ink-erased.test.ts](../../tests/remote-ink-erased.test.ts), [ios/PadSyncTests/StrokeCodecTests.swift](../../ios/PadSyncTests/StrokeCodecTests.swift), [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift), [scripts/two-device/README.md](../../scripts/two-device/README.md)

---

## PS-024 · A rejected write silently drops the drawn stroke

**High · Confirmed · Web ink** — Primary: [src/ink/controller.ts](../../src/ink/controller.ts) (near line 880)

### Problem & Root Cause

- In [src/ink/controller.ts](../../src/ink/controller.ts) (lines 876–890), `commitInk` executes:
  ```ts
  const stroke = newEntity<"stroke", StrokeData>("stroke", this.notebookId, g.sec.id, g.data, g.id);
  this.cb.onCommit?.(g.sec.id, g.data, stroke.id);
  const path = strokePath(g.data);
  this.pending.set(stroke.id, { data: g.data, path, sec: g.sec, until: performance.now() + 1500 });
  const [saved] = await putEntities([stroke]);
  seedPath(saved, path);
  ...
  this.undo.push({ label: "stroke", undo: () => setDeleted([id], true), redo: () => setDeleted([id], false) });
  ```
- When `putEntities([stroke])` rejects (e.g., `QuotaExceededError`, Safari IndexedDB `UnknownError`/`AbortError`, or storage pressure):
  1. The rejection is unhandled (called from `void this.commitInk(g)`), so the user gets **no feedback**.
  2. `this.pending.set(stroke.id, { ..., until: performance.now() + 1500 })` expires after 1.5 seconds, so the stroke **vanishes from the canvas** after briefly looking saved!
  3. `this.undo.push(...)` is never reached, and the `stroke` entity (`g.id` + `g.data`) is discarded with no retry mechanism.

### Affected Callers & Edge Cases

- **Overlay rendering (`this.pending`)**: Check where `this.pending` is drawn and pruned in [src/ink/controller.ts](../../src/ink/controller.ts) (likely in `drawOverlay` / `ack`). A failed stroke must stay visible in a recoverable pending/failed map (without a 1,500 ms expiry!) until it either succeeds on retry or the user explicitly dismisses/discards it.
- **Original ID preservation**: Retrying MUST reuse the exact original `stroke.id` (`g.id`) so a retried write cannot create duplicate strokes (even if an earlier write actually committed before throwing a transient error, or if live ink already advertised `g.id` to a peer!).
- **Multiple failed strokes**: Several strokes may fail in succession while storage is full; preserve all of them in order and retry the entire failed batch cleanly (clearing each stroke from the failed queue only once its `putEntities` succeeds).
- **Undo registration & activity**: Register the undo step and `seedPath` / `emitActivity` / `logEvent` once the retry succeeds.
- **Unmounting / switching notebooks**: Surface the save failure clearly via a callback on `InkCallbacks` (e.g., `onSaveError?: (failedCount: number, retry: () => Promise<boolean>, error: unknown) => void`) so [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) displays a visible warning banner with a **Retry save** button (and clears the banner when retry succeeds).

### Implementation Plan

1. **Maintain a recoverable failed-stroke queue in `InkController`** ([src/ink/controller.ts](../../src/ink/controller.ts)):
   - Add `private failed = new Map<string, { entity: StrokeEntity; path: Path2D | null; sec: SectionHandle }>()` (rendered on the overlay alongside `pending`, with no 1,500 ms expiry).
   - Wrap `await putEntities([stroke])` in `commitInk` with `try / catch`:
     - On success: `seedPath(saved, path)`, emit activity, push undo, log event (existing behavior).
     - On failure: remove the expiring `pending` entry, store `{ entity: stroke, path, sec: g.sec }` in `this.failed`, request a frame so the stroke stays visibly rendered, and notify `this.cb.onSaveError?.(this.failed.size, error)`.
   - Add `async retryFailedWrites(): Promise<boolean>`:
     - Snapshot `[...this.failed.values()]`, call `await putEntities(entries.map(e => e.entity))` using each stroke's **original ID**.
     - On success: delete those IDs from `this.failed`, call `seedPath`, emit activity, push undo entry (for the recovered IDs), notify `this.cb.onSaveError?.(0)` / clear error state, and return `true`.
     - On failure: leave entries in `this.failed`, notify `this.cb.onSaveError`, and return `false`.
2. **Surface save failure + Retry UI in `NotebookEditor.tsx`** ([src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx)):
   - Wire `onSaveError` to show a persistent non-blocking banner/toast (`"Could not save N stroke(s) — storage full or unavailable"`) with a **Retry** action calling `controller.retryFailedWrites()`.
   - Also attempt an automatic background retry on the next successful stroke or when `retryFailedWrites` is invoked.

### Verification & Regression Tests

- Add tests in [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts):
  - Mock `putEntities` to reject once with `QuotaExceededError`. Draw a stroke through `InkController`.
  - Assert:
    - The stroke remains in the controller's recoverable failed state past 2,000 ms (does not disappear after 1,500 ms).
    - `onSaveError` was invoked with count `1`.
  - Restore `putEntities` to succeed, call `retryFailedWrites()`.
  - Assert:
    - The stroke is persisted in IndexedDB with its **exact original ID** (count === 1, no duplicate).
    - Undo removes that stroke, redo restores it, and `onSaveError` clears (`0`).
- Run: `npx vitest run tests/ink-regressions.test.ts`

---

## PS-002 · The two-device eraser scenario leaves live strokes on both devices

**High · Confirmed · Web ink / device tests** — Primary: [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) (near line 68)

### Problem & Root Cause

- In two repeated local runs of `node scripts/two-device/ink.mjs` (lines 64–72 and 88–103), drawing on the Chromium touch `ipad` profile reached the `mac` profile in ~1.2 s, **but after the erase gesture (`ipad.page.keyboard.press("e"); await drag(ipad.page, 200, 40)`), BOTH clients held TWO undeleted strokes** — and the while-down assertion (line 101) also failed both times!
- Notice the smoking-gun clue: there were **two** undeleted strokes after 1 draw + 1 erase gesture! That means the second `drag` either:
  1. Ran while `InkController.tool.kind` was still `"pen"` instead of `"eraser"` (e.g., `ipad.page.keyboard.press("e")` did not reach `NotebookEditor`'s `keydown` handler at [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) line 852, or focus was on an input/button, or `setTool` React state hadn't flushed to `controller.setTool` before `drag` began, or `tool` in `onKey` closure was stale / overridden by a synced setting), OR
  2. `hitStrokes` missed the stroke coordinates (e.g., `drag` steps 30 vs 40 changes `Math.sin(i / 3) * 20` phase vs `x` coordinate — though that alone would leave 1 stroke, NOT 2; having 2 strokes specifically proves a second stroke was *drawn* instead of erased!).
- Until the exact root cause in the Chromium touch profile (and whether it affects real keyboard/tool-rail switching or only the harness) is traced and fixed, the release check cannot verify erasing at all.

### Affected Callers & Edge Cases

- **Inspect BEFORE changing anything**: Instrument the scenario to log on the `ipad` page right before and during step 2 (`erase`):
  - Active `document.activeElement` when `keyboard.press("e")` fires,
  - Selected tool in UI AND `controller.tool.kind`,
  - Pointer type (`mouse` vs `pen` vs `touch` — note `devices.mjs` sets `hasTouch: true` while `ink.mjs` drives `page.mouse.*`),
  - Local hit-test coordinates `(x, y)` vs stored stroke `pts` bounding box,
  - Whether `down()` entered `kind === "eraser"` or the `else` (ink) branch at [src/ink/controller.ts](../../src/ink/controller.ts) lines 368–375.
- **Check `NotebookEditor.tsx` tool-switching & `useStoredState` / `device-settings` races**:
  - In [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) line 854, `if (k) setTool({ ...tool, kind: k });` updates React state, and a `useEffect` propagates `tool` to `controller.setTool(tool)`. Check if `startDeviceSettings` (or a remote prefs restore from Step 10) or `useEffect` ordering can revert `tool.kind` back to `"pen"`, or if `keyboard.press("e")` isn't handled when the page isn't focused or in touch mode, or if `setTool` isn't synchronous with `controller`.
- **While-down erase propagation**: Once local erasing actually enters `eraseAlong` ([src/ink/controller.ts](../../src/ink/controller.ts) line 892), verify `setDeleted(ids, true)` -> `putEntities` -> `requestEditSync()` (`editSyncMs: 0`) fires immediately *while the pointer is still down* (note `setGesture` at line 334 specifically sets `setInking(g !== null && g.type !== "erase")` so `runSync` does NOT hold erase sync for `isInking()`!).

### Implementation Plan

1. **Diagnose local deletion first** (do not guess about sync propagation until local deletion is verified):
   - Run `node scripts/two-device/ink.mjs` against `npm run serve:devices` with temporary diagnostic logging of `document.activeElement`, `tool.kind`, `controller.tool.kind`, `pointerType`, stroke count before/after `keyboard.press("e")` and `drag`, and `eraseAlong` hits.
2. **Fix the confirmed root cause**:
   - If the bug is in the app (e.g., `NotebookEditor.tsx` shortcut handling, stale closure in `onKey`, `setTool` race with `controller.setTool` or `device-settings`, or `hitStrokes` coordinate mismatch): fix it in the app source and add a unit test in [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts).
   - If the bug is in [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) (e.g., `drag(ipad.page, 200, 40)` sine wave phase or pressing `"e"` before focus/tool switch settles): fix both any app-side fragility AND make `ink.mjs` assert the selected tool state before erasing and check exact target stroke ID tombstoning.
3. **Verify while-down propagation**: Confirm step 4 in `ink.mjs` tombstones the target stroke ID locally and on the Mac *before* `ipad.page.mouse.up()`.

### Verification & Regression Tests

- Add a unit/component test in [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts) reproducing the exact root cause once identified (including verifying that pressing `"e"` switches `InkController` to `"eraser"` and dragging tombstones the stroke immediately while down, without creating a second stroke).
- Run `node scripts/two-device/ink.mjs` **twice** with fresh profiles against `npm run serve:devices`:
  - Verify all 4 checks pass on both runs, including target stroke ID tombstoned locally and remotely, and erased on Mac before `mouse.up()`.
- Record whether physical Apple Pencil behavior was verified or remains pending in Handoff.

---

## PS-052 · A provisional erase can persist when PencilKit leaves the drawing unchanged

**High · Risk · Native erasing** — Primary: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (near line 472)

### Problem & Root Cause

- In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift):
  - During an eraser drag, `eraserMoved(_ points:)` (lines 567–611) performs hit-testing against `canvas.drawing.strokes`, immediately writes `e.deleted = true` to SQLite (`context.database.save(writes)`), stores `erased[key] = e`, removes `entities[e.id]` / `known[e.id]`, and calls `context.sync.requestEditSync()` so the Mac sees the erase before the Pencil lifts.
  - The recovery path for strokes that PencilKit ultimately *kept* (near miss, cancelled gesture, palm rejection, or system gesture interruption) lives **exclusively inside `canvasViewDrawingDidChange(_:)`** (lines 496–502):
    ```swift
    if entities[id] == nil, var back = erased[key], back.id == id {
        erased[key] = nil
        back.deleted = false
        back.data = StrokeCodec.data(for: stroke, device: device)
        writes.append(back)
        edited = true
    }
    ```
- If the eraser gesture ends or is cancelled **without PencilKit actually removing any stroke** (a near miss where `eraserMoved`'s radius slightly exceeded PencilKit's eraser hit, or a cancelled touch), PencilKit **never calls `canvasViewDrawingDidChange`**.
- `canvasViewDidEndUsingTool(_:)` (lines 472–477) does **not** reconcile `erased` against `canvas.drawing.strokes`! As a result:
  - The stroke stays visible in `canvas.drawing` on the iPad,
  - While SQLite and the remote Mac hold `deleted = true`!
  - Reopening the page on iPad makes the stroke disappear.

### Affected Callers & Edge Cases

- **Real erases vs provisional erases**: `erased: [StrokeCodec.Key: Entity]` is also used for **undo of an erase** (lines 511–520), so do NOT blindly restore every entry in `erased`! Track **provisional** erase IDs/keys separately (e.g., `private var provisionalErased: Set<StrokeCodec.Key> = []`, populated in `eraserMoved` and cleared in `canvasViewDrawingDidChange` or on reconciliation).
- **Callback ordering**: PencilKit can invoke `canvasViewDidEndUsingTool` either *before* or *after* `canvasViewDrawingDidChange` depending on iPadOS version and cancellation path.
  - If `canvasViewDidEndUsingTool` fires *before* `canvasViewDrawingDidChange`, reconciling synchronously inside `canvasViewDidEndUsingTool` might restore a stroke milliseconds before PencilKit removes it (causing a brief un-delete + re-delete churn).
  - Reconciling on the next run-loop turn (e.g., `Task { @MainActor [weak self] in ... }` or checking `canvas.drawing.strokes` after a minimal yield if `canvasViewDrawingDidChange` hasn't cleared `provisionalErased`) AND also reconciling if `eraserMoved(nil)` (touch ended/cancelled) fires guarantees zero churn for normal erases and 100% recovery when `canvasViewDrawingDidChange` never arrives!
- **Concurrent remote erase**: If a remote device legitimately erased that stroke while the gesture was active, `reconcileProvisionalErases()` should only restore keys still present in `canvas.drawing.strokes` AND still tracked in `provisionalErased`.

### Implementation Plan

1. **Track provisional erases separately from confirmed undoable erases** in [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift):
   - Add `private var provisionalErased: [StrokeCodec.Key: Entity] = [:]` (populated alongside `erased[key] = e` in `eraserMoved`, line 599).
   - Clear `provisionalErased.removeAll()` at the end of `canvasViewDrawingDidChange` (since PencilKit has now delivered the authoritative drawing diff).
2. **Reconcile provisional erases when the tool gesture ends or cancels** (`canvasViewDidEndUsingTool` line 472, and when `eraserMoved(nil)` ends/cancels):
   - Schedule `reconcileProvisionalErases()` on `@MainActor` (after yielding one turn so a pending `canvasViewDrawingDidChange` runs first).
   - In `reconcileProvisionalErases()`: if `provisionalErased.isEmpty`, return immediately. Otherwise, scan `canvas.drawing.strokes`; for any stroke whose `key` is in `provisionalErased` and whose `entities[back.id] == nil`:
     - Restore `back.deleted = false`, `back.data = StrokeCodec.data(for: stroke, device: device)`, remove from `erased[key]`, save via `context.database.save(restored)`, update `entities` and `known`, and call `context.sync.requestEditSync()`.
   - Clear `provisionalErased.removeAll()`.
3. **Make reconciliation unit-testable**: Extract the pure reconciliation diff helper (comparing `provisionalErased` against current `canvas.drawing.strokes` keys) so unit tests can exercise near-miss and cancellation without requiring hardware Pencil input.

### Verification & Regression Tests

- Add unit tests in [ios/PadSyncTests/InkMergeTests.swift](../../ios/PadSyncTests/InkMergeTests.swift) (or a new test in `ios/PadSyncTests/`):
  - Simulate a provisional erase followed by `canvasViewDidEndUsingTool` **without** `canvasViewDrawingDidChange`: assert the stroke is restored in SQLite (`deleted == false`), `entities[id]` and `known[id]` are repopulated, and `requestEditSync()` is triggered.
  - Simulate a normal erase where `canvasViewDrawingDidChange` fires with the stroke removed: assert `provisionalErased` is cleared and no spurious restore write occurs.
- Record physical Apple Pencil near-miss and gesture-cancellation check as pending if hardware is not attached during automated runs.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## PS-054 · Mac edits to native ink can be masked by the retained PencilKit payload

**Medium · Confirmed · Native ink rendering** — Primary: [ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) (near line 72)

### Problem & Root Cause

- When the iPad saves a PencilKit stroke, `StrokeCodec.data(for:device:)` ([ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) lines 121–133) embeds `"pk"` (base64-encoded single-stroke `PKDrawing`) and `"pkAt"` (`[pts[0], pts[1]]`).
- When the Mac (web editor) recolors or resizes that stroke via `recolorSelection` or `scaleSelection`/`transformSelection` ([src/ink/controller.ts](../../src/ink/controller.ts) lines 761–807), `restyleSelection` merges only `{ color }` or `{ pts, size }` onto `r.data` — **leaving the original `"pk"` and `"pkAt"` fields intact**!
- When the iPad decodes that updated stroke in `StrokeCodec.stroke(id:data:)` ([ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift) lines 44, 72–80):
  ```swift
  private static func original(_ data: JSONValue, pts: [Double]) -> PKStroke? {
      guard let encoded = data["pk"]?.string, let at = data["pkAt"]?.array, ...
      let dx = pts[0] - ax, dy = pts[1] - ay
      if dx != 0 || dy != 0 { stroke.transform = stroke.transform.concatenating(CGAffineTransform(translationX: dx, y: dy)) }
      return stroke
  }
  ```
  `original(...)` returns the **old `PKStroke` with its original color, original size, and unscaled geometry** (applying only a translation `dx, dy` based on `pts[0], pts[1]`), completely masking the Mac's recolor and resize edits!

### Affected Callers & Edge Cases

- **Mac translation-only lasso move (`commitDrag` in `src/ink/controller.ts`)**: A pure drag-move on Mac still preserves `"pk"` faithfully because `original(...)` translates the PencilKit stroke by `(dx, dy)`. We want to KEEP lossless `pk` fidelity for pure moves and untouched iPad strokes!
- **Mac recolor (`recolorSelection`)**: Changing `color` on Mac can either:
  - Update `pk` color on iOS decode (e.g., `stroke.ink = PKInk(stroke.ink.inkType, color: UIColor(hex: data["color"]?.string) ?? stroke.ink.color)` when `data["color"]` differs from `stroke.ink.color.hex`) **AND/OR**
  - Clear/invalidate `pk` when portable geometry changes (resize/stretch).
- **Mac resize / stretch (`scaleSelection`, `transformSelection`)**: Web resize can be non-uniform (`kx !== ky`) or uniform (`kx === ky`), modifying `pts` and `size`.
  - If web clears `pk` and `pkAt` (e.g., `pk: undefined, pkAt: undefined`) when `transformSelection` / `scaleSelection` modifies `pts`/`size`, then iOS automatically rebuilds the stroke from the updated portable `pts`, `size`, and `color`!
  - **Defense in depth on iOS (`StrokeCodec.original`)**: Even if an older web client (or existing stored row) modified `color`, `size`, or `pts` without clearing `pk`, `StrokeCodec.original` should:
    1. Check whether `data["color"]` differs from `stroke.ink.color.hex` — if so, apply the new color to `stroke.ink` (preserving the exact PencilKit path/texture while honoring the recolor!).
    2. Check whether `pts` no longer matches a pure translation of the `PKStroke` (e.g., compare `pts` end-point / span or `size` against the `PKStroke`'s encoded bounds/size within a small tolerance; or compare against a `pkSize` / `pkSpan` / `pts` last point). If `pts` was scaled/stretched or `size` changed significantly, return `nil` from `original(...)` so `StrokeCodec.stroke` rebuilds from the authoritative portable `pts`, `size`, and `color`!
- **Web `restyleSelection` undo/redo**: Note that `restyleSelection` in [src/ink/controller.ts](../../src/ink/controller.ts) line 825 records `before = pick(r.data, Object.keys(after))`. If `transformSelection` sets `pk: undefined, pkAt: undefined`, `before` will automatically capture the previous `pk` and `pkAt`, so undoing a resize on Mac even restores the original `pk`!

### Implementation Plan

1. **Web side ([src/ink/controller.ts](../../src/ink/controller.ts))**:
   - In `transformSelection` (line 788): include `pk: undefined, pkAt: undefined` in the stroke patch so any Mac resize/stretch explicitly invalidates the stale PencilKit blob (and undo restores it cleanly via `restyleSelection`).
   - In `recolorSelection` (line 761): either keep `pk` (and let iOS apply `data["color"]` onto `stroke.ink`) or invalidate `pk`; updating `stroke.ink` on iOS is even better because a recolored iPad stroke keeps its native Apple Pencil texture/tilt!
2. **Native side ([ios/PadSync/Notebook/StrokeCodec.swift](../../ios/PadSync/Notebook/StrokeCodec.swift))**:
   - In `StrokeCodec.original(_:pts:)`:
     - If `data["color"]?.string` parses to a `UIColor` whose `.hex` differs from `stroke.ink.color.hex`, update `stroke.ink = PKInk(stroke.ink.inkType, color: newColor)`.
     - Verify geometry/size consistency: check that the last sample `(pts[pts.count - 6], pts[pts.count - 5])` translated by `(-dx, -dy)` matches the `PKStroke`'s end point within a reasonable tolerance (e.g., 4 pt) AND that `data["size"]` matches the `PKStroke`'s implied size (or store `pkSpan` / `pkSize` in `StrokeCodec.data` for exact comparison, falling back to end-point check for legacy rows). If portable geometry or size diverged, return `nil` so `StrokeCodec.stroke` rebuilds from portable `pts`, `size`, and `color`.

### Verification & Regression Tests

- Add tests in [ios/PadSyncTests/StrokeCodecTests.swift](../../ios/PadSyncTests/StrokeCodecTests.swift):
  - Encode a `PKStroke` via `StrokeCodec.data(for:device:)`.
  - **Recolor test**: Mutate `data["color"] = .string("#dc2626")` while leaving `pk` intact. Decode via `StrokeCodec.stroke(id:data:)` and assert `decoded.ink.color.hex == "#dc2626"`.
  - **Resize test (with `pk` cleared AND with legacy `pk` retained)**: Scale `pts` by 2× and `size` by 2×. Decode via `StrokeCodec.stroke(id:data:)` and assert the decoded stroke's render bounds width/height scale ~2× rather than staying at the original `pk` size.
  - **Pure move test**: Translate `pts` by `(+40, +60)` while keeping `pk` intact. Assert the `pk` original is still used and translated by `(+40, +60)`.
- Add a test in [tests/lasso-resize.test.ts](../../tests/lasso-resize.test.ts) verifying `transformSelection` / `scaleSelection` clears `pk` and `pkAt` on native strokes and restores them on undo.
- Run:
  ```bash
  npx vitest run tests/lasso-resize.test.ts tests/native-strokes.test.ts
  xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
  ```

---

## Step-Wide Verification Gate

```bash
npm run typecheck
npx vitest run tests/ink-regressions.test.ts tests/lasso-resize.test.ts tests/native-strokes.test.ts tests/live-ink.test.ts tests/remote-ink-erased.test.ts
npm test
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
```

Two-device check against local Worker (`npm run serve:devices`, then):

```bash
node scripts/two-device/ink.mjs
node scripts/two-device/ink.mjs
npm run check:devices
```

> **Carried from Step 02:** `.github/workflows/ci.yml` runs `live.mjs` and `ink.mjs` in a non-gating "Timing checks" step. Once PS-002 passes, move them into the gating "Two-device checks" step (or run `npm run check:devices`).

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/ink-regressions.test.ts tests/lasso-resize.test.ts tests/native-strokes.test.ts tests/live-ink.test.ts tests/remote-ink-erased.test.ts tests/ink-save-failure.test.ts` ✓; `npm test` ✓ (136 files, 1287 tests); iOS `xcodebuild … test` ✓ (166 tests; new `ios/PadSyncTests/InkConvergenceTests.swift`: 2 erase tests, 3 codec tests); after `npm run build` + `npm run serve:devices`: `node scripts/two-device/ink.mjs` twice — 8 ✓ each; `check` 7 ✓, `subagents` 11 ✓, `cards` 3 ✓, `cards-phone` 5 ✓, `native-web` 5 ✓. The carried CI note is done: `.github/workflows/ci.yml` now runs `ink.mjs` in the gating two-device step (`actionlint` ✓); `live.mjs` stays non-gating — its start-following check sits at ≈3030 ms against 3000 ms (not an item of this step).

- [x] PS-024 — Fixed. `InkController.commitInk` catches a refused `putEntities`: the stroke leaves the 1.5 s overlay for a `failed` map that is painted every frame with no expiry, and `onSaveError(waiting, error)` reports it. `retryFailedWrites()` saves all waiting strokes in order under their original ids, then seeds their paths, logs them and pushes their undo steps; a later stroke that saves retries them too. `NotebookEditor` shows a red "Couldn't save N strokes … Retry save" bar while any wait. Paths: `src/ink/controller.ts`, `src/components/NotebookEditor.tsx`. Tests (`tests/ink-save-failure.test.ts`): a stroke refused with `QuotaExceededError` is still waiting 2.5 s later, `onSaveError` got 1; retry stores exactly that id once, reports 0, and undo/redo erase and restore it; two refused strokes are saved when a third stroke saves ✓.
- [x] PS-002 — Root cause found and fixed (app, plus harness). Instrumenting the run showed the `e` keydown landing on the chat composer's `<textarea>`: on the iPad-sized page the chat panel (x ≥ 1017) overlays the right of the section, the test's stroke ends under it with the pointer captured by the canvas, and on release Chromium fires `pointerenter` on the panel with no buttons down, which the composer took as the mouse arriving and focused itself. The shortcut then typed into the chat and the "erase" drag drew a second pen stroke (hence two live strokes). Fix: `Composer` ignores an enter within 400 ms of a pointer release that happened outside the panel (`focusOnEnter`, `src/components/chat/Composer.tsx`) — the same would happen to a mouse user finishing a stroke over the panel. `scripts/two-device/ink.mjs` now picks tools through `pickTool`, which checks `padsync.tool` and that focus isn't in a text box, asserts the erase drew nothing new, and checks the exact stroke ids deleted on the Mac (including while the eraser is down). Tests: `focusOnEnter` unit test ✓; `ink.mjs` twice, 8 ✓ each (erase while down reaches the Mac in 2–3 ms) ✓. Physical Apple Pencil: not involved in this web path; the native eraser is PS-052.
- [ ] PS-052 — Fixed in code. `SectionView` records the eraser's early erases in `provisionalErased` (as well as `erased`), clears them when PencilKit's drawing change arrives (`saveInk`), and otherwise reconciles 80 ms after the gesture ends (`canvasViewDidEndUsingTool`, or `eraserMoved(nil)` on a lift/cancel): strokes still on the canvas with that key and no live entity are written back as not deleted, re-entered in `entities`/`known`, and sent with `requestEditSync()`. A store reload is held back while an erase is provisional (it would otherwise remove the kept stroke from the canvas) and runs after the reconcile. Tests: a near miss (erased by `eraserMoved`, gesture ends with no drawing change) is restored in SQLite and stays on the canvas; a real erase (the drawing change removes it) stays deleted with no extra write ✓. **Pending:** physical Apple Pencil near-miss and gesture-cancellation check on an iPad.
- [x] PS-054 — Fixed on both sides. Web `transformSelection` (resize/stretch, also `scaleSelection`) sets `pk`/`pkAt` to undefined on strokes that have them, and undo restores them (`pick` captures both); a recolour keeps the copy. iOS `StrokeCodec.original` uses the kept PencilKit copy only when the row's last point is where a pure move would put the copy's end (±4 pt) — otherwise it rebuilds from `pts`, `size`, `color` — and applies a changed `color` onto the copy's ink. `StrokeData.pkAt` is typed. Tests: web — a resize drops `pk`/`pkAt` (size doubles) and undo brings them back; a recolour keeps `pk`; iOS — a recolour shows `#dc2626` on the original copy (same key), a 2× resize rebuilds wider with or without the stale copy, a pure move still uses the copy translated by (+40, +60) ✓.

[Previous step](10-settings-backup-and-shared-defaults.md) · [Next step](12-lasso-selection-and-undo.md)
