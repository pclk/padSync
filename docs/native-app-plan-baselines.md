# Native app: baselines and the renderer spike

Measurements for the native app plan (now in git history,
`git show 0695d4b6:docs/native-app-plan.md`), steps 0.2 (baselines), 0.8 (platform spike) and 0.9
(renderer spike), and the D1, D3 and D4 decisions they settle. Every later phase is compared with
these numbers (`node scripts/profile-ipad.mjs compare`).

## Conditions

- **Device**: iPad Pro 13-inch (M4), `iPad16,5`, iPadOS 27.2.1, 120 Hz ProMotion, unplugged, low
  power mode off, thermal state nominal at the start of each run.
- **Build**: Debug, signed with the free Personal Team, installed with `devicectl`.
- **Harness**: `node scripts/profile-ipad.mjs run --device <udid> --app <padSync.app> --workloads
  printed-none,printed-artifact,printed-bitmap` (`ios/PadSync/Debug/WorkloadProfiler.swift`). Each
  workload runs in a store of its own with sync off, through the real editor.
- **Fixture**: a notebook of 30 pages, each with 20 strokes and (except `printed-none`) the same
  printed content a course pack has: a title, six paragraphs with inline maths, display maths, a
  code block, a steps block with a reveal and a cloze, about one screen tall. Content is unique per
  run, so nothing comes from an earlier run's caches.
- **Statistics** (see the iPhone's third round for the driver used from 2026-12-08 on): frame intervals from a `CADisplayLink` at 120 Hz; a hitch is a frame over 1.5 frame
  times (12.5 ms); the **hitch-time ratio** is the time past each frame's deadline per second of
  interaction (Apple's measure; the plan's budget is under 1 ms/s). Scrolling: the whole notebook
  top to bottom in 1,440 steps of 8 ms (about 12 s). Zoom: 25% to 300% and back in 361 steps of 8 ms,
  at the top of the notebook (the editor clamps to its 50%–400% range).
  Memory: the app's physical footprint, sampled each second.

## 0.9 Renderer spike: today's bitmaps against canonical artifacts

| Printed content | Layout per page (p50) | Scroll: hitch time | Scroll: worst frame | Zoom: hitch time | Zoom: worst frame | Peak memory |
| --- | --- | --- | --- | --- | --- | --- |
| none (editor and ink only, the control) | — | 11.9 ms/s | 21.3 ms | 16.6 ms/s | 31.2 ms | 277 MiB |
| **canonical artifacts** (tiled vector PDF) | 67.6 ms* | **10.4 ms/s** | **18.9 ms** | **14.1 ms/s** | 31.9 ms | 455 MiB** |
| today's renderer (WebKit snapshot bitmaps) | 116.7 ms | 87.9 ms/s | 48.6 ms | 16.4 ms/s | 31.8 ms | 1,326 MiB |

\* In this workload the iPad made the artifacts itself (WebKit `createPDF`); on a real iPad they come
from the Mac app or the Worker, and the iPad lays nothing out. \*\* Includes the WebKit process that
made them; drawing alone adds about 180 MiB over the control at 30 pages, bounded by the tiles in view.

Findings:

- Drawing artifacts costs **nothing measurable** over the editor itself: scroll and zoom hitch time
  are within noise of the control, and the worst frame is lower. Today's bitmaps cost 8× the hitch
  time, 2.5× the worst frame and 3× the memory (a tall page at 2× is a ~130 MB bitmap).
- Artifacts stay sharp at every zoom (vector tiles), where bitmaps blur above 100%.
- **The editor alone misses Goal 4's budget** (about 12 ms/s while scrolling, 17 ms/s while zooming,
  against under 1 ms/s). The control has no printed content, so this is the editor's own cost of
  mounting sections and their PencilKit canvases as they scroll in, which predates this plan. It is
  a release finding for 13.2, not a property of either renderer.

### After the 13.2 fixes (same device, same workloads)

