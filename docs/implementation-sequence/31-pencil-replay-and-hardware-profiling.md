# 31 · Pencil replay and hardware profiling

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 31 establishes **objective, repeatable input-quality and hardware-performance verification** for padSync's two most latency- and memory-sensitive surfaces: Apple Pencil writing/erasing and heavy iPad workloads (long notebooks, tall PDFs, bulk sync catch-up, Vision OCR, and sustained writing).

These three features are grouped together because they deliberately separate **deterministic, CI-runnable replay assertions** (`FT-005`) from **physical-hardware measurements** (`FT-006`, `FT-007`) that require a real Apple Pencil, ProMotion display, high-speed camera, and physical iPad thermal/battery telemetry:
- **FT-005** expands the existing `padsync.pencil-recording` fixture corpus and replay harness with real physical Pencil gestures (writing, pressure, tilt, palm rest, squeeze, eraser near-miss, cancelled gesture) and adds a separate native outcome record so web pointer replay and native PencilKit outcomes are never conflated.
- **FT-006** pairs high-frame-rate video of physical Pencil tip contact -> first visible ink with app-side timing markers under controlled zoom and refresh rate settings.
- **FT-007** builds repeatable on-device workload runners and trace-analysis scripts for long notebooks, tall PDFs, sync catch-up, OCR, and extended thermal/battery sessions.

**Builds directly upon:**
- [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) (`PS-002`, `PS-052`) — reliable web eraser hit-testing and native provisional-erase reconciliation on near-miss/cancel.
- [13 · Ink rendering and live statistics](13-ink-rendering-and-live-statistics.md) (`PS-084`) — avoiding hidden section-stats rereads while writing.
- [16 · Native rendering and snapshot recovery](16-native-rendering-and-snapshot-recovery.md) (`PS-053`) — bounded PDF bitmap memory on tall pages.
- [17 · Native observers and handwriting search](17-native-observers-and-handwriting-search.md) (`PS-088`, `PS-090`, `PS-091`) — lightweight notebook observation, covering-index freshness queries, and bounded off-main-actor OCR rasterization.
- [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (`PS-089`) — background-executor snapshot/pull decoding.
- [19 · Notebook export fidelity and memory](19-notebook-export-fidelity-and-memory.md) (`PS-030`) — bounded-memory PDF export.
- [30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md) (`FT-001`) — native+web harness for verifying near-miss stroke preservation across both devices after reopen.

**Unlocks downstream steps:** Provides the regression baselines and performance guardrails needed before adding new ink layers (`FT-037`), recovery history (`FT-014`), and offline library workloads (`FT-015`).

## Existing Foundations & Key Files

- [src/ink/recording/schema.ts](../../src/ink/recording/schema.ts) — `padsync.pencil-recording` v1 schema, `SAMPLE_FIELDS`, `TOUCH_FIELDS`, `TransformSnapshot`, `PointerRecord`
- [src/ink/recording/recorder.ts](../../src/ink/recording/recorder.ts) — `PencilRecorder` (pure event-shaped recorder)
- [src/ink/recording/capture.ts](../../src/ink/recording/capture.ts) — `attachInputCapture`, `captureEnvironment`, `surfaceTransform`
- [src/ink/replay.ts](../../src/ink/replay.ts) — `PencilReplayer`, `ReplayHost`, `diffStrokes`
- [src/ink/replay-harness.ts](../../src/ink/replay-harness.ts) — `runReplay()`, `ReplayReport`, `StrokeMetrics`, `fnv1a` fingerprints (`fingerprint`, `outlineFingerprint`)
- [src/components/PencilLab.tsx](../../src/components/PencilLab.tsx) and [src/components/PencilTestView.tsx](../../src/components/PencilTestView.tsx) — `/pencil-lab` and `/pencil-test` capture/replay UIs
- [tests/pencil-fixtures.test.ts](../../tests/pencil-fixtures.test.ts), [tests/pencil-replay.test.ts](../../tests/pencil-replay.test.ts), [tests/pencil-regression.test.ts](../../tests/pencil-regression.test.ts) — existing `npm run test:pencil` suite
- [tests/helpers/pencil-fixtures.ts](../../tests/helpers/pencil-fixtures.ts) and [tests/helpers/synthetic-pencil.ts](../../tests/helpers/synthetic-pencil.ts) — synthetic fixture generator
- [tests/fixtures/pencil/ipad-handwriting-2026-11-18.pencil.json](../../tests/fixtures/pencil/ipad-handwriting-2026-11-18.pencil.json) and [tests/fixtures/pencil/ipad-math-2026-11-18.pencil.json](../../tests/fixtures/pencil/ipad-math-2026-11-18.pencil.json) — existing real iPad fixtures
- [docs/developer/05-ink-and-editor.md](../../docs/developer/05-ink-and-editor.md) and [docs/developer/12-testing-and-operations.md](../../docs/developer/12-testing-and-operations.md) — capture/replay format and baseline workflow
- [docs/developer/03-sync.md](../../docs/developer/03-sync.md) — timing instrumentation conventions
- [src/lib/perf-watch.ts](../../src/lib/perf-watch.ts) and [src/lib/lags.ts](../../src/lib/lags.ts) — web DOM/canvas memory and frame-lag probes
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) — PencilKit canvas, provisional erase, stroke persistence
- [ios/PadSync/Controls/PencilHover.swift](../../ios/PadSync/Controls/PencilHover.swift) — Pencil hover/squeeze interactions
- [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift) — PDF rasterization and `NSCache` cost limits
- [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift) — `HandwritingReader` Vision OCR and `HandwritingIndex` freshness queries
- [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift) — notebook metadata observation
- [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) — snapshot/pull decoding and batching
- [scripts/benchmark-tiles.mjs](../../scripts/benchmark-tiles.mjs) — existing tile benchmark pattern

