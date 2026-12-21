# Ink and the notebook editor

The browser, Mac writing editor and replay tests use `src/ink/`. The iPad uses
[[PencilKit|pencilkit]] and the native Mac reader uses Core Graphics. All three
share page coordinates and stroke data. See [The iOS app](#md-the-ios-app)
for stroke conversion.

## The editor

`src/components/NotebookEditor.tsx` manages the page column, toolbar, zoom,
panning, gestures and Mac side panel. `SectionView.tsx` draws one page.

### Only pages near the screen exist

![Near pages 2 to 4 and pinned page 8 with neighbours 7 and 9 mount. Other slots keep their measured heights.](figures/section-window.svg)

[[Windowing|windowing]] (`src/lib/section-window.ts`) preserves measured slot
heights for scrolling, jumps and following. Mount a `SectionView` for nearby
pages, pins and their neighbours. Only those views query ink, text boxes and pictures.

### What a page is made of

`SectionView` stacks these layers, back to front:

1. **The paper** (`src/lib/paper.ts`): the template pattern (lines, dots, grid…) in the page's
   colour.
2. **The printed content**: blocks (`SectionContent.tsx`), a PDF page (`PdfBackground.tsx`), or an
   HTML study page.
3. **Pictures** placed on the page.
4. **The ink**, painted into tiles (below).
5. **Text boxes**, which accept Markdown and `$…$` maths.
6. **Overlays**: the lasso selection, the "sent to AI" band showing which part of the page the next
   chat message will include, and live ink from another device.

### Zoom and panning

`src/lib/notebook-viewport.ts` is a set of pure functions, shared by the editor and its tests:

- **Zoom** runs from 25% to 300% (`clampZoom`). Non-finite input resets to 100% so a broken measurement cannot corrupt all later coordinates. `fitZoom` fits a page to the space available. On the
  iPad, a pinch is applied only once fingers spread or close by more than 3% (a dead zone, so a
  two-finger tap doesn't zoom), and the preview during the pinch and the final zoom use exactly the
  same placement so nothing jumps when you lift your fingers. Ctrl+scroll and the zoom reset button on
  the Mac use the same placement too.
- **Placement** (`columnLayout`): where the column sits between the toolbar on the left and the side
  panel on the right. A page narrower than the space is centred and can't pan sideways; a wider page
  gets room to pan so its left edge clears the toolbar and its right edge clears the panel.
- **Coordinates don't depend on any of this.** A pointer position becomes a page position with
  `(screen position − page's rectangle) / zoom`. Where the column sits and how far it's scrolled never
  enter the stored numbers, which is why a stroke drawn at 25% and one drawn at 300% line up.

### Tools, toolbars and gestures

The tools are pen, highlighter, eraser, lasso and text (`P`, `H`, `E`, `L`, `T` on a keyboard).

- **On the desktop**, `Toolbar.tsx` docks the drawing tools on the left. Expand tools
  exposes colours, sizes and the full tool list. The compact strip can show just the
  active tool. The backslash key toggles the sidebar.
- **On the iPad** (in the browser), a rail plus two floating circles: the **tool circle** and the
  **prompt circle** (`ToolCircle.tsx`, `RadialFan.tsx`, `src/lib/tool-circle.ts`). Press and hold a
  circle and its items fan out around your finger; move towards one and lift to pick it. The geometry
  is pure maths in screen pixels and degrees, tested without a browser.
- **Finger gestures** (`src/lib/touch-gestures.ts`): fingers never draw. A two-finger tap undoes, a
  three-finger tap redoes, and taps, double taps and press-and-hold (with a filling ring) can be
  reassigned in Settings → Touch gestures. Press and hold can start a lasso.

## The handwriting engine

![The browser records sampled points, builds a smooth outline and draws it into the visible canvas tiles.](figures/web-ink.svg)

`InkController` draws on the overlay during a gesture. On lift, `putEntities`
commits accepted strokes to Dexie for sync. Tiles can reuse the cached outline.

### Input: `controller.ts`

The `InkController` turns pointer events into strokes, erasures and lasso moves.

- **[[Palm rejection|palm-rejection]]**: only pen and mouse input reaches it (and only the main mouse button). A
  touch is always a finger, and fingers scroll.
- **More samples than events**: the browser delivers one pointer event per screen frame, but the
  Pencil reports positions about four times as often. The controller reads the extra positions with
  [[coalesced events|coalesced-events]], and draws a little ahead of the pen with [[predicted events|predicted-events]] to hide
  latency. Predicted points are drawn but never saved.
- **One overlay canvas** the size of the screen shows the stroke being drawn. Only when the pen lifts
  is the stroke saved and painted into its page's tiles.
- **The stray-dot filter** (`isStrayDot` in `src/ink/filters.ts`): a touch shorter than about 45 ms,
  lighter than a minimum pressure and smaller than 1.5 units is a bounce or a resting wrist, not a
  dot, and is dropped before it's saved.
- **The same code runs headless.** The controller reads only a few fields of each event
  (`InkPointer`), so recorded input can be fed back as plain objects. Without an overlay canvas
  attached it schedules no frames, so it runs in Node for tests.

`src/ink/samples.ts` (`appendPoint`, `toLocal`) is the single path from a pointer sample to a stored
point, used both live and in replay.

### Painting: `tiles.ts`

Saved ink is painted into 768-unit [[tiles|tile]] per page rather than one canvas per page, because
a single canvas for a tall page at high zoom would exceed the iPad's canvas size limit, and because
redrawing a whole page for every new stroke would be slow.

- **A new stroke costs one tile one stroke.** When a tile's new set of strokes is its old set plus
  pen strokes on top (`paintDelta`), the new strokes are painted over the existing picture instead of
  redrawing everything. `sameVersions` lets a tile skip re-rendering entirely when its strokes didn't
  change, even though every database query returns fresh objects.
- **Density follows zoom, in steps.** A tile's pixel density is what the zoom needs, rounded up to
  quarter steps (so small zoom changes keep the existing pictures) and capped at 2.95 pixels per unit
  (`MAX_TILE_SCALE`), which keeps a full-width tile under 4,096 pixels wide on the iPad.
- **Repaints after zooming arrive all at once.** Tiles on screen paint their new picture off screen
  and swap together in one frame, so the page sharpens in one step instead of tile by tile.
- **Cold pages are warmed gradually** (`tile-warm.ts`). A tile with thousands of strokes whose
  outlines were never computed could take 26 ms in one frame. Outlines are computed a few
  milliseconds per frame, on-screen tiles first, and the tile paints once all are ready. Only the
  calculation is spread out, never the painting, which would put pen under highlighter.
- **Highlighter goes under pen**, so pen ink stays crisp on top.

### Drawing a stroke: `render.ts`

![A lift-off point that reverses direction by at least 90 degrees can be trimmed. A forward tail remains. Stored points are unchanged.](figures/lift-off.svg)

[[perfect-freehand]] converts pressure samples into a filled outline. Cache
the [[Path2D|path2d]] by stroke id and stamp so edits invalidate it.

**Keep raw Pencil samples unchanged.** Apply these corrections only when
rendering browser ink.

- Replace iPadOS Safari's uncorrected initial pressure of 0.08 (about 30 ms)
  with the first real reading.
- **Pen settings → Clean-up → Ignore the lift-off point** drops Safari's
  extra tip sample only if it turns back at least 90°. This avoids hooks
  that close a “3” into an “8” while preserving fast forward tails.
- Trim hooks and tails, discard repeated samples that backtrack, bridge sparse
  points with curves and smooth Safari's half-unit position grid.
- Smooth pressure and limit its rate of change.

Skip these corrections for PencilKit samples. A second smoothing pass can
turn a short equals sign into two dots.

### Pen feel: `pen-feel.ts`

Every parameter that shapes a stroke (thinning, smoothing, streamline, tapering, the clean-up
switches, and more) is listed here with its range and default. The pen popover shows two quick
controls first, **Smoothness** and **Pressure**, each of which sets several parameters at once, with
the full list under *Fine-tune*.

A stroke stores only the parameters that differed from the defaults when it was drawn
(`StrokeData.pen`). Changing the active pen therefore leaves previous strokes
alone. Web clients clamp values from sync before use. Compare the sample positions
when testing across renderers. Native and browser outlines can differ slightly.

### Erasing, undo and the lasso

- **The eraser** removes whole strokes it touches (`geometry.ts` tests each eraser segment against
  stroke outlines). Erases are sent while the eraser is still down, subject to the configured erase and move delay.
  Strokes stay in the database as [[tombstone]]s.
- **Undo** (`undo.ts`) is a per-session stack of closures that rewrite entities with new stamps, so
  undo syncs like any other edit.
- **The lasso** draws a free loop, or a rectangle if you pick the tool twice. It selects the strokes
  it encloses (`geometry.ts`), and the selection can be moved, resized by eight handles
  (`resize.ts`), deleted, duplicated (the copy is painted above ink written since the originals),
  recoloured, copied (⌘C) and pasted, copied as an image, or sent to the AI. A rectangle over a
  printed page can copy that part of the page as a picture onto the pad beside it. The lasso lens
  (`src/components/lasso-lens.ts`) magnifies what's under your finger.

### Handwriting layers

Layers (`src/lib/layers.ts`) keep repeated attempts and corrections apart on the same pages: write
*Attempt 1*, start *Attempt 2* which hides the first, then add *Corrections* on top. Each stroke
names its layer in `layerId` (none means the first, default layer). The list of layers is synced
with the notebook; which layer this device writes on, and whether others are shown, hidden or shown
faintly as an overlay, is this device's own choice. Only the active layer can be erased, lassoed or
moved; the others are drawn but can't be edited. Removing a layer soft-deletes its strokes, so page
history can bring them back.

## Recording and replaying the Pencil

![Replay the same recorded inputs. Compare committed points first, then compare rendered outlines to isolate a rendering regression.](figures/replay-diff.svg)

- **Format** (`src/ink/recording.ts`). Version 1 of `padsync.pencil-recording`
  preserves input order, unrounded positions, timestamps, pressure, available
  tilt and twist, coalesced and predicted samples per move, page bounds and
  zoom per event, tool changes and resulting strokes. Parsing checks size,
  schema and cross-references with field-specific errors.
- **Replay.** `src/ink/recorder.ts` records controller callbacks.
  `src/ink/replay.ts` uses the same entry points one step at a time, all at
  once or at recorded speed.
- **Comparison.** Headless `runReplay` (`src/ink/replay-harness.ts`) checks
  committed strokes against the recording. Per stroke it reports points,
  duration, pressure and tilt ranges, length, endpoint offsets, deviation
  from raw input and fingerprints of stored ink and drawn outlines.
- **Capture.** Use `/pencil-test` for raw Safari events before app processing.
  `/pencil-lab` (Settings → Troubleshooting) uses the notebook pen, saves and
  loads recordings, replays at 0.25×, 1× or 4× and displays the report.

What the first real iPad recordings showed, and what was changed because of it:

- Safari reports Pencil positions on a 0.5-unit grid (device pixels at 2× density).
- Extra (coalesced) samples arrive every 4 ms, 240 per second.
- Every stroke starts with 1 to 11 samples at the fixed placeholder pressure 0.08. Fixed by the
  placeholder-pressure clean-up, now on by default.
- The final lift-off sample lands a median 3.3 units past the last move and turns back against the
  stroke about half the time. Fixed by the optional lift-off clean-up.

Use `npm run test:pencil` to check replay, baselines and outcomes. A web fixture
exercises the browser controller. To investigate a native-only failure, follow
`ios/PadSync/Notebook/SectionView.swift` through `saveInk` and `InkMerge.swift`.
Check whether a save was pending when the remote change arrived, whether the
stroke belongs to the active layer and whether it reappears after reopening.
The native harness exercises concurrent lasso edits, undo and offline recovery.

How to turn a recording into a regression test is in
[Testing and operations](#md-testing-and-operations).