Time Profiler on the device (`--trace`) showed where the editor's own hitches came from: a page
mounting while scrolling read its ink from SQLite and decoded every stroke **on the main thread**
(`SectionView.reload(strokes:)`), and an artifact page parsed its geometry JSON there too. Now a page
mounting with an empty canvas reads and decodes off the main thread (applied only if the canvas is
still empty and no Pencil is down), parsed artifacts are kept in memory, and opening a notebook warms
every page's revision and artifact off the main thread.

| Printed content | Scroll: hitch time | Scroll: hitches | Scroll: worst frame | Zoom: hitch time | Peak memory |
| --- | --- | --- | --- | --- | --- |
| none (the control) | **0 ms/s** (was 11.9) | 0 (was 20) | 8.4 ms | 4.6 ms/s (was 16.6) | 289 MiB |
| canonical artifacts | **1.2 ms/s** (was 10.4) | 2 (was 18) | 16.7 ms | 7.1 ms/s (was 14.1) | 499 MiB |

Scrolling now meets Goal 4's budget (under 1 ms/s for the editor; 1.2 ms/s with printed pages, two
frames over the deadline in 1,650). **Zoom still misses it**: what's left is PencilKit generating its
ink tiles synchronously when the zoom changes (`PKTiledView generateTile`) and the many pages that
mount at 25%. Fixing that needs the editor to show still images of the ink when zoomed far out and
to hand PencilKit fewer canvases; it's the open item of 13.2.

### Second round of 13.2 fixes (2026-12-08, same device and workloads)

Traces of the remaining frames showed three causes, all on the main thread:

- **Pages mounting in bursts.** A zoom out, or a fast scroll, brought several pages into range in
  one frame, and each page's view (its PencilKit canvas above all) takes about 5 ms to make. Now
  pages mount nearest the screen first, within 4 ms a frame (the next frame's run of the main loop
  resets it), and a page waiting its turn shows its paper, so it is never a gap. Pinching mounts as
  it goes instead of all at the end. At rest (0.3 s without moving) the pages a zoom out to the
  smallest zoom would show are mounted ahead, and views are kept over that wider range, so starting
  to move unmounts nothing. A jump (a link, Contents, a citation) still mounts its whole screen at once.
- **SQLite writes while scrolling.** The presence row and the saved place were written on the main
  thread about once a second (about 7 ms each). They're written off it now, in order, and a queued
  write a newer one has overtaken is skipped.
- **Opening artifact PDFs.** Each page's `CGPDFDocument` and its small underlay render are now made
  off the main thread when the notebook opens.

The profiler also changed: after scrolling it jumps back to the top and pauses a second before the
pinch, as a hand would, and neither measure counts the jump's frames (before, the zoom figure
included mounting a whole new screen after a jump).

Three runs of each on the final build:

| Printed content | Scroll: hitch time | Scroll: worst frame | Zoom: hitch time | Zoom: worst frame | Peak memory |
| --- | --- | --- | --- | --- | --- |
| none (the control) | **0, 0, 0 ms/s** | 8.4 ms | **0, 0, 0 ms/s** | 8.4 ms | 347–353 MiB |
| canonical artifacts | **0, 0.57, 0 ms/s** | 16.7 ms (one frame, one run) | **0, 0, 0 ms/s** | 8.4 ms | 527–572 MiB |

Both meet Goal 4's budget (under 1 ms/s) on the iPad Pro; in five of the six runs no frame missed
its 8.3 ms deadline while scrolling the whole notebook or zooming 50%–400% and back. Memory is up
by about 50 MiB, the price of the pages kept mounted around the screen.

### iPhone 16 Pro

Same workloads on an iPhone 16 Pro (`iPhone17,1`, iOS 27.2.1, 120 Hz), where a notebook opens fitted
to width at 29% zoom, about three pages to a screen.

- **The app ran at 60 Hz on the iPhone.** iOS holds iPhone apps to 60 Hz unless their Info.plist
  sets `CADisableMinimumFrameDurationOnPhone`; every frame took 16.7 ms. The key is set now.
