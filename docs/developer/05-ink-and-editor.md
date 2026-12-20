# Ink and the notebook editor

This chapter covers the web's notebook editor (`src/components/NotebookEditor.tsx`,
`SectionView.tsx`) and its handwriting engine (`src/ink/`). On the iPad the native app draws ink
with [[PencilKit|pencilkit]]. The native Mac reader uses Core Graphics.
The engine here runs in the browser, the Mac's writing editor and replay tests.
They share page coordinates and stroke data. See [The iOS app](#md-the-ios-app)
for the PencilKit conversion.

## The editor

`NotebookEditor.tsx` owns a notebook's column of pages, the toolbar, zoom, panning, gestures and, on
the Mac, the side panel. Each page is drawn by `SectionView.tsx`.

### Only pages near the screen exist

A notebook can have hundreds of pages and tens of thousands of strokes. Mounting all of them would
make opening a notebook slow and use too much memory on the iPad. The editor uses [[windowing]]
(`src/lib/section-window.ts`): every page keeps a slot in the column with the height it last
measured, so the scroll bar, jumping to a page and following the iPad all work across the whole
notebook, but only the slots near the screen hold a real `SectionView` with its database queries for
ink, text boxes and pictures. As you scroll, slots in front of you mount and slots behind you
unmount.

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

```
pointer events ──▶ InkController (controller.ts)
  (pen or mouse)      │  each sample → a page point (samples.ts)
                      │  the stroke in progress → one overlay canvas
                      ▼  pen lifts
                 stray-dot filter (filters.ts) ──▶ putEntities(stroke) ──▶ Dexie ──▶ sync
                      ▼
                 tiles (tiles.ts) ◀── render.ts: clean-up → perfect-freehand outline → cached Path2D
```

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

Each stroke's outline is computed with [[perfect-freehand]], which turns a line of points with
pressure into a filled shape that looks like ink, and cached as a [[Path2D|path2d]] keyed by the stroke's id
and stamp (so an edited stroke is recomputed).

The key design decision: **Pencil clean-up happens when drawing, never when saving.** Stored points
are exactly what the Pencil reported. At render time:

- **Placeholder pressure** is replaced. iPadOS Safari reports a fixed pressure of 0.08 for the first
  few samples of every stroke (about 30 ms), an estimate that is never corrected. Those samples take
  the first real reading instead, so stroke starts aren't thin.
- **The lift-off point** can be dropped (optional, Pen settings → Clean-up → "Ignore the lift-off
  point"). When the Pencil lifts, Safari adds a final point a few units past the last real one, often
  turning back against the stroke, which leaves a small hook at the end of many strokes (a "3"
  closing into an "8", ticks on "+"). The option drops that point only when it turns 90° or more
  against the stroke, so fast tails on "y", "g" and "e" are kept.
- **Hook and tail trims**, **backtracks** (re-sent samples that step backwards) dropped, **gaps**
  between sparse samples joined with curves, and **positions smoothed** along the stroke. Safari
  reports Pencil positions on a half-unit grid, which without smoothing gives fast strokes a faint
  staircase.
- **Pressure smoothing**, with a limit on how fast pressure may change.

PencilKit has already smoothed strokes from the native iPad. The browser skips
the extra clean-up for those samples. Applying it twice could shorten short marks
enough to turn an equals sign into two dots.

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

Handwriting quality is hard to test without a person and a Pencil. padSync records real Pencil input
once and replays it through the engine as often as needed.

- **The recording format** (`src/ink/recording.ts`, version 1 of `padsync.pencil-recording`): every
  input the controller received, in order, with the raw samples (unrounded positions, timestamps,
  pressure, tilt and twist when present), the coalesced and predicted sample lists of each move, the
  page's rectangle and zoom at each event, tool changes, and the strokes the controller produced
  while recording. Parsing checks size, schema and cross-references, and errors name the exact field.
- **The recorder** (`src/ink/recorder.ts`) plugs into the controller's callbacks. **The replayer**
  (`src/ink/replay.ts`) feeds events back through the same entry points, stepped, all at once, or at
  the recorded pace.
- **The harness** (`src/ink/replay-harness.ts`, `runReplay`) replays headless and reports, per
  stroke: points, duration, pressure and tilt ranges, length, how far the drawn line starts or ends
  from where the pen did (so clipped letter parts show up), how far the drawn line strays from the raw
  one, and fingerprints of the stored ink and the drawn outlines. It also checks that the replay
  reproduces what was committed while recording.
- **`/pencil-lab`** (Settings → Troubleshooting) records with your notebook pen, saves and loads
  files, replays at 0.25×, 1× or 4×, and shows the report. **`/pencil-test`** records the raw events
  Safari delivers, before the app touches them, to report a writing problem.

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
