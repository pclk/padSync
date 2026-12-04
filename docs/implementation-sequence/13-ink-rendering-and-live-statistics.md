# 13 · Ink rendering and live statistics

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step removes two main-thread performance bottlenecks in the web notebook editor's ink pipeline:
1. **PS-084** eliminates per-stroke IndexedDB full-history reads triggered by hidden section statistics in `SidePanel`.
2. **PS-096** removes synchronous main-thread stalls when scrolling into cold, dense `InkTile` canvases by time-slicing missing `Path2D` outline generation before painting the complete tile in drawing order.

**Sequencing context:** Builds directly on Step 11 ([11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md)) and Step 12 ([12 · Lasso selection and undo](12-lasso-selection-and-undo.md)), which stabilized ink persistence, overlays, and lasso geometry. Keeping active-drawing latency and tile-painting crisp here also prepares clean baselines for Step 28 ([28 · Library and notebook navigation](28-library-and-notebook-navigation.md), PS-107 viewport virtualization).

**Cross-cutting invariants:**
- Measure **active drawing** (incremental `paintDelta` + `seedPath`) and **cold dense tile first paint** separately.
- Never alter final pixel output or stroke stacking order (highlighters first with `globalAlpha = 0.32` and `globalCompositeOperation = "multiply"`, then pen strokes, each ordered by `t0` with stable tie order).
- Synchronous callers of `paintStrokes` (`sectionPng` in `src/lib/export.ts`, `src/lib/concept-cards.ts`) must remain synchronous and unaffected.

## Key Files & References

- [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) — hosts `useLiveQuery` for `sectionStats` (lines 82–85) and renders `sectionActions` (lines 157–233, 279–297).
- [src/lib/export.ts](../../src/lib/export.ts) — `sectionStats(sectionId)` (lines 87–115) and `sectionPng` (lines 19–57).
- [src/ink/render.ts](../../src/ink/render.ts) — `strokePath`, `pathCache`, `cachedPath`, `seedPath`, `paintStroke`, `paintStrokes` (lines 120–197).
- [src/components/SectionView.tsx](../../src/components/SectionView.tsx) — `InkTile` (lines 337–428) and the zoom repaint scheduler `queueRepaint`/`runRepaints`/`scheduleSwaps` (lines 271–322).
- [src/ink/tiles.ts](../../src/ink/tiles.ts) — `TILE_H`, `tileScale`, `sameVersions`, `planTiles`, `paintDelta`.
- [src/ink/controller.ts](../../src/ink/controller.ts) — `seedPath` on commit, `ackPainted` handoff from live overlay to committed tile.
- [tests/sweep-client.test.ts](../../tests/sweep-client.test.ts) — existing `sectionStats` unit tests (lines 72–82).
- [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts) — existing web ink regression tests.
- [tests/zoom-memory.test.ts](../../tests/zoom-memory.test.ts) — existing tile scaling/memory tests.

## PS-084 · Hidden section statistics reread the full stroke history while drawing

**Medium · Confirmed · Web ink performance** — Primary: [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) (near line 83)

