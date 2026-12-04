# 16 · Native rendering and snapshot recovery

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens the native iPad rendering, caching, and Ask AI snapshot pipeline across `BlockRenderer`, `PDFStore`, and `SectionView`:
1. **PS-012** replaces `BlockRenderer`'s fragile file-size version check with a SHA-256 content digest across all bundled `Renderer/` resources so app updates never reuse stale block snapshots.
2. **PS-053** bounds `PDFStore`'s raster bitmap pixel count before allocation so tall PDF pages at high zoom cannot request ~925 MiB bitmaps and crash the app.
3. **PS-057** keys `SectionView`'s PDF render state by `(documentId, page, size, scale)` and manages `pdfStatus` consistently so reordered or replaced PDF sections never stick on a loading label or stale page image.
4. **PS-058** resolves `BlockRenderer`'s pending startup continuation when WebKit terminates the content process so the serialized render/Ask AI queue recovers instead of deadlocking forever.
5. **PS-059** marks `SectionView.strokesLoaded = true` on the first successful empty observation so uninked pages settle immediately instead of stalling 2–5 s on snapshot timeouts.

**Sequencing context:** Builds on Step 15 ([15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md), `PDFStore.swift`). Step 17 ([17 · Native observers and handwriting search](17-native-observers-and-handwriting-search.md)) and Step 20 ([20 · Renderer and offline asset builds](20-renderer-and-offline-asset-builds.md), PS-077 deterministic renderer bundle freshness) build directly on `BlockRenderer`'s content-hashed versioning and `SectionView`'s lifecycle.

**Cross-cutting invariants:**
- Test with a tall maximum-ratio PDF, an empty (uninked) page, a reordered/replaced PDF section, and an injected WebKit termination during renderer startup.
- Verify bounded bitmap allocation, cleared loading overlays, fast empty-page settlement, and queue recovery after WebKit termination.

## Key Files & References

- [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift) — `version` (lines 34–39), `key(_:index:)` (lines 51–54), serialized `queue` (`render`, `bundle`, `study`, lines 67–126), `prepare()` and `WKNavigationDelegate` callbacks (lines 151–196).
- [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift) — `image(documentId:page:size:scale:)` and `cachedImage` (lines 35–65).
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) — `apply(section:)` (lines 192–208), `renderPDF(zoom:displayScale:)` and `showPDF(_:)` (lines 323–357), `observe()` (lines 361–393), `settle(timeout:)` (lines 656–662).
- [ios/PadSyncTests/BlockRendererTests.swift](../../ios/PadSyncTests/BlockRendererTests.swift) — existing `BlockRenderer` tests.
- [ios/PadSyncTests/RenderWidthTests.swift](../../ios/PadSyncTests/RenderWidthTests.swift) — existing native render width tests.
- [ios/PadSyncTests/SectionsTests.swift](../../ios/PadSyncTests/SectionsTests.swift) — existing native section tests.

## PS-012 · Renderer changes can reuse obsolete notebook snapshots

**Medium · Risk · Native renderer cache** — Primary: [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift) (near line 37)

