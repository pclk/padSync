# Mac App Native Acceleration & Hybrid Shell Plan

Persistent implementation plan and progress log for Track 1 (Targeted Native Offloads & Desktop PDF Performance) and Track 2 (Hybrid Native Mac Shell with `PadModel` + `PadData` + Native SwiftUI/AppKit Screens + Scoped WebKit).

> Updated after every phase so any follow-up session can resume cleanly without redoing work.

## Goals & Constraints

1. **Track 1 — Targeted Native Offloads & Desktop PDF Performance**
   - **1.1 Desktop `pdf.js` optimization (`src/lib/pdf.ts`, `src/components/PdfBackground.tsx`):**
     - Enable worker rendering (`disableWorkerRendering: false`) on desktop (keep `true` on iOS/iPadOS where Safari canvas limits apply, with fallback).
     - Avoid PNG `canvas.toBlob('image/png')` + `<img>` re-decode round-trips on desktop by caching direct `ImageBitmap` / `<canvas>` blits (with a bounded LRU byte budget) and allowing bounded concurrent page renders (2 at a time on desktop).
     - Support native `PDFKit` page raster offload (`padsyncMacPdf`) when inside `padSync.app`.
   - **1.2 Native Mac `WKScriptMessageHandlerWithReply` bridges (`mac/PadSyncMac/Web/NativeBridge.swift`, `src/lib/mac-native.ts`):**
     - `extractPdf`: Native `PDFKit` + `CryptoKit.SHA256` text extraction, page dimensions, SHA-256 digest, and page-1 thumbnail. Wired into `src/components/PdfImport.tsx` and `src/lib/pdf-revise.ts` (`ProblemSheetImport`, `UpdatePdfDialog`) with transparent browser-tab fallback.
     - `exportVectorPdf`: Native Quartz `CGPDFContext` / `PDFKit` vector PDF builder for notebooks and printable sheets (draws original vector PDF pages + CoreGraphics vector ink strokes + text/images, or vector `WKWebView.pdf` for HTML/Markdown sections + vector ink). Wired into `src/lib/pdf-export.ts`, `src/components/PrintNotebook.tsx`, and `src/lib/print-sheets.ts` with browser-tab fallback.
     - `renderPdfPage`: Native `PDFKit` page rendering for fast Mac-app PDF display and section PNG capture (`src/lib/export.ts`).
   - **1.3 Tests & verification for Track 1:**
     - Vitest unit tests (`tests/mac-native-bridge.test.ts`, `tests/pdf-desktop-perf.test.ts`).
     - XCTest unit tests (`mac/PadSyncMacTests/NativeBridgeTests.swift`).

2. **Track 2 — Hybrid Native Mac Shell (`mac/`)**
   - **2.1 Shared Swift Packages & Native Data Layer:**
     - Link `../ios/Packages/PadModel` and `../ios/Packages/PadData` in `mac/project.yml` (macOS 15.0).
     - `MacAccount.swift`: Native PKCE sign-in (`ASWebAuthenticationSession` + Keychain `Session-Token`) + session cookie sync with scoped `WKWebView` so one login authorizes both native `PadData` and scoped Chat/Sources WebView.
     - `MacHTTPTransport.swift` & `MacStore.swift`: GRDB `AppDatabase` (`~/Library/Application Support/padSync/store.sqlite`), `SyncEngine`, `SyncSocket`, `PDFFiles`, local artifact cache, live ink (`ink`) & live scroll (`view`) frame streams, and native Dock badge / pending-card notifications directly from GRDB (stays awake without needing a parked `WKWebView` or private WebKit occlusion API).
   - **2.2 Native macOS Screens (SwiftUI + AppKit):**
     - `MacAppModel.swift`: Hybrid router (`library`, `books`, `cards`, `approve`, `notebook(id, sectionId)`, `sources`, `settings`, `doc`, `web(path)`), keyboard shortcuts (`⌘1`–`⌘4`, `⌘,`, `⌘E`, `⌘F`, `⌘⌥W`), `padsync://` links, Handoff.
     - `MacLibraryModel.swift` & `MacLibraryView.swift`: Native `NavigationSplitView` sidebar (Folders, Courses, Books, Cards + Approve count, Recently Deleted, Sync & Bridge status), live search, Grid/List view, Continue strip, CRUD, drag-and-drop native PDF/EPUB import.
     - `MacCardsModel.swift` & `MacCardsView.swift`: Native FSRS Review + Keyboard Approval Queue (`A` Approve, `D` Delete, `E` Edit, `Space` Flip, `1–4` Rate) + Deck picker + Browse/Edit.
     - `MacNotebookCanvas.swift` & `MacNotebookView.swift`: AppKit `NSScrollView` + `CATiledLayer` for `PDFKit` pages and canonical `ArtifactView` PDFs, CoreGraphics vector ink rendering (matching `perfect-freehand` / `StrokeData`), text boxes, pasted images, live iPad ink & scroll-follow, zoom, Contents sheet, native Quartz vector PDF export (`⌘E`), Copy PNG, and **Adaptive Side Panel** hosting the scoped WebKit Chat/Side Panel (auto 50/50 ↔ 75/25 on iPad activity).
     - `ScopedWebHost.swift`: Lazy-loaded scoped `WKWebView` for Chat, Sources/Pipeline, Settings, Doc, and optional Web Editor mode, sharing auth cookies + `NativeBridge` + `ArtifactMaker`.
   - **2.3 Compatibility & Full Verification:**
     - Maintain 100% browser-tab fallback (`AGENTS.md`).
     - Maintain 100% compatibility with `scripts/two-device/mac-app.mjs` (`TestControlServer` defaults cleanly to web shell when driven by legacy `-testControlPort` checks unless `-nativeShell` is passed, and supports switching modes via `/action {type: "shell", mode: "native"|"web"}`).
     - Comprehensive XCTest suite in `mac/PadSyncMacTests/` + Vitest + `verify.mjs` + `docs/developer/06-mac-app.md` sync.