---

## FT-005 · Physical Pencil capture and deterministic replay

**After issue fixes · Pencil** — Environment & input: One person supplies physical gestures and expected outcomes. Replay and comparison are automated. | Related issues: PS-002, PS-039, PS-052

### User & System Goal
Build a comprehensive, device-attributed Pencil fixture suite covering real physical gestures — ordinary writing, pressure ramps, tilt/azimuth changes, palm rest, Pencil Pro squeeze, an eraser near-miss, and a cancelled gesture — while keeping **native PencilKit outcomes** cleanly separated from **web pointer-event replay samples**, so any regression in palm rejection, erasing, or stroke fidelity is caught deterministically by `npm run test:pencil` and native tests.

### Codebase Integration Points
- **Web recording schema & harness**: Extend [src/ink/recording/schema.ts](../../src/ink/recording/schema.ts) and [src/ink/replay-harness.ts](../../src/ink/replay-harness.ts) (backwards-compatible with v1 recordings in `tests/fixtures/pencil/`) to carry structured fixture metadata:
  - `captureDevice` (e.g., `"iPad Pro 13-inch (M4)"`, `"Apple Pencil Pro"`), `inputPath` (`"web-pointer"` vs `"native-pencilkit"`), `gestureKind` (`"writing" | "pressure" | "tilt" | "palm-rest" | "squeeze" | "eraser-near-miss" | "cancelled"`), and `expectedOutcome` (e.g., expected committed stroke count, expected surviving target stroke IDs, expected discarded count, expected tool/palette transition).