- With it, scrolling and zooming mostly ran at 120 Hz, but with single missed frames: 5–41 ms/s
  scrolling, 11–22 ms/s zooming, every miss one frame (worst 16.7–25 ms).

#### Third round (2026-12-08): the iPhone meets the budget

Instruments couldn't attach to the phone over Wi-Fi, so the profiler got its own tools (Debug only):
each missed frame's longest main-thread run, and `MainThreadSampler`, which samples the main
thread's stack whenever one of its runs passes 5 ms. They showed the misses were the main thread's,
not the render server's as first thought:

- **Mounting a page took about 10 ms on the iPhone**, more than a frame (the iPad Pro does it in
  about half). Its canvas was 2 ms of that, adding the view to the column 2.5, the rest the view
  itself. Now canvases are made ahead in frames with time to spare (`CanvasPool`, always fresh, never
  reused, so no PencilKit state passes between pages), and a page's view is made in one frame and put
  in the column in a later one. Each step, and each removal, goes ahead only if its recent cost fits
  what's left of the frame's 4 ms.
- **A "focus" event was written to SQLite on the main thread** at every page change while
  scrolling; it now joins the editor's other background writes, in order.
- The paper's pattern colour is made once per paper, not per page and placeholder.

Two corrections to the measurement itself:

- **The iPhone is a reader** (notebooks open read-only there, `PadSyncApp`), but the profiler opened
  them as an editor. It now opens them as the device does.
- **The scroll and zoom were driven by an 8 ms sleep**, which moved them at any point in a frame and
  put work in the frame's way no real scroll would: a finger or a fling moves the view at the start
  of a frame. A display link now drives both, by time (`FrameDriver`), so a late frame moves further
  on the next, as a fling does. Earlier numbers in this file were taken with the sleep.

iPhone 16 Pro (`iPhone17,1`, iOS 27.2.1, 120 Hz, unplugged, thermal nominal), the same workloads with
the new driver:

| Build | Printed content | Scroll: hitch time | Zoom: hitch time | Worst frame | Peak memory |
| --- | --- | --- | --- | --- | --- |
| before this round's fixes | none | 0.66 ms/s | 0 ms/s | — | 417 MiB |
| before this round's fixes | canonical artifacts | **1.98 ms/s** | 0 ms/s | — | 556 MiB |
| with them (3 runs) | none | **0, 0, 0 ms/s** | **0, 0, 0 ms/s** | 8.4 ms | 422–470 MiB |
| with them (2 runs) | canonical artifacts | **0, 0 ms/s** | **0, 0 ms/s** | 8.4 ms | 546–552 MiB |

No frame missed its deadline in 1,440 frames of scrolling and 361 of zooming in any run. Peak memory
is now well under the plan's 1 GB (it reached 1,146 MiB opened as an editor with the sleep driver).

#### iPad Pro on the third round's build

The page mounting changes apply to the iPad too, so it was measured again on that build (`2a6b3988`,
Debug) with the display-link driver: the iPad Pro as in **Conditions**, unplugged, thermal nominal.

| Printed content | Scroll: hitch time | Zoom: hitch time | Worst frame | Peak memory |
| --- | --- | --- | --- | --- |
| none (3 runs) | **0, 0, 0 ms/s** | **0, 0, 0 ms/s** | 8.4 ms | 329–356 MiB |
| canonical artifacts (3 runs) | **0, 0, 0 ms/s** | **0, 0, 0 ms/s** | 8.4 ms | 529–553 MiB |

No frame missed its deadline in any of the six runs (1,440 frames of scrolling and 361 of zooming
each). The one 16.7 ms frame of the second round is gone.

## Launch time (13.2)

`node scripts/measure-launch.mjs --device <udid> --app <Release padSync.app> --runs N`: the app,
launched with `-measureLaunch`, records the time from its process's start (the kernel's clock, so
dyld and static set-up count; the tap and process spawn before it don't) to the first frame drawn
after the library's first read of the store, and on the iPad, which reopens the last notebook at
launch, to the first frame with that notebook's first page in its column (its ink and tiles may
still be loading then). Release build of `658e3d61`, each device's own
signed-in store (35 notebooks), the app stopped before each launch (warm: the first launch after
install is listed apart).