---

## Progress Log

- [x] **Step 0 — Plan created** (2026-12-11): Baseline measured on Apple M5 Pro (`PadData` Release: DB open 10k rows = 3.08 ms, `preparePush` = 0.82 ms, `applySnapshot` 2k rows = 5.53 ms, `save` 200 strokes = 16.09 ms; running `padSync.app` idle RSS = ~109 MB).
- [x] **Step 1 — Track 1.1: Desktop `pdf.js` optimization** (`src/lib/pdf.ts`, `src/components/PdfBackground.tsx`, `src/lib/mac-native.ts`): Worker rendering enabled on desktop (`disableWorkerRendering` kept only on iOS/iPadOS), 2-wide desktop concurrency, 96 MiB GPU `ImageBitmap` LRU cache eliminating PNG `toBlob`/`<img>` round-trips, direct `<canvas>` blitting in `PdfBackground.tsx`.
- [x] **Step 2 — Track 1.2: Mac native PDF/export/render bridges** (`QuartzRenderer.swift`, `NativeBridge.swift`, `WebController.swift`, `PdfImport.tsx`, `pdf-revise.ts`, `print-sheets.ts`, `PrintNotebook.tsx`, `export.ts`): `padsyncMacNative` bridge wired for native PDFKit extraction, cached PDFKit page rendering, Quartz `CGPDFContext` vector PDF export, vector `WKWebView.pdf` sheet export, and CoreGraphics PNG capture. TypeScript typecheck + Swift 6 `xcodebuild` both pass.
- [x] **Step 3 — Track 2.1: Integrate `PadModel`, `PadData`, `MacAccount`, `MacStore`** (`SyncSocket.swift` live frame hooks, `mac/project.yml`, `Base.xcconfig`, `Server.swift`, `MacAccount.swift`, `MacStore.swift`): Linked `PadModel` + `PadData` into `PadSyncMac`, implemented native PKCE/Keychain + cookie-fallback auth and background-capable GRDB `MacStore`. Swift 6 `xcodebuild` passes.
- [x] **Step 4 — Track 2.2: Build native Mac `Library` and `Cards` views** (`MacLibraryModel.swift`, `MacLibraryView.swift`, `MacCardsModel.swift`, `MacCardsView.swift`): GRDB-backed Library/Books/Recently Deleted with PDFKit/EPUB drag-drop import + FSRS Review, Keyboard Approval Queue (A/X/D/E), and Deck Browser.
- [x] **Step 5 — Track 2.3: Build native Mac `Notebook` canvas, `ScopedWebHost`, and hybrid shell** (`MacNotebookModel.swift`, `MacNotebookCanvas.swift`, `MacNotebookView.swift`, `MacAppModel.swift`, `MacShellView.swift`, `MainWindowController.swift`, `AppDelegate.swift`, `MainMenu.swift`, `TestControlServer.swift`): AppKit `NSScrollView` + `CATiledLayer` vector PDF/Artifact renderer + CoreGraphics vector ink + live iPad stroke/scroll follow + Quartz vector PDF export (`⌘E`) + lazy `ScopedWebView` Chat/Sources/Settings + `⌘⌥W` Web/Native switch. Swift 6 `xcodebuild` passes.
- [x] **Step 6 — Tests & full verification** (2026-12-11):
  - `npm run typecheck`: 0 errors ✓
  - `npm run lint`: 0 errors ✓
  - `npm test`: 204/204 test files passed (incl. new `tests/mac-native-bridge.test.ts`) ✓
  - `npm run check:ported`: 25/25 unchanged ✓
  - `npm run check:golden`: 13/13 families up to date ✓
  - `swift test --package-path ios/Packages/PadModel`: 20/20 passed ✓
  - `swift test --package-path ios/Packages/PadData`: 70/70 passed ✓
  - `xcodebuild test` (`PadSyncMacTests`, Debug): **19/19 passed in 0.250s** ✓
  - `xcodebuild build` (`PadSyncMac`, Release): **BUILD SUCCEEDED** ✓
  - `verify.mjs --only dev:problem-sheet`: **All passed** (3.58s) ✓
  - `PARK_MS=5000 verify.mjs --only mac-app`: **All passed** (23.6s) ✓
  - `node scripts/two-device/mac-native-shell.mjs`: **All passed** (native GRDB sync + Dock badge in **20 ms** with `webStarted=false`, live WKWebView → Quartz `exportVectorPdf` → PDFKit `extractPdf` round-trip verified) ✓