### Problem & Root Cause
In [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift#L35-L39):
```swift
private static let version: String = {
    let url = Bundle.main.url(forResource: "renderer", withExtension: "js", subdirectory: "Renderer")
    let size = (try? url?.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
    return "1-\(size ?? 0)"
}()
```
`key(_:index:)` (lines 51–54) hashes `"\(Self.version)|\(section.id)|\(section.hlc)|\(index)"` to look up cached PNGs and height metadata in `Caches/blocks/`. Because `version` uses only `renderer.js`'s byte count:
1. Any same-length edit to `renderer.js` produces the exact same cache key.
2. Any change to `index.html`, `renderer.css`, or KaTeX fonts/assets inside `Renderer/` does not change `version` at all.

After an app update, readers can continue seeing stale cached block PNGs and heights until a section's `hlc` or `index` happens to change.

### Affected Callers & Edge Cases
- **Deterministic directory traversal**: `FileManager.default.enumerator` order is filesystem-dependent. Collect all regular files under `Renderer/`, sort by relative path (`lexicographical`), and feed both the relative path and file bytes into a streaming `CryptoKit.SHA256` hasher.
- **Missing directory fallback**: If `Bundle.main.url(forResource: "Renderer", withExtension: nil)` is missing in an unusual test environment, return a stable fallback string without crashing.
- **Startup cost**: `Renderer/` is small (a few static JS/CSS/HTML files); hashing once in a `static let` takes < 5 ms and runs only once per process launch.
- **Cache growth**: Old cache files in `Caches/blocks/` are OS-purgeable; no destructive wipe is required on version change, though keys with the new digest will cleanly miss and regenerate.

### Implementation Plan
1. In [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift#L34-L39), extract a `static func resourceDigest(in directory: URL) -> String`:
   - Enumerate all non-directory files under `directory`, compute their path relative to `directory`, sort ascending.
   - Stream each file's relative path (UTF-8 + NUL separator) and raw bytes into `SHA256`, returning the first 16 hex bytes (or full 64-char hex).
2. Set `BlockRenderer.version` to `"2-\(dir.map(resourceDigest(in:)) ?? "missing")"`.
3. Keep `key(_:index:)` hashing `"\(Self.version)|\(section.id)|\(section.hlc)|\(index)"`.

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/BlockRendererTests.swift](../../ios/PadSyncTests/BlockRendererTests.swift):
  - Create a temp `Renderer/` directory with `index.html`, `renderer.js`, and `renderer.css`.
  - Compute `BlockRenderer.resourceDigest(in:)`, modify 1 byte inside `renderer.js` **preserving exact file length**, and assert the digest changes.
  - Modify `renderer.css` (leaving `renderer.js` untouched) and assert the digest changes.
  - Verify calling `resourceDigest(in:)` twice on unchanged files returns identical strings.

---

## PS-053 · One supported tall PDF page can request a bitmap of about 925 MiB

**High · Risk · Native PDF rendering** — Primary: [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift) (near line 35)

### Problem & Root Cause
In [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift#L35-L57):
```swift
let format = UIGraphicsImageRendererFormat()
format.scale = scale
format.opaque = true
let image = UIGraphicsImageRenderer(size: size, format: format).image { ctx in ... }
images.setObject(image, forKey: key, cost: Int(size.width * size.height * scale * scale * 4))
```
`SectionView.renderPDF(zoom:displayScale:)` ([ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift#L330)) requests `scale` up to `displayScale * 2` (`4.0` on a 2× iPad). For a supported tall PDF page (e.g., `1,376 × 11,008` points—the 8:1 aspect ratio allowed by `pdf-meta.ts`), `size.width * scale * size.height * scale` is **~242 million pixels**, which allocates **~925 MiB** of RGBA backing store for a single page before `NSCache` (which has `totalCostLimit = 256 MiB`) even sees it.

### Affected Callers & Edge Cases
- **Normal pages unaffected**: Standard Letter/A4 pages (`792 × 1024` pt) at `scale = 4.0` are `~13 million pixels` (~50 MiB); setting a pixel budget around `16_000_000`–`24_000_000` pixels (~64–96 MiB max per page) AND a max single-axis pixel cap (e.g., `8192` px) keeps ordinary pages crisp at full 4× zoom while clamping extreme tall pages cleanly.
- **Cache key accuracy**: Currently line 36 uses `"\(documentId):\(page):\(scale)"`, omitting `size` (width/height). If a PDF page is rendered at different widths (e.g., normal vs. reading-margin width), include `Int(size.width.rounded())` and `Int(size.height.rounded())` (or `effectiveScale`) in the cache key, and pass the bounded `effectiveScale` into `format.scale` and `cost`.
- **Coordinate transform invariant**: `UIGraphicsImageRenderer(size: size, format: format)` draws in **point** coordinates (`size`) regardless of `format.scale`; lowering `format.scale` from `4.0` to `effectiveScale` preserves exact layout geometry and aspect ratio with zero coordinate bugs.
- **Degenerate inputs**: Guard `size.width > 0 && size.height > 0 && scale > 0` to avoid division by zero or invalid `CGContext` creation.
- **`cachedImage` lookup**: `SectionView.renderPDF` calls `cachedImage(documentId:page:scales:)` (line 337); ensure `cachedImage` checks using the same key format (or computes `boundedScale` for each candidate scale) so instant preview hits still work.

### Implementation Plan
1. In [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift):
   - Add constants `static let maxRasterPixels: CGFloat = 16_000_000` (~64 MiB at 4 B/px) and `static let maxRasterDimension: CGFloat = 8192`.
   - Add a pure helper:
     ```swift
     static func boundedScale(size: CGSize, requestedScale: CGFloat, maxPixels: CGFloat = maxRasterPixels, maxDimension: CGFloat = maxRasterDimension) -> CGFloat
     ```
     that clamps `requestedScale` by `sqrt(maxPixels / max(1, size.width * size.height))` and `maxDimension / max(1, max(size.width, size.height))` (with a sensible floor like `min(requestedScale, ...)` and positive minimum `0.25`).
   - In `image(documentId:page:size:scale:)`: compute `effectiveScale = Self.boundedScale(size: size, requestedScale: scale)`, use `effectiveScale` in `format.scale`, cache key, and `cost` (`Int(ceil(size.width * effectiveScale) * ceil(size.height * effectiveScale) * 4)`).
   - Update `cachedImage` to match the updated cache key (passing `size` or checking the bounded scale).

### Verification & Regression Tests
- Add unit tests in [ios/PadSyncTests/RenderWidthTests.swift](../../ios/PadSyncTests/RenderWidthTests.swift) (or a new `ios/PadSyncTests/PDFStoreTests.swift`):
  - Test `PDFStore.boundedScale(size: CGSize(width: 1376, height: 11008), requestedScale: 4.0)` produces `width * eff * height * eff <= maxRasterPixels` (~64 MiB) and `max(width, height) * eff <= maxRasterDimension`.
  - Test a standard page (`792 × 1024`) at `requestedScale: 2.0` and `3.0` retains its full un-clamped scale.
  - Render a synthetic tall 1-page `PDFDocument` (e.g., `1376 × 11008` pt) via `PDFStore` at `scale = 4.0` and verify returned `UIImage` pixel dimensions (`cgImage.width * cgImage.height`) stay within budget and `image.size` matches the requested point size.

---

## PS-057 · Reapplying a PDF section at fixed scale can leave its loading label visible

**Medium · Confirmed · Native PDF display** — Primary: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (near line 199)

### Problem & Root Cause
In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift#L192-L208):
```swift
if let pdf = data["pdf"] {
    titleLabel.isHidden = true
    pdfView.isHidden = false
    pdfStatus.text = "PDF page \(pdf["page"]?.int ?? 0) · loading"
}
```
And in `renderPDF(zoom:displayScale:)` ([ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift#L323-L351)):
```swift
let scale = min(displayScale * 2, max(displayScale / 2, (displayScale * zoom * 4).rounded(.up) / 4))
guard scale != renderedScale else { return }
renderedScale = scale
```
Two defects occur when `apply(section:)` is called on an already-mounted PDF section at fixed zoom:
1. **Stuck loading overlay**: Reordering a PDF page updates `section.data.order`/`hlc`, causing `NotebookViewController` to call `apply(section:)`. Line 199 overwrites `pdfStatus.text` with `"PDF page N · loading"`, then `renderPDF` sees `scale == renderedScale` and returns early—never clearing `pdfStatus.text`.
2. **Stale PDF image on document/page change**: Because `renderedScale` tracks only `scale` (not `documentId`, `page`, or `size`), replacing a section's PDF document or page number at the same zoom hits `guard scale != renderedScale else { return }` and keeps showing the old PDF image.

### Affected Callers & Edge Cases
- **Switching from PDF section to non-PDF section (or vice versa)**: Reset `renderedPDF = nil` and `pdfView.image = nil` when `data["pdf"] == nil`, and cancel `pdfTask`.
- **Same document/page, zoom change only**: Keep the existing `pdfView.image` visible while the higher-resolution render runs in the background (no flash of `"loading"` text when `pdfView.image != nil` for the same `(documentId, page)`!).
- **Different document or page**: Immediately clear `pdfView.image = nil`, show `"PDF page \(page) · loading"`, set `pdfSettled = false`, and start a new `pdfTask`.
- **Task cancellation / out-of-order completion**: Check `!Task.isCancelled` AND verify `self.requestedPDF == key` before calling `showPDF(image)` or setting an error message, so a cancelled/stale render can never overwrite a newer page.
- **Error retry**: If `store.image(...)` throws, clear `renderedPDF` (so a subsequent `renderPDF` call can retry), set `pdfSettled = true`, and show the error in `pdfStatus.text`.

### Implementation Plan
1. In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift):
   - Define a value type:
     ```swift
     struct PDFRenderKey: Equatable {
         let documentId: String
         let page: Int
         let width: CGFloat
         let height: CGFloat
         let scale: CGFloat
     }
     ```
     (and a `PDFIdentity: Equatable { let documentId: String; let page: Int; let width: CGFloat; let height: CGFloat }` or helper `samePage(as:)`).
   - Replace `renderedScale: CGFloat` with `private var displayedPDF: PDFRenderKey?` and `private var requestedPDF: PDFRenderKey?`.
   - In `apply(section:)` (lines 196–205):
     - If `let pdf = data["pdf"]`: extract `documentId`, `page`, `width`, `height`. If `displayedPDF` does NOT match this page identity (or `pdfView.image == nil`), clear `pdfView.image = nil`, clear `displayedPDF = nil`, set `pdfSettled = false`, and set `pdfStatus.text = "PDF page \(page) · loading"`. If it **does** match, leave `pdfView.image` and `pdfStatus.text = nil` untouched!
     - If `data["pdf"] == nil`: cancel `pdfTask`, set `displayedPDF = nil`, `requestedPDF = nil`, `pdfView.image = nil`, `pdfStatus.text = nil`, `pdfSettled = true`.
   - In `renderPDF(zoom:displayScale:)` (lines 323–351):
     - Build `key = PDFRenderKey(...)`.
     - If `displayedPDF == key`: ensure `pdfStatus.text = nil`, `pdfSettled = true`, and return.
     - If `requestedPDF == key`: return (already in flight for this exact key).
     - Set `requestedPDF = key`, cancel previous `pdfTask`, and only show `"loading"` if `pdfView.image == nil` (or `displayedPDF` is for a different page).
     - On success in `showPDF(image, key:)`: guard `requestedPDF == key`, set `displayedPDF = key`, `pdfView.image = image`, `pdfStatus.text = nil`, `pdfSettled = true`.

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/SectionsTests.swift](../../ios/PadSyncTests/SectionsTests.swift):
  - Mount a `SectionView` with PDF `(docA, page 1)`, render at `zoom = 1`, verify `pdfStatus.text == nil` and `pdfView.image != nil`.
  - Re-call `apply(section:)` with updated `order`/`hlc` (same `docA, page 1`) and call `renderPDF` at the same `zoom = 1` -> assert `pdfStatus.text == nil` and `pdfView.image` remains displayed.
  - Call `apply(section:)` with `(docB, page 2)` (or `(docA, page 2)`) and call `renderPDF` at the same `zoom = 1` -> assert a new render runs and replaces the image, then clears `pdfStatus.text`.

---

## PS-058 · WebKit termination during startup can stall the render queue

**Medium · Risk · Native renderer** — Primary: [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift) (near line 168)

### Problem & Root Cause
In [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift#L168-L171), `prepare()` suspends on `loaded: CheckedContinuation<Void, Error>?` waiting for `index.html` to finish loading. If iOS terminates the WebKit content process before `didFinish` or `didFail` fires, `webViewWebContentProcessDidTerminate(_:)` (lines 191–195) executes:
```swift
func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    ready = false
    self.webView?.removeFromSuperview()
    self.webView = nil
}
```
It drops `self.webView` **without resuming `loaded`**. As a result:
1. `prepare()` never returns or throws (and Swift also logs a leaked continuation warning).
2. Because `render` (line 80), `bundle` (line 99), and `study` (line 116) all chain onto `private var queue: Task<Void, Never>?` (`await previous?.value`), **every future block render, Ask AI bundle, and study prompt waits forever behind the dead startup**.

Additionally, `didFail` (line 184) sets `self.webView = nil` without calling `removeFromSuperview()`, and none of the delegate methods check `webView === self.webView` to ignore callbacks from a discarded web view.

### Affected Callers & Edge Cases
- **Double-resume crash protection**: Always capture and nil `loaded` atomically before calling `resume(...)` (`let c = loaded; loaded = nil; c?.resume(...)`) so a delegate race between `didFail` and `webViewWebContentProcessDidTerminate` can never resume the same `CheckedContinuation` twice.
- **Stale `WKWebView` callbacks**: Guard `guard webView === self.webView else { return }` in `didFinish`, `didFail`, `didFailProvisionalNavigation`, and `webViewWebContentProcessDidTerminate` so a terminating old web view cannot clear a newly created replacement web view.
- **Recovery on next job**: Once `loaded` resumes with an error (e.g., `RenderError.processTerminated`), the failing `prepare()` unwinds, `queue = Task { _ = try? await task.value }` completes, and the very next queued `render` / `bundle` / `study` job calls `prepare()`, which sees `self.webView == nil` and creates a fresh `WKWebView`.
- **Optional single retry**: For transient startup termination, retrying `prepare()` once (or letting the caller retry) avoids spurious user-visible failures on Ask AI or block rendering.
- **Window attachment**: Cleanly remove the failed `WKWebView` from its superview on both `didFail` and `webViewWebContentProcessDidTerminate` so offscreen web views do not accumulate in the key window.

### Implementation Plan
1. In [ios/PadSync/Notebook/BlockRenderer.swift](../../ios/PadSync/Notebook/BlockRenderer.swift):
   - Add `enum Failure: LocalizedError { case processTerminated }`.
   - Extract a helper `private func resetWebView(failingWith error: Error?)` that sets `ready = false`, removes `webView` from superview, sets `webView = nil`, and if `let c = loaded`, sets `loaded = nil` and calls `c.resume(throwing: error ?? Failure.processTerminated)`.
   - In `webView(_:didFinish:)`: guard `webView === self.webView`, capture `let c = loaded; loaded = nil; c?.resume()`.
   - In `webView(_:didFail:withError:)` and `webView(_:didFailProvisionalNavigation:withError:)`: guard `webView === self.webView`, call `resetWebView(failingWith: error)`.
   - In `webViewWebContentProcessDidTerminate(_:)`: guard `webView === self.webView`, call `resetWebView(failingWith: Failure.processTerminated)`.
   - Also check `prepare()`: if `webView` exists and `ready == false` (edge case), reset cleanly before creating a new `WKWebView`.

### Verification & Regression Tests
- Add a test in [ios/PadSyncTests/BlockRendererTests.swift](../../ios/PadSyncTests/BlockRendererTests.swift):
  - Start a `render` (or `prepare`) on a fresh `BlockRenderer` instance, inject `webViewWebContentProcessDidTerminate(webView)` before `didFinish` fires.
  - Assert the in-flight call terminates with an error (does not hang) and a subsequent `render` call on the same `BlockRenderer` recreates the `WKWebView` and succeeds within timeout.
  - Verify invoking `webViewWebContentProcessDidTerminate` on a stale/already-replaced `WKWebView` does not tear down the active `WKWebView`.

---

## PS-059 · Pages without ink wait for snapshot timeouts

**Medium · Confirmed · Native Ask AI** — Primary: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) (near line 384)

### Problem & Root Cause
In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift#L361-L393), `observe()` streams live child entity versions (`stroke`, `textbox`, `image`) from GRDB:
```swift
self.imagesLoaded = true
guard strokes != self.known else { continue }
if !self.context.inking.contains(ObjectIdentifier(self.canvas)) {
    try await self.reload(strokes: strokes)
}
```
`self.known` is initialized to `[:]` and `self.strokesLoaded` is initialized to `false` (line 87). `strokesLoaded = true` is **only** set at the end of `reload(strokes:)` (line 456).

When a page has zero strokes, the first GRDB emission yields `strokes == [:]`, which equals `self.known` (`[:]`). The `guard strokes != self.known else { continue }` shortcut skips `reload(strokes:)`, leaving `strokesLoaded == false` permanently until someone draws a stroke on that page!

During Ask AI capture, `SectionView.settle(timeout:)` (lines 656–662) waits for `strokesLoaded && blocksSettled && pdfSettled && imagesLoaded`. Every uninked page therefore stalls for the full timeout (2 s for mounted pages, 5 s for offscreen pages) even though its content, PDF, and images are already ready.

### Affected Callers & Edge Cases
- **Pages WITH ink**: Must NOT set `strokesLoaded = true` before `reload(strokes:)` finishes applying those strokes to `canvas.drawing`, otherwise snapshots could capture a blank canvas while strokes are still loading.
- **Pages WITHOUT ink**: On the first observation where `strokes == self.known` (both empty), there are no strokes to load, so setting `self.strokesLoaded = true` before `continue` is exact and safe.
- **Active inking during first observation**: If `strokes != self.known` and `context.inking.contains(...)`, `pendingRemote = true` is set and `strokesLoaded` stays `false` until `reload` runs (which is safe).
- **Non-PDF / non-block blank pages**: Confirm `blocksSettled` (line 224) and `pdfSettled` (line 326) are already set to `true` for blank pages so an empty page settles in < 50 ms total.

### Implementation Plan
1. In [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift#L383-L385), change:
   ```swift
   self.imagesLoaded = true
   if strokes == self.known {
       self.strokesLoaded = true
       continue
   }
   ```
2. Verify `settle(timeout:)` (lines 656–662) returns promptly on an empty page once `observe()` delivers its initial empty snapshot and `blocksSettled`/`pdfSettled` are `true`.

### Verification & Regression Tests
- Add tests in [ios/PadSyncTests/SectionsTests.swift](../../ios/PadSyncTests/SectionsTests.swift):
  - Create an uninked `SectionView` backed by an in-memory `AppDatabase` with 0 strokes, await `settle(timeout: 5)`, and assert `strokesLoaded == true` and elapsed time is well under 500 ms (not hitting the 2 s / 5 s timeout).
  - Create a `SectionView` with 2 persisted strokes in `AppDatabase`, await `settle(timeout: 5)`, and assert `strokesLoaded == true` AND `canvas.drawing.strokes.count == 2` when `settle` returns.

## Step-Wide Verification Gate

Before marking Step 16 complete, run:
```bash
xcodebuild test -project ios/padSync.xcodeproj -scheme padSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' \
  -only-testing:PadSyncTests/BlockRendererTests \
  -only-testing:PadSyncTests/RenderWidthTests \
  -only-testing:PadSyncTests/SectionsTests
```

## Handoff

Verification run (2026-12-04): `cd ios && xcodegen && xcodebuild … test` ✓ — 180 tests in 51 suites, including new `ios/PadSyncTests/RenderingRecoveryTests.swift` (×5). The whole native suite now finishes in 5.0 s instead of ≈26 s: tests that settle blank pages no longer wait out `settle`'s timeout (PS-059).

- [x] PS-012 — Fixed. `BlockRenderer.version` is `2-<digest>`, where `resourceDigest(in:)` hashes every file under the bundled `Renderer/` folder — relative paths sorted, then each path and its bytes — with SHA-256 (`"missing"` without the folder). Test: the digest is stable, changes on a same-length edit to `renderer.js`, and changes again on a `renderer.css` edit ✓.
- [x] PS-053 — Fixed. `PDFStore.boundedScale(size:requestedScale:)` caps a page at 16 M pixels (~64 MB RGBA) and 8,192 px on its longest side (minimum scale 0.25); `image` renders and caches at that scale (cache key now includes the page's point size), with the cost from the real pixel size, and `cachedImage` looks up the same keys. Tests: a 1376×11008 pt page at 4× stays within both budgets; 792×1024 at 2× and 3× keeps its scale; a real one-page PDF that tall rendered at 4× has ≤ 16 M pixels and its requested point size ✓.
- [x] PS-057 — Fixed. `SectionView` tracks `displayedPDF` and `requestedPDF` (`PDFRenderKey`: document, page, size, scale) instead of a bare scale. `apply` keeps the image and clears no status for the same page, but clears it and says "loading" for another page or document (and resets everything for a section without a PDF). `renderPDF` returns at once for the page already shown (clearing the status) or in flight; a zoom keeps the current image while the sharper one renders; `showPDF` ignores a render for a page since replaced; an error clears `requestedPDF` so the next call retries. Test: render page 1; reapply it with a new order and clock and render at the same zoom — still shown, no "loading"; switch to page 2 at the same zoom — rendered and status cleared ✓.
- [x] PS-058 — Fixed. `BlockRenderer.resetWebView(failingWith:)` removes the web view and resumes a waiting start exactly once (the continuation is taken before resuming) with `Failure.processTerminated` (or the load error); `didFinish`, `didFail`, `didFailProvisionalNavigation` and `webViewWebContentProcessDidTerminate` ignore web views other than the current one; `prepare()` resets a half-started one. Test: terminating the web view during the first render's start makes that render throw, the next render on the same renderer starts a new web view and succeeds, and a stale web view's termination leaves the new one in place ✓.
- [x] PS-059 — Fixed. `observe()` marks `strokesLoaded` when the first snapshot equals what's known (a page without ink), and pages with ink still become loaded only when `reload` has drawn them. Tests: a blank page settles in under 0.5 s; a page with two strokes settles with both on the canvas ✓.

[Previous step](15-offline-notebook-and-pdf-storage.md) · [Next step](17-native-observers-and-handwriting-search.md)