### Problem & Root Cause
In `SidePanel` ([src/components/SidePanel.tsx](../../src/components/SidePanel.tsx#L82-L85)), `stats` is subscribed unconditionally at the top level of the component:
```ts
const stats = useLiveQuery(
  () => (current ? sectionStats(current.id) : undefined),
  [current?.id, current?.hlc],
);
```
`SidePanel` remains mounted even when:
- the panel is collapsed (`p.shown === false`, which only applies `display: "none"` at line 238),
- the user is on the `chat`, `material`, `lecture`, or `study` tab (lines 261–278), or
- on desktop (`p.desktop === true`), the `section`/`contents` tab is open but the `actionsOpen` popover (lines 291–295) is closed.

Because `sectionStats(sectionId)` ([src/lib/export.ts](../../src/lib/export.ts#L96-L115)) queries `db.entities.where("[parentId+kind]").equals([sectionId, "stroke"]).toArray()` and `db.events.where("[sectionId+type]").equals([sectionId, "focus"]).count()`, Dexie's live query re-executes on **every stroke write, erase, or focus event** in the current section. That reads and deserializes every live and erased stroke (including full `pts` arrays) to compute `strokes`, `erased`, `inkMs`, `spanMs`, `firstAt`, and `focusEvents`, and forces a full `SidePanel` re-render on every pen lift—even when no statistics are on screen.

### Affected Callers & Edge Cases
- **Desktop vs. non-desktop visibility**:
  - On non-desktop (`!p.desktop`), `sectionActions` renders inside `<div className={tab === "section" || tab === "contents" ? ... : "hidden"}>` (lines 279–281). Using CSS `hidden` keeps children mounted; simply moving `useLiveQuery` into a child inside that `<div>` is **not** enough unless the child is conditionally mounted or gated on visibility.
  - On desktop (`p.desktop`), `sectionActions` renders only when `actionsOpen` is true inside the `section`/`contents` tab (lines 286–297).
- **Erased-stroke accounting**: `sectionStats` intentionally reads tombstoned (`deleted: true`) strokes so `erased`, `inkMs`, `spanMs`, and `firstAt` include erased work. Do not switch `sectionStats` to `liveChildren`.
- **Tab/panel toggling & section switching**: When the user opens the statistics UI (or switches `current` while it is open), stats must populate promptly without showing stale totals from a previous section.
- **`SidePanel` re-render isolation**: Moving the `useLiveQuery` subscription out of `SidePanel` into a dedicated child component (e.g., `SectionStatsGrid`) also prevents `ChatPanel`, `LecturePanel`, and `Outline` from re-rendering when stroke stats change while the popover/tab is open.

### Implementation Plan
1. Extract the statistics `<dl>` block ([src/components/SidePanel.tsx](../../src/components/SidePanel.tsx#L177-L186)) into a dedicated memoized child component (e.g., `SectionStatsView` accepting `sectionId`, `sectionHlc`, and `timeLimitMinutes`).
2. Compute a boolean `statsVisible`:
   - `p.shown !== false && (tab === "section" || tab === "contents") && (!p.desktop || actionsOpen)`
3. Only mount `SectionStatsView` when `statsVisible` is true (or gate its `useLiveQuery` so that when `!statsVisible`, the query callback returns `undefined` without touching `db.entities` or `db.events`—preferring conditional mounting so zero Dexie observers and zero hook state exist while hidden).
4. Keep `sectionStats` in [src/lib/export.ts](../../src/lib/export.ts#L96-L115) intact so erased strokes, `inkMs`, `spanMs`, and `focusEvents` remain exact whenever `SectionStatsView` mounts.
5. Verify `SidePanel` no longer imports or invokes `sectionStats` at the top level.

### Verification & Regression Tests
- Update or add tests in [tests/sweep-client.test.ts](../../tests/sweep-client.test.ts) (or a new `tests/side-panel-stats.test.ts`) using `fake-indexeddb` / Dexie spy on `db.entities.where` and `sectionStats`:
  - Mount `SidePanel` with `shown={false}` and with `shown={true}` on the `chat` tab; commit multiple strokes (including an erased stroke) to `current.id`; assert `sectionStats` is called **0 times**.
  - On desktop (`desktop={true}`), switch to `contents` tab with `actionsOpen={false}`; commit strokes; assert **0 calls**. Open the actions popover; assert `sectionStats` runs and displays accurate `strokes`, `erased`, `inkMs`, `spanMs`, and `focusEvents`.
  - On non-desktop (`desktop={false}`), switch to `section` tab; verify `sectionStats` runs, displays live + erased totals accurately, and stops firing again after switching back to `chat`.
- Run: `npx vitest run tests/sweep-client.test.ts` (and any new test file).

---

## PS-096 · Painting a dense tile generates all missing stroke outlines synchronously

**Medium · Confirmed · Web ink rendering** — Primary: [src/ink/render.ts](../../src/ink/render.ts) (near line 158)

### Problem & Root Cause
In [src/ink/render.ts](../../src/ink/render.ts#L152-L163), `cachedPath(s)` computes `strokePath(s.data)` synchronously on a `pathCache` miss (`toInput` filter chain -> `perfect-freehand` `getStroke` -> `outlineToPath` -> `Path2D`). `paintStrokes` ([src/ink/render.ts](../../src/ink/render.ts#L186-L197)) calls `cachedPath(s)` for every stroke in a loop.

In [src/components/SectionView.tsx](../../src/components/SectionView.tsx#L355-L392), `InkTile` runs a synchronous `useLayoutEffect` when `visible` flips to `true` (triggered by `IntersectionObserver` with `rootMargin: "50% 0px"`). Because `painted.current` is `null` for a newly visible tile, line 392 executes `return void paint()` synchronously during commit. On a 5,000-stroke page where the middle tile contains 2,285 strokes, cold `paint()` blocked the main thread for **26.2 ms median** (versus **0.5 ms** when `pathCache` is warm), delaying the next scroll or Pencil input frame.

Additionally, `pathCache` ([src/ink/render.ts](../../src/ink/render.ts#L159)) performs a full `pathCache.clear()` when `pathCache.size > 20000`, which can wipe paths mid-warm on very dense notebooks.

### Affected Callers & Edge Cases
- **Active drawing fast path (`paintDelta`)**: When a tile is already painted (`painted.current` is non-null, same `scale` and `hidden`, and `paintDelta(prev.strokes, shown)` returns only newly appended pen strokes), those strokes were already seeded into `pathCache` via `seedPath` in [src/ink/controller.ts](../../src/ink/controller.ts). This incremental path MUST remain synchronous in `useLayoutEffect` so `controller.ackPainted` fires immediately with no flash when the live overlay clears.
- **All paths already cached**: If every stroke in `shown` is already present in `pathCache` (check via a fast `hasCachedPath(s)` helper), painting takes ~0.5 ms and can run synchronously without deferring a frame.
- **Translucent highlighters & stacking order**: Highlighters use `globalAlpha = 0.32` and `globalCompositeOperation = "multiply"` ([src/ink/render.ts](../../src/ink/render.ts#L172-L174)). Never incrementally paint partial subsets of a tile's strokes onto the visible canvas across frames—that would either break z-order (pen under highlighter) or double-darken overlapping highlighters. Only **outline computation** (`cachedPath`) should be time-sliced; once all outlines for the tile are cached, paint the complete tile in one atomic `paintStrokes(ctx, shown)` call.
- **Cancellation & race conditions**: While a tile is warming outlines across frames, the user may scroll away (`visible` -> `false`), zoom (`scale` changes), erase/move strokes (`strokes` or `hidden` changes), or unmount the section. Each scheduled warm job must return a cleanup/cancel function invoked by the effect cleanup so obsolete jobs stop immediately and never paint stale stroke lists.
- **Zoom repaints**: `SectionView.tsx` already has a frame-budgeted scheduler (`inView`/`offView`/`swaps` in lines 271–322) with an 8 ms budget. Ensure cold-tile outline warming coordinates cleanly with (or shares a budget with) zoom repaints and prioritizes tiles intersecting the actual viewport ahead of `50%` margin tiles.
- **Cache eviction under load**: If `pathCache` hits its 20,000-entry cap while warming a large tile, clearing the entire map would force re-computation on the final paint pass. Switch `pathCache` eviction to bounded oldest-first eviction (e.g., deleting the oldest N keys from `Map` insertion order, or bumping hits for LRU) instead of `pathCache.clear()`.
- **Synchronous callers**: `sectionPng` ([src/lib/export.ts](../../src/lib/export.ts#L55)) and [src/lib/concept-cards.ts](../../src/lib/concept-cards.ts#L56) call `paintStrokes` synchronously and expect immediate completion.

### Implementation Plan
1. In [src/ink/render.ts](../../src/ink/render.ts):
   - Export `hasCachedPath(s: Pick<StrokeEntity, "id" | "hlc">): boolean` and a helper `warmStrokePaths(strokes: StrokeEntity[], startIndex: number, budgetMs: number): number` (or equivalent iterator/stepper) that calls `cachedPath(s)` until either all strokes are cached or `performance.now() >= deadline`, returning the next index.
   - Replace `if (pathCache.size > 20000) pathCache.clear()` in `cachedPath` and `seedPath` with bounded FIFO/LRU eviction (e.g., evicting oldest entries down to a high-water mark such as 18,000) so warming a tile never wipes its own freshly computed paths.
2. In [src/components/SectionView.tsx](../../src/components/SectionView.tsx):
   - Add a budgeted outline-warming queue (e.g., `queueTileWarm` with a ~4–6 ms per-frame budget via `requestAnimationFrame` + `setTimeout`, or integrated into `runRepaints`, prioritizing tiles intersecting the visible viewport over margin-only tiles).
   - In `InkTile`'s `useLayoutEffect` (lines 355–428):
     - If `!painted.current || painted.current.scale === scale`:
       - Compute `delta` first. If `delta` is non-null (incremental active drawing) OR every stroke in `shown` already satisfies `hasCachedPath(s)` (or `shown.length` is small, e.g., ≤ 32), execute `paint()` synchronously as today.
       - Otherwise (cold dense tile with uncached outlines), schedule budgeted outline warming for `shown`. Once `warmStrokePaths` finishes all missing paths for this job, execute `paint()` atomically in one pass (which calls `paintStrokes(ctx, shown)` and `done(shown, started)` -> `controller.ackPainted`), and return the job's cancel function from `useLayoutEffect`.
   - Keep the zoom-change offscreen-swap path (lines 393–427) warming paths within its frame budget as well if any strokes are uncached, before drawing `off`.
3. Optionally, expose tile-warming metrics in `registerDebugProbe("Ink tiles", ...)` (line 277) so benchmarks and profiling can inspect queued warm jobs.

### Verification & Regression Tests
- Add unit tests in [tests/ink-regressions.test.ts](../../tests/ink-regressions.test.ts) (or a new `tests/ink-tile-warm.test.ts`):
  - Verify `warmStrokePaths` processes strokes in budgeted chunks without exceeding the time budget per step (beyond one stroke), and caches every stroke's `Path2D`.
  - Verify `pathCache` bounded eviction does not evict recently warmed strokes when crossing the 20,000 threshold.
  - Verify pixel-identical / call-order-identical output of `paintStrokes` (highlighters before pens, sorted by `t0`, including translucent overlapping highlighters) after chunked warming vs. synchronous cold `paintStrokes`.
  - Verify cancelling a warm job mid-flight (e.g. when `strokes` changes or tile unmounts) prevents stale `paint` / `ackPainted` execution.
  - Verify incremental active drawing (`paintDelta` with `seedPath`) still paints synchronously without deferring a frame.
- Performance verification (record before/after numbers in Handoff):
  - Cold dense tile benchmark (5,000-stroke page, ~2,285 strokes in middle tile): measure max single-frame blocking duration while scrolling into cold tiles, active-drawing stroke latency, and verify rendered pixels match synchronous baseline.
- Run: `npx vitest run tests/ink-regressions.test.ts tests/zoom-memory.test.ts tests/sweep-ink.test.ts`.

## Step-Wide Verification Gate

Before marking Step 13 complete, run:
```bash
npm run typecheck
npx vitest run tests/sweep-client.test.ts tests/ink-regressions.test.ts tests/zoom-memory.test.ts tests/sweep-ink.test.ts
npm test
```

## Handoff

Verification run (2026-12-04, Apple M5 Pro, Node 26.6): `npm run typecheck` ✓; `npx vitest run tests/sweep-client.test.ts tests/ink-regressions.test.ts tests/zoom-memory.test.ts tests/sweep-ink.test.ts tests/side-panel-stats.test.ts tests/ink-tile-warm.test.ts` ✓ (61); `npm test` ✓ (138 files, 1297 tests); after `npm run build` + `npm run serve:devices`: `ink.mjs` 8 ✓, `check.mjs` 7 ✓.

- [x] PS-084 — Fixed. The statistics moved into a memoized `SectionStatsView` (its own `useLiveQuery` on `sectionStats`, unchanged so erased strokes still count), mounted only when `sectionStatsVisible` holds: panel shown, Section or Contents tab, and on the Mac the actions popover open; it is keyed by section id, so a new section never shows the old totals. `SidePanel` no longer queries statistics itself. Paths: `src/components/SidePanel.tsx`. Tests (`tests/side-panel-stats.test.ts`, jsdom + fake-indexeddb): the visibility rule for hidden panel / chat tab / Mac popover closed and open / iPad Section tab; mounted, it shows 1 stroke and 1 erased and has queried; unmounted, a new stroke write triggers no query; the panel's own code has no `sectionStats(` call ✓.
- [x] PS-096 — Fixed. `src/ink/render.ts`: the outline cache is an LRU capped at 20,000 that evicts the oldest down to 18,000 (no more `clear()`), with `hasCachedPath`, `warmStrokePaths(strokes, start, deadline)` and `pathCacheSize`. New `src/ink/tile-warm.ts`: `warmThenPaint` queues a tile's outline work at 5 ms a frame, tiles on screen first, and calls its paint once all are cached; the returned cancel stops it. `InkTile` (`src/components/SectionView.tsx`) still paints at once for a stroke being appended (`paintDelta`), a tile of ≤ 32 strokes, or one whose outlines are all cached; a cold dense tile goes through the queue, and the effect's cleanup cancels it on scroll, zoom, edits or unmount. The whole tile is still painted in one `paintStrokes` call, so z-order and highlighter blending are unchanged; the debug probe shows warming tiles and cached outlines. Tests (`tests/ink-tile-warm.test.ts`): warming stops at its budget (one stroke past at most) and caches every stroke; eviction keeps freshly warmed outlines; the canvas calls are identical warmed or cold (highlighters first, by `t0`); the queue paints the on-screen tile before the off-screen one and never a cancelled one ✓. Benchmark (Node 26.6, 2,285 strokes of 60 samples, median of 5 runs after a warm-up, outline computation only): before — one block of 47.0 ms; after — longest single step 5.1 ms. **Not measured:** an in-browser frame trace while scrolling a 5,000-stroke page on an iPad.

[Previous step](12-lasso-selection-and-undo.md) · [Next step](14-pdf-share-inbox-delivery.md)