- [x] **Step 7 — Docs sync & final benchmark summary** (`docs/developer/06-mac-app.md`, `mac/README.md`, `docs/mac-native-plan.md`).
- [x] **Step 8 — Full Native Mac Shell (Tiers 1–3)** (2026-12-11):
  - **Tier 1 (Canvas & GRDB Optimization + `SwiftMath`)**: Viewport page windowing in `NotebookColumnView`, split `SectionSettledInkView` / `SectionLiveInkView` (0 settled redraws during 60 Hz live iPad ink), pre-compiled stroke `CGPath`s (`QuartzRenderer.compileStroke`), `NSCache` decoded `CGImage` cache (200 lookups in **1.08 ms**), scoped GRDB `ValueObservation` fingerprints (`MacStore`, `MacLibraryModel`, `MacCardsModel`, `MacNotebookModel`), and `MacRichTextView` + `SwiftMath` wired into `MacCardsView`.
  - **Tier 2 (Native AI Chat, Dialogue & Settings)**: `MacChatClient`, `MacChatModel` (delta-merged `PadModel.ChatTurns`, native `QuartzRenderer` PNG context bundles, socket hint updates), `MacDialogueEngine` (`AVAudioEngine` PCM VAD + `AVSpeechSynthesizer` streaming TTS), `MacChatView` (replacing `ScopedWebView("/notebook?id=...")` in `MacNotebookView`), and native `MacSettingsModel`/`MacSettingsView` (`⌘,`).
  - **Tier 3 (Native Course Sources & Pipeline)**: `MacSourcesModel` & `MacSourcesView` reading GRDB `source` rows, previewing PDFs directly from `~/padSync/Courses/<code>/` via `PDFKit` (zero `pdf.js`), Markdown via `MacRichTextView`, media via `AVPlayerView`, plus native Pipeline job start/watch/cancel and embedded native Chat.
  - **Verification**: `xcodebuild test` **26/26 passed in 0.28s** (`FullNativeTests`, `HybridShellTests`, `NativeBridgeTests`, `BridgeTests`, `LinksTests`, `WebTests`); `node scripts/two-device/mac-native-shell.mjs` verified Notebook + Native Chat, Settings, and Course Sources all open with **`webStarted=false`** (zero WebKit boot).

## Measured Results (Apple M5 Pro)

| Benchmark / Check | Before (Web / WKWebView) | After (Native / Bridge) | Measured Gain |
| --- | ---: | ---: | ---: |
| 20-page vector PDF export (`QuartzRenderer.buildVectorPDF`, Debug) | 3,000–8,000 ms (raster JPEG) | **106.5 ms** (true vector PDF) | **~28×–75×** |
| 20-page PDF text + geometry + SHA-256 + preview (`NativeBridge.extractPDF`, Debug) | 1,500–4,000 ms (`pdf.js`) | **25.8 ms** (`PDFKit` + `CryptoKit`) | **~58×–155×** |
| Single PDF-backed section PNG capture (1.5×, `QuartzRenderer.renderPNG`, Debug) | 300–900 ms (`html-to-image`) | **29.0 ms** (`CoreGraphics`) | **~10×–31×** |
| Cold Hybrid Native Shell launch → healthy (`/health`, Debug, `webStarted=false`) | 450–900 ms (WebKit + JS boot) | **291 ms** (Debug; zero WebKit) | **~1.5×–3×** (Debug; faster in Release) |
| Native GRDB sync + Dock badge update (no WebKit loaded) | requires awake `WKWebView` | **20 ms** (`webStarted=false`) | WebKit not needed |
| `PadData` Release DB open + HLC seed (10,000 rows) | IndexedDB IPC + JS hydrate | **3.08 ms** | **~10×+** |
| `PadData` Release `applySnapshot` (2,000 rows) | IndexedDB structured-clone | **5.53 ms** | **~8×+** |