- **Web capture UI**: Extend [src/components/PencilLab.tsx](../../src/components/PencilLab.tsx) so an operator can pick a gesture preset (`palm-rest`, `eraser-near-miss`, `cancelled`, etc.), seed a target stroke on the surface for eraser near-miss tests, and export the fixture with its `captureDevice`, `inputPath: "web-pointer"`, and `expectedOutcome` populated.
- **Native PencilKit outcome recorder (`#if DEBUG`)**: Add a small native capture/export helper in `ios/PadSync/` (e.g., triggered from a debug sheet or `TestControlServer`) that records native `PKCanvasView` / `UIPencilInteraction` (`squeeze` / double-tap) / `SectionView` provisional-erase outcomes into a separate `tests/fixtures/pencil/native/*.native-outcome.json` format (recording `captureDevice`, `inputPath: "native-pencilkit"`, initial stroke IDs, gesture kind, `drawingDidChange` fired boolean, provisional-erased IDs, final SQLite stroke IDs, and post-reopen stroke IDs).
- **Regression suite**: Extend [tests/pencil-fixtures.test.ts](../../tests/pencil-fixtures.test.ts) and [tests/pencil-regression.test.ts](../../tests/pencil-regression.test.ts), plus add `ios/PadSyncTests/PencilOutcomeReplayTests.swift` and a two-device near-miss verification hook using the `FT-001` harness.

### Architecture, Data Model & Edge Cases
- **Strict separation of input paths**: Never feed native `PKStroke` data into the web `PencilReplayer` or pretend web pointer events prove PencilKit's internal palm rejection. Every fixture explicitly declares `inputPath: "web-pointer"` or `inputPath: "native-pencilkit"`.
- **Eraser near-miss & cancelled gesture (`PS-002`, `PS-052`)**:
  - Web: Seed a known stroke in the replay fixture, replay an eraser path passing within 2–4 px outside the stroke's hit radius (`hitStrokes`), and assert `deleted === false` and zero tombstones emitted.
  - Native: Exercise a near-miss and a cancelled gesture (`touchesCancelled` / system gesture interruption) on a real iPad, verify provisional deletions reconcile back to live when `PKCanvasView` leaves the drawing unchanged (`PS-052`), and verify the target stroke survives on **both iPad and Mac** after sync and cold reopen (`FT-001`).
- **Squeeze gesture**: On web (`PencilLab`), record any browser-surfaced events (or document that Safari does not expose Pencil Pro squeeze to DOM events); on native (`PencilHover.swift` / `UIPencilInteractionDelegate`), record the squeeze phase and resulting tool/fan state transition in the native outcome fixture.
- **Deterministic diffing**: `compareBaselines()` in [src/ink/replay-harness.ts](../../src/ink/replay-harness.ts) must fail loudly when `fingerprint`, `outlineFingerprint`, surviving stroke IDs, or `expectedOutcome` changes, printing the exact fixture name and differing metric.

### Step-by-Step Implementation Plan
1. Extend `src/ink/recording/schema.ts` and `src/ink/replay-harness.ts` with optional `fixtureMeta` (`captureDevice`, `inputPath`, `gestureKind`, `expectedOutcome`) while keeping all existing v1 fixtures valid.
2. Add gesture-preset selection and target-stroke seeding (for eraser near-miss) to `src/components/PencilLab.tsx`.
3. Add the native outcome schema + `#if DEBUG` capture helper in `ios/PadSync/` and unit/replay tests in `ios/PadSyncTests/PencilOutcomeReplayTests.swift`.
4. Capture synthetic placeholder fixtures first (marked `source: "synthetic"`) so CI exercises every gesture path immediately, then capture physical iPad + Apple Pencil Pro sessions (marked `source: "device"`) for all seven gesture categories and commit their baselines under `tests/fixtures/pencil/`.
5. Add an automated test asserting that mutating an expected outcome or stroke survival causes `npm run test:pencil` to fail with a clear diff.

### Acceptance & Verification Plan
- **Automated**:
  - `npm run test:pencil` passes for all web fixtures and fails when a fixture outcome is perturbed.
  - `xcodebuild ... -only-testing:PadSyncTests/PencilOutcomeReplayTests` passes for all native outcome fixtures.
  - Near-miss fixture replayed through the `FT-001` native+web harness confirms the target stroke remains live on both iPad and Mac after cold reopen.
- **Human/device**: Operator supplies physical gestures on the target iPad + Apple Pencil and signs off expected outcomes in the committed fixture metadata; record device model and iPadOS version in Handoff.

---

## FT-006 · Tip-to-visible-ink latency measurement