| Device | Library (median, range) | Reopened notebook | First launch after install |
| --- | --- | --- | --- |
| iPad Pro 13-inch (M4) | **195 ms** (178–210, 10 launches) | **250 ms** (240–260) | 201 ms / 285 ms |
| iPhone 18 Pro Max | **138 ms** (118–138, 6 launches) | — (the iPhone opens on the library) | 153 ms |
| iPhone 16 Pro | **186 ms** (170–196, 6 launches) | — | 633 ms |

The plan's budget is under 1 s to the library on the iPad Pro M4.

Line geometry: an artifact is the producer's own layout, byte for byte, so the parity gate (§6.3)
holds by construction for every page drawn from one. `scripts/two-device/artifacts.mjs` and
`mac-artifacts.mjs` check it across devices: the iPad's ink drawn on the Mac's layout and the other
way round, under the same layout revision.

## D3 audit: SwiftMath

`PadSyncTests/MathAuditTests` (iPad simulator) typesets `PadSyncTests/Fixtures/latex-corpus.json`: every
LaTeX expression in the repo's fixtures and goldens plus typical course maths, 94 in all.

- Pinned SwiftMath alone: 76 of 97 (78%; three were extraction junk, removed).
- With `MathTypesetter.normalize` (`\dfrac`, `\tfrac`, `\operatorname`, `\boldsymbol`, `\iint`,
  `\dots`, `\pmod`, `\overset`/`\stackrel`, `\under`/`\overbrace`, `\boxed`, `\cancel`, `\phantom`
  rewritten to what SwiftMath has): **93 of 94** (99%). The one left, `array` with `\hline`, shows its
  source on flow surfaces; pages are drawn from artifacts, so it never misplaces ink.
- **Thread safety**: Thread Sanitizer reports a data race in SwiftMath's global state
  (`isIos6Supported`, font set-up) when typesetting from several threads at once. All typesetting goes
  through `MathTypesetter`, which is main-actor isolated (one thread, enforced by the compiler).

## 0.8 Platform spike

- **Signing**: the free Personal Team provisions a 7-day profile (`TimeToLive` 7) for the app and both
  extensions.
- **App Groups provision on the free team**: `group.com.weiheng.padsync` is in the signed entitlements
  of the app, the share extension and the widget, and its container exists on the physical iPad Pro
  and iPhone 16 Pro after launch. So plan 10.5's Review widget with a count is allowed.
- **Install**: the app with its two extensions installs on both devices (`devicectl device install`).
- **Document types**: PDF and EPUB are declared (`CFBundleDocumentTypes`), so files arrive without the
  App Group too.
- Still needs a person at the device: the "Open in padSync" tap from Files, `ASWebAuthenticationSession`
  through the system sheet, and how the three-app limit counts extensions with other sideloaded apps.

## Decisions signed from these numbers

- **D1 — (c) canonical artifacts.** Every printed page with ink is drawn from its layout revision's
  vector artifact. The Mac app makes them for content made on the Mac; the iPad's first ink makes one
  from its own layout when none exists. Native layout (b) is the fallback for pages with no artifact
  yet (content made on the iPad, or before the Mac has seen it); its layout becomes the artifact once
  someone writes on it. Option (a+) stays ruled out.
- **D3 — SwiftMath, pinned** (commit `fa8244ed`), with `MathTypesetter.normalize` and typesetting on
  the main actor only. Used by the flow renderer and the native fallback layout, never for pages that
  have an artifact.
- **D4 — no new Markdown dependency.** With D1 no native Markdown parser lays out a page under ink, so
  swift-markdown's dialect work buys nothing on the ink path. The flow renderer keeps its own parser
  (`RichText.swift`) for card faces, replies and the native fallback.
