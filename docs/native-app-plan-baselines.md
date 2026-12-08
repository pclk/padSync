# Native app: baselines and the renderer spike

Measurements for docs/native-app-plan.md steps 0.2 (baselines), 0.8 (platform spike) and 0.9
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
- **Statistics**: frame intervals from a `CADisplayLink` at 120 Hz; a hitch is a frame over 1.5 frame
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