**After issue fixes · Performance** — Environment & input: Person positions the camera and writes on the target iPad | Related issues: None listed

### User & System Goal
Measure true end-to-end **physical Pencil tip contact -> first visible ink pixel** latency (in milliseconds) at a fixed zoom and display refresh setting, paired with app-side timestamp telemetry, so future ink/rendering changes can be evaluated against saved, comparable hardware baselines rather than guesswork.

### Codebase Integration Points
- **App-side timing markers**:
  - **Native (`#if DEBUG` / benchmark mode)**: Instrument [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (`touchesBegan` / `PKCanvasViewDelegate` + `CADisplayLink` presentation timestamp) to log per-stroke `{ strokeIndex, touchTimestamp, estimatedVsyncMs, commitMs, zoomScale, maxDisplayFps }` and optionally flash a high-contrast corner fiducial marker synchronized with the stroke's first presented frame for unambiguous video frame alignment.
  - **Web (`/pencil-lab` / [src/components/PencilLab.tsx](../../src/components/PencilLab.tsx))**: Add a "Latency Run" mode that fixes zoom (e.g., `1.0x`), displays current refresh rate (measured via `requestAnimationFrame` delta), logs `{ strokeIndex, eventTimeStamp, recvTime, rafPresentTime }` per stroke, and exports a JSON timing sidecar.
- **Video-analysis & report script**: Add `scripts/pencil-latency.mjs` (Node CLI) that ingests:
  - Video metadata (`cameraFps`, e.g., 240 fps slow-mo iPhone video -> 4.17 ms/frame resolution) and a CSV/JSON table of manually or semi-automatically marked `(strokeIndex, contactFrame, firstInkFrame)` pairs (optionally extracting frame strips around each stroke using `ffmpeg` if available for easy human frame verification).
  - The app-side timing JSON sidecar.
  - Computes per-stroke latency `(firstInkFrame - contactFrame) * (1000 / cameraFps)`, sample count `N`, median (p50), p90, p95, max, and flags any measurement `<= 1000 / cameraFps` as **below camera resolution (`< 1 frame`)**.
  - Saves comparable baseline JSON + Markdown summary under `docs/benchmarks/` (or a scratch/artifact directory) with `{ hardware, ipadosVersion, appMode, zoom, displayRefreshHz, cameraFps, sampleCount, medianMs, p95Ms, appPipelineMedianMs }`.

### Architecture, Data Model & Edge Cases
- **Why video is mandatory**: As noted in [src/ink/replay-harness.ts](../../src/ink/replay-harness.ts) lines 17–19, neither JavaScript nor UIKit can observe display scanout-to-photon latency directly; high-speed video (240 fps or higher) is the ground truth.
- **Controlled test conditions**: Lock zoom (e.g. `100%`), disable Low Power Mode (which caps ProMotion from 120 Hz to 60 Hz), record `UIScreen.main.maximumFramesPerSecond` (native) or measured rAF rate (web), and use at least `N >= 20` repeated strokes per run so median and p95 are meaningful.
- **Camera resolution floor**: At 240 fps, 1 frame = `4.17 ms`. Any stroke where `firstInkFrame - contactFrame <= 1` MUST be explicitly tagged `belowCameraResolution: true` rather than reported as `0 ms` or falsely precise.
- **Comparability**: `scripts/pencil-latency.mjs compare <baseline.json> <candidate.json>` must refuse (or warn prominently) if `hardware`, `appMode`, `zoom`, or `displayRefreshHz` differ between runs.

### Step-by-Step Implementation Plan
1. Add a `#if DEBUG` latency-run telemetry toggle + JSON export in `ios/PadSync/` (capturing `maximumFramesPerSecond`, `zoomScale`, and per-stroke touch-to-present timestamps) and an equivalent mode in `src/components/PencilLab.tsx`.
2. Build `scripts/pencil-latency.mjs` with `analyze` (computes p50/p90/p95/max, flags `< 1 frame` measurements, correlates app timing sidecar) and `compare` (diffs candidate vs saved baseline).
3. Add unit tests (`tests/pencil-latency.test.ts`) verifying frame-to-ms math, percentile calculation, sub-resolution flagging, and baseline comparison guards.
4. Run a physical baseline capture session on the target iPad (camera at >= 240 fps, `N >= 20` strokes) and archive the baseline JSON + report.

### Acceptance & Verification Plan
- **Automated**: `npx vitest run tests/pencil-latency.test.ts` passes (exact math, sub-resolution detection, baseline diffing).
- **Physical run**: Execute one full native (and optionally web) baseline session on the target iPad; verify report includes contact frame, first-visible-ink frame, camera FPS, sample count, median and tail (p95/max) latency, sub-resolution flags, and saved baseline file.

---

## FT-007 · On-device workload profiling

**After issue fixes · Performance** — Environment & input: Automated workload and trace analysis on an attached iPad, with a person available for setup | Related issues: PS-030, PS-053, PS-084, PS-088, PS-089, PS-090, PS-091

### User & System Goal
Create a repeatable, automated on-device profiling suite for the five heaviest real-world padSync workloads — **long notebook**, **tall PDF**, **sync catch-up**, **Vision OCR**, and **sustained writing** — plus an **extended thermal & battery session**, capturing frame intervals, peak physical memory, output completeness, thermal state, and battery delta on the same attached iPad hardware so regressions are caught objectively.

### Codebase Integration Points
- **Native workload driver (`#if DEBUG` / profiling build)**: Add a deterministic workload runner in `ios/PadSync/` (invocable via launch arguments `-profileWorkload <name>` or `TestControlServer`) that seeds/runs each scenario using real production components:
  1. `long-notebook`: 50 sections, 10,000 strokes (`PS-088`) — scroll top-to-bottom + draw 50 strokes while measuring `CADisplayLink` frame intervals and SQLite query latency.
  2. `tall-pdf`: Maximum-aspect-ratio PDF page (e.g., 1,376 × 11,008 pt) zoomed to 4× (`PS-053`, [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift)) — verify peak memory stays bounded and rendered output is non-blank/readable.
  3. `sync-catchup`: Apply a large snapshot (~10,000+ rows / multi-MB payload) and push a full dirty batch while scrolling (`PS-089`, [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift)).
  4. `ocr-index`: Index 50+ stale handwritten sections through `HandwritingIndex` / `HandwritingReader` (`PS-090`, `PS-091`, [ios/PadSync/Notebook/Handwriting.swift](../../ios/PadSync/Notebook/Handwriting.swift)) — verify all sections are indexed and searchable.
  5. `sustained-writing` + `extended-session`: Continuous stroke generation + live stats/sync over a configurable duration (e.g., 2 min quick / 20–30 min extended thermal/battery run).
- **On-device telemetry collector**: Inside the `#if DEBUG` profiler, sample every 1 s:
  - Frame intervals (`CADisplayLink` target vs actual timestamp -> p50, p95, p99, dropped frames > 16.7 ms / > 8.3 ms at 120 Hz).
  - Physical memory footprint (`task_vm_info.phys_footprint` in MiB -> peak and final).
  - Device conditions: `ProcessInfo.processInfo.thermalState` (`nominal`/`fair`/`serious`/`critical` timeline), `UIDevice.current.batteryLevel` & `batteryState` (`unplugged`/`charging`/`full`), run duration, and workload-specific **output completeness** metrics (sections rendered, strokes persisted, OCR sections indexed, PDF tile/page non-empty check).
- **Host orchestrator & Instruments wrapper**: Add `scripts/profile-ipad.mjs` on the Mac that:
  - Drives an attached iPad via `xcrun devicectl` and optionally records an `xcrun xctrace record --template "Time Profiler"` / `"Allocations"` / `"Animation Hitches"` trace alongside the app's JSON telemetry.
  - Compares `baseline.json` vs `candidate.json` (requiring identical device model, OS version, and charging state for thermal/battery comparisons) and prints a structured pass/fail table.

### Architecture, Data Model & Edge Cases
- **Completeness alongside speed**: A fast run that silently dropped frames, skipped OCR pages, or returned a blank PDF tile is a **failure**, not a speedup. Every workload report MUST include `completeness: { expected, actual, ok }`.
- **Charging state & thermal hygiene**: Thermal and battery deltas are meaningless if one run was plugged into 30 W USB-C and the other was on battery, or if the device started at `thermalState == .serious`. The runner MUST record `chargingState` and `initialThermalState` and warn if `initialThermalState != .nominal`.
- **Web companion check (`PS-030`, `PS-084`)**: Also wire [src/lib/perf-watch.ts](../../src/lib/perf-watch.ts) and [scripts/benchmark-tiles.mjs](../../scripts/benchmark-tiles.mjs) into the comparison report for web-side long-notebook export and ink-with-hidden-stats profiling.

### Step-by-Step Implementation Plan
1. Add `#if DEBUG` `WorkloadProfiler.swift` in `ios/PadSync/` implementing `CADisplayLink` frame-interval tracking, `phys_footprint` memory sampling, thermal/battery telemetry, and the five deterministic workload runners with completeness assertions.
2. Add unit tests in `ios/PadSyncTests/` verifying telemetry aggregation (percentiles, peak memory, completeness checks) on a small fixture.
3. Build `scripts/profile-ipad.mjs` (`run`, `compare`) supporting `xcrun devicectl` + optional `xcrun xctrace` capture and JSON report comparison.
4. Capture baseline traces on the attached target iPad (including one extended unplugged session for thermal/battery behavior) and verify candidate comparison catches regressions.

### Acceptance & Verification Plan
- **Automated (host + simulator)**:
  - Unit tests for profiler metrics and `scripts/profile-ipad.mjs compare` pass.
  - Simulator dry-run completes all 5 workloads with `completeness.ok === true`.
- **On-device (attached physical iPad)**:
  - Capture baseline and candidate traces on the same iPad hardware for all 5 workloads + extended session.
  - Verify report records frame intervals (p50/p95/hitches), peak `phys_footprint` MiB, output completeness, `thermalState` transitions, battery delta, run duration, and charging state.

---

## Step-Wide Verification Gate

Before marking Step 31 complete, run:
1. `npm run typecheck`
2. `npm run test:pencil`
3. `npm test`
4. `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
5. Record physical iPad + Pencil capture baselines (`FT-005`), high-speed camera latency run (`FT-006`), and attached-iPad workload + extended thermal/battery traces (`FT-007`) in Handoff (leave any unrun hardware measurement explicitly marked pending).

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm run test:pencil` ✓ (57 tests); `npm test` ✓ (154 files, 1,474 tests; `tests/ink-tile-warm.test.ts`'s wall-clock budget check failed twice while two simulators were busy on this Mac, and passed alone and once they were shut down); `npm run check:ios-renderer` ✓; `xcodegen` + `xcodebuild test` ✓ (198 tests in 56 suites). No physical capture, camera run or attached-iPad profile was made in this session: an iPad Pro 13-inch (M4) is paired with this Mac, but installing a Debug build replaces the padSync app on it, so it waits for the owner's go-ahead.

- [ ] FT-005 — Software done; **pending: physical iPad + Apple Pencil Pro captures of each gesture, signed off**. Web: optional `fixture` metadata on recordings (`src/ink/recording.ts`: `captureDevice`, `inputPath: "web-pointer"`, `gestureKind`, `seed`, `expectedOutcome`; all earlier recordings stay valid); the replay harness seeds strokes on their sections, collects erases through a new `onErase` controller callback and reports `outcome` for fixtures; `checkOutcome` names the fixture and field that differ (`src/ink/replay-harness.ts`). Synthetic fixtures (`tests/helpers/pencil-fixtures.ts` → `tests/fixtures/pencil/gesture-*.pencil.json` + baselines): writing, pressure, tilt, palm-rest (touch never inks), eraser-near-miss (3 units clear: the seed survives), eraser-hit, cancelled (the web keeps ink written before a pointercancel). `tests/pencil-outcomes.test.ts` (in `npm run test:pencil`): every fixture replays to its outcome, device fixtures must be signed off, a perturbed outcome fails with the fixture and field. Pencil lab (`src/components/PencilLab.tsx`): gesture picker, capture device, sign-off, eraser target seeding, and the recorded outcome saved as the expected one. Native: `padsync.native-pencil-outcome` format (`tests/fixtures/pencil/native/`, bundled into the test target via `ios/project.yml`), five synthetic fixtures (writing, eraser-near-miss, eraser-hit, cancelled, squeeze), `ios/PadSyncTests/PencilOutcomeReplayTests.swift` replaying them through the real editor and a cold reopen ✓, and a Debug-only `PencilOutcomeRecorder` (`ios/PadSync/Debug/`) that writes device captures to Documents. Cross-device: `scripts/two-device/ft005-near-miss.mjs` (new `eraserPass` control action) — the stroke saved erased mid-pass comes back live on the iPad, the Mac and the Worker after both reopen cold ✓. Squeeze: Safari exposes no squeeze event to pages, so it is native only (documented in the lab and the doc). Procedure: `docs/developer/12-testing-and-operations.md`.
- [ ] FT-006 — Software done; **pending: the physical camera run (≥ 240 fps, ≥ 20 strokes) and its saved baseline**. `scripts/pencil-latency-lib.mjs` + `scripts/pencil-latency.mjs` (`analyze`: frames → ms, nearest-rank p50/p90/p95/max, ≤ 1 frame flagged `belowCameraResolution`, joins the app sidecar, warns on < 20 strokes, Low Power Mode or a refresh mismatch, writes JSON + Markdown; `compare`: refuses other hardware/mode/zoom/refresh, notes a change within one camera frame; `frames`: ffmpeg strips to read frames off). `tests/pencil-latency.test.ts` 7 ✓. App side: Debug-only `LatencyProbe` (`-latencyRun`: Pencil touch timestamp → the CADisplayLink frame's target time → save time, a black corner square flashed on that frame, sidecar in Documents/latency) and the Pencil lab's "Latency run" (zoom 100%, measured refresh rate, per-stroke event/handler/rAF times, the same corner square, Save timing).
- [ ] FT-007 — Software and simulator dry run done; **pending: baseline and candidate runs on the attached iPad, including an extended unplugged thermal/battery session**. Debug-only `WorkloadProfiler` (`ios/PadSync/Debug/WorkloadProfiler.swift`, `-profileWorkload`): long notebook (50 sections, 10,000 strokes: scroll + 50 strokes), tall PDF (1,376 × 11,008 pt at 4×, checked within the pixel budget and not blank), sync catch-up (10,000 rows applied page by page while scrolling), handwriting index (50 sections), sustained writing; each on its own temporary store with sync off; per-frame intervals, `phys_footprint` peak, thermal timeline, battery, charging state, initial thermal warning, and completeness. `ProfileStatsTests` 4 ✓. `scripts/profile-ipad.mjs` (`run` on a simulator or `--device` with optional `--trace`; `compare` with `scripts/profile-lib.mjs`, `tests/profile-ipad.test.ts` 3 ✓). Simulator dry run (iPad Pro 11-inch (M5) simulator, `--seconds 20`): all five complete — long notebook 50/50 sections mounted, 10,050 strokes, p95 16.67 ms; tall PDF 8.39 MP render, 14% inked; sync catch-up 10,600 rows, p95 41 ms, peak 637 MiB; handwriting 50/50; sustained writing 153/153 strokes. (The first dry run caught a profiler bug: the scroll aimed at the bottom measured before sections grew, so 7 never mounted; fixed.) Simulator numbers say nothing about the device.

[Previous step](30-signed-in-sync-and-recovery-simulations.md) · [Next step](32-apple-integration-and-accessibility-checks.md)
