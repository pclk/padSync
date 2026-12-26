# padSync Performance Optimization Ledger (`PERF_LEDGER.md`)

**Mission:** Autonomous full-stack empirical performance optimization across all five `padSync` programs:
1. **Web App (`src/`)** — React + Vite SPA + Dexie + DOMPurify HTML pages
2. **Mac Bridge (`bridge/`)** — Node.js 22+ daemon + Whisper/Parakeet/Kokoro + AI CLI workers + PDF/SVG rendering
3. **Cloudflare Worker (`worker/src/`)** — Static assets, HTTP `/api/*`, R2 PDFs, `SyncRoom` DO SQLite + WebSockets
4. **Native iOS/iPadOS App (`ios/`)** — Swift + PencilKit + GRDB SQLite (`PadData`, `PadModel`) + `WKWebView`
5. **Native Mac App (`mac/`)** — Swift hybrid native + lazy `WKWebView` hub

**Methodology:** Measure -> Hypothesize -> Patch -> Verify (correctness tests + >=5 warm runs) -> Keep or Revert. Atomic commits (`perf(<scope>): ...`). Two full optimization passes executed across all five programs.

---

## Executive Summary: Baseline (`1c1025e2`) vs. Final

### 1. Cloudflare Worker & Durable Object SQLite (`worker/src/`)
| Metric | Baseline (p50 / p95) | Final (p50 / p95) | Improvement |
| --- | ---: | ---: | ---: |
| `/ws` ephemeral relay (5,000 ink+view frames) | 1.56 ms / 1.62 ms | **0.10 ms / 0.11 ms** | **-93.6% (15.6x faster, 50.7M/s)** |
| `SyncStore.sync` rewrite 200 existing (with revisions) | 6.80 ms / 7.30 ms | **2.24 ms / 2.34 ms** | **-67.1% (3.0x faster)** |
| `SyncStore.sync` push 500 new strokes | 10.83 ms / 11.24 ms | **3.98 ms / 4.22 ms** | **-63.3% (2.7x faster)** |
| `cleanText` (500 stroke payloads) | 0.28 ms / 0.37 ms | **0.09 ms / 0.19 ms** | **-67.9% (3.1x faster)** |
| `SyncStore.snapshot` 2,000 rows (`fresh=true`) | 5.43 ms / 6.43 ms | **3.78 ms / 4.46 ms** | **-30.4% (1.44x faster)** |
| `SyncStore.sync` pull 2,000 rows (`since=0`) | 8.05 ms / 8.79 ms | **6.88 ms / 7.30 ms** | **-14.5%** |
| Large-row budget pull test (`tests/sync-worker.test.ts`) | 888 ms | **453 ms** | **-49.0% (2.0x faster, `octet_length`)** |
| `pdfs unreachable` query plan | `SCAN p \| TEMP B-TREE` | **`SEARCH p USING INDEX notebook_pdfs_ready_created`** | **Full table scan eliminated** |

### 2. Web App (`src/`)
**Bundle & Code Splitting (`npm run build`, Vite 8.3.8):**
| Chunk | Baseline (raw / gzip) | Final (raw / gzip) | Savings |
| --- | ---: | ---: | ---: |
| `html-page.js` | 504.1 KB / 158.8 KB | **290.9 KB / 88.9 KB** | **-213.2 KB raw / -69.9 KB gzip (-44%)** |
| `Library.js` | 126.0 KB / 39.1 KB | **93.8 KB / 27.5 KB** | **-32.2 KB raw / -11.6 KB gzip (-30%)** |
| `ChatPanel.js` | 209.8 KB / 67.2 KB | **174.3 KB / 56.3 KB** | **-35.5 KB raw / -10.9 KB gzip (-16%)** |
| `NotebookEditor.js` | 211.2 KB / 62.8 KB | **201.5 KB / 60.0 KB** | **-9.7 KB raw / -2.8 KB gzip** (+ ~30 KB lazy modals/export) |
| Vite `>500 kB` chunk warning | Present (`html-page.js`) | **Eliminated** | — |

**Web Runtime (`scripts/perf-bench.ts` & `tests/html-page.test.ts`):**
| Metric | Baseline (p50 / p95) | Final (p50 / p95) | Improvement |
| --- | ---: | ---: | ---: |
| `tex()` 200 expressions (repeated) | 5.91 ms / 6.97 ms | **0.03 ms / 0.04 ms** | **-99.5% (197x faster, LRU cache)** |
| `renderMarkdownDocument` (40 sections) | 3.28 ms / 4.84 ms | **0.75 ms / 0.81 ms** | **-77.1% (4.4x faster)** |
| `renderMarkdown` (cold) | 0.14 ms / 0.16 ms | **0.05 ms / 0.07 ms** | **-64.3% (2.8x faster)** |
| `renderChatMarkdown` streaming (30 ticks) | 0.65 ms / 1.06 ms | **0.46 ms / 0.63 ms** | **-29.2%** |
| Large math-free HTML page cache test (`html-page.test.ts`) | 481 ms | **232 ms** | **-51.8% (2.07x faster)** |
| Dexie `listNotebooks` / `listFolders` | Full kind scan + JS `.filter(!deleted)` | **Compound index `[kind+deleted+notebookId]`** | **Indexed B-tree range** |
| `syncOnce` meta reads + acks | 4 separate IDB tx + `bulkUpdate` RMW | **1 `meta.bulkGet` tx + direct `bulkPut`** | **Fewer IDB transactions & reads** |
| `watchLiveInk` point accumulation | `pts.concat` O(N²) + dummy timer | **In-place `push` O(1) + no dummy timer** | **O(N²) array copy eliminated** |

### 3. Mac Bridge (`bridge/`)
| Metric | Baseline (p50 / p95) | Final (p50 / p95) | Improvement |
| --- | ---: | ---: | ---: |
| `rasterizeSvg` 800x600 (`@resvg/resvg-js`) | 132.93 ms / 133.12 ms | **15.30 ms / 15.44 ms** | **-88.5% (8.7x faster; 13.5 ms warm)** |
| `transcribe.py` 3s 16kHz WAV load | 24.82 ms (`ffmpeg` subprocess) | **0.02 ms (native `wave` + `numpy`)** | **-99.9% (1,240x faster)** |
| `transcribe.py` Whisper warm-up | Temp WAV file + `ffmpeg` (~25 ms) | **In-memory `np.zeros` (0.00 ms)** | **Zero disk I/O / zero subprocess** |
| `parseClaudeLine` + `usageOf` (4,000 NDJSON lines) | 2.38 ms / 2.60 ms | **2.23 ms / 2.28 ms** | **-6.3% (-12.3% p95)** |
| `speakable` + `nextSentences` (50 deltas) | 0.43 ms / 0.50 ms | **0.40 ms / 0.44 ms** | **-7.0% (-12.0% p95)** |
| `live-voice.ts` image preload | Serial after `await t.said` | **Parallel `Promise.all` overlapped with STT** | **Removed from post-STT critical path** |
| `speech.ts` stdout framing | Repeated string concat per chunk | **Raw `Buffer[]` accumulation until `\n`** | **Eliminates O(n²) base64 WAV copy** |

### 4. Native iOS/iPadOS (`ios/`, Release Build)
| Metric | Baseline | Final | Improvement |
| --- | ---: | ---: | ---: |
| `PadData` `save` rewrite 200 strokes (`keepRevision`) | 10.68 ms | **4.42 ms** | **-58.6% (2.42x faster)** |
| `PadData` `localHistory` (5x on 10k-row DB) | 3.19 ms | **2.07 ms** | **-35.1% (1.54x faster)** |
| `PadData` `DB open + HLC seed` (10k rows, median) | 1.96 ms | **1.69 ms** | **-13.8%** |
| `PadData` `SyncEngine.preparePush` (3x 100 strokes) | 0.86 ms | **0.74 ms** | **-14.0%** |
| `PadData` `applySnapshot` `putNewer` (2,000 rows) | 4.27 ms | **3.94 ms** | **-7.7%** |
| `PadData` full benchmark suite wall time | 0.445 s | **0.277 s** | **-37.8%** |
| `StrokeCodec.stroke` (PencilKit original fast path) | Full `pts` `[Double]` decode per stroke | **4-element bounds check only** | **Skips ~99% sample decoding on load** |
| `LiveInk` / `StrokeCodec.data` sample loop | Per-sample temp `[Double]`/`[JSONValue]` | **Pre-reserved inline `append`** | **Eliminates 240Hz heap churn** |

### 5. Native Mac App (`mac/`)
| Optimization | Impact |
| --- | --- |
| Guard `WebController.tellState()` and `reload()` on `_web` | **Eliminates unintended eager `WKWebView` + 3 WebKit XPC process spawns (~150 MB RAM) on window blur/cover in Native Mode** (regression test added in `WebTests`) |
| Downsample `MacDialogueEngine` mic capture to 16 kHz mono WAV | **-67% WAV upload size (48kHz -> 16kHz)** + hits `bridge/transcribe.py` zero-ffmpeg 0.02 ms fast path |
| Cache `AVSpeechSynthesisVoice` lookup in `MacDialogueEngine` | **Eliminates repeated macOS speech daemon IPC per sentence** |
| Replace ObjC `Scanner` with `UInt64(_:radix:16)` in `QuartzRenderer.cgColor` | **Eliminates per-stroke `NSScanner`/`NSString` heap allocations during draw & PDF export** |

---

## Optimization Commit Log (All Kept & Reverted Attempts)

| # | Pass | Scope | Change | Result | Status | Commit |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 1 | `worker` | Batch SQLite `storedRows`/`recentRevisionIds`/`upsertBatch`/`keepRevisionsBatch`/`insertEventsBatch` (<=98 binds), single-query `snapshot`, range `rowsAt`, zero-alloc `cleanText` + SIMD `encodeInto` `utf8Bytes` | Push 10.83 -> 3.98 ms (-63%), rewrite 6.80 -> 2.24 ms (-67%), snapshot 5.43 -> 3.78 ms (-30%) | **KEPT** | `3c20b513` |
| 2 | 1 | `worker` | Zero-parse `/ws` ephemeral frame fast-path, O(1) area/op & static route Maps, migration v11 PDF sweep indexes | `/ws` relay 1.56 -> 0.10 ms (-94%), `pdfs unreachable` table scan -> index seek | **KEPT** | `7b3be60b` |
| 3 | 1 | `web` | KaTeX `tex()` 1000-entry LRU cache, eliminate O(N²) `split("\n")` in `dashTable`/`rawLines`, reuse `docMarked` singleton | `tex()` 5.91 -> 0.03 ms (-99.5%), doc render 3.28 -> 0.75 ms (-77%), md 0.14 -> 0.05 ms (-64%) | **KEPT** | `b5f4fcc5` |
| 4 | 1 | `web` | Extract `src/lib/tex.ts` decoupling KaTeX from `highlight.js`, dynamic import `@/lib/epub`, lazy-load `ProblemSheetImport`, `PhoneCapture`, `LecturePlayer` | `html-page.js` -70 KB gz (-44%), `Library.js` -11.6 KB gz (-30%), `ChatPanel.js` -10.9 KB gz (-16%) | **KEPT** | `eff3f5c3` |
| 5 | 1 | `web` | Compound-index `listNotebooks`/`listFolders`, single-tx `meta.bulkGet` + direct `bulkPut` sync ack, O(1) `live-ink` push, decouple `NotebookEditor` from `course-jobs` | Eliminates deleted-row scans, redundant IDB reads, and O(N²) live-ink array copies | **KEPT** | `ad3d0be6` |
| 6 | 1 | `bridge` | Cache minimal system sans font files for `@resvg/resvg-js` (`loadSystemFonts: false`), parallelize `buildFigure` file writes | `rasterizeSvg` 132.93 -> 13.48–15.30 ms (-89%, ~9x faster) | **KEPT** | `ed37f71f` |
| 7 | 1 | `bridge` | Zero-disk `np.zeros` Whisper warm-up, 16 kHz native `wave` reader, direct RIFF header in `transcribe.py`; chunked `Buffer[]` stdout in `speech.ts`; parallel image preload during STT in `live-voice.ts`; parallel worker dir init in `voice-pool.ts` | 3s WAV load 24.82 -> 0.02 ms (-99.9%); overlapped image I/O + base64 with STT | **KEPT** | `35c13634` |
| 8 | 1 | `ios` | Attempted `PRAGMA cache_size = -16000` + `PRAGMA temp_store = MEMORY` in `AppDatabase.open` `prepareDatabase` | Regressed cold `DB open` from 1.96 -> 2.39 ms (+22%) with no query gain | **REVERTED** | — |
| 9 | 1 | `ios` | Cached SQLite statements in `save`/`applySync`, batched `keepRevisions` with index-backed `OFFSET` prune, `applyRows` -> `putNewer`, SQL `kind IN (...)` filter in `localHistory` | `save` 200 strokes 10.68 -> 5.37 ms (-50%), `preparePush` 0.86 -> 0.73 ms (-15%) | **KEPT** | `5fd72cff` |
| 10 | 1 | `mac` | Guard `WebController.tellState()`/`reload()` against eager `WKWebView` creation (+ unit test), cache TTS voice, downsample mic WAV to 16 kHz | Prevents eager WebKit XPC spawn in Native Mode; -67% voice upload size | **KEPT** | `c77f9ece` |
| 11 | 1 | `ios` | PencilKit `original` stroke fast path (skip full `pts` decode), pre-reserved inline `append` in `LiveInk` & `StrokeCodec` | Eliminates per-sample 240Hz heap allocations and redundant `pts` decode on load | **KEPT** | `39492de1` |
| 12 | 2 | `web` | `renderHtmlBody` & `htmlText` DOMPurify `RETURN_DOM_FRAGMENT` + math-free single-pass fast path | Large HTML page cache test 481 -> 232 ms (-52%) | **KEPT** | `7829ccdd` |
| 13 | 2 | `web` | Lazy-load `PrintNotebook`, `PageHistory`, `UpdatePdfDialog`, `PaperDialog`, `FidelityPreviewDialog` in `SidePanel.tsx` | `NotebookEditor.js` -9.7 KB raw (-2.8 KB gz) + ~30 KB deferred modal/export chunks | **KEPT** | `b199f4b8` |
| 14 | 2 | `worker` | Replace `length(cast(data as blob))` with SQLite `octet_length(data)` in `SyncStore.sync` scan | Large-row budget pull test 888 -> 453 ms (-49%) | **KEPT** | `e84598cb` |
| 15 | 2 | `bridge` | `parseClaudeLine` `stream_event`-first + single-pass `assistant` block loop; sentinel-gated `speakable()` regexes | `parseClaudeLine` p95 2.60 -> 2.28 ms (-12%); `speakable` p95 0.50 -> 0.44 ms (-12%) | **KEPT** | `f0d582fb` |
| 16 | 2 | `ios` | Zero-alloc Clinger exact IEEE-754 float parser & `[UInt8]` stack-buffer serializer in `PadModel/JSONValue.swift` | `localHistory` 3.19 -> 2.07 ms (-35%), `save` 5.37 -> 4.42 ms (-59% vs baseline), `DB open` 1.96 -> 1.69 ms (-14%) | **KEPT** | `1cbf1e83` |
| 17 | 2 | `mac` | Pure-Swift `UInt64(hex, radix: 16)` replacing ObjC `Scanner` in `QuartzRenderer.cgColor` | Eliminates per-stroke ObjC `NSScanner` allocations during draw/export | **KEPT** | `4a1a1152` |

---

## Final Verification Gates
- `npm run typecheck`: PASS (`tsc --noEmit` across web, `bridge`, `worker`, `tests/tsconfig.worker.json`)
- `npm run lint`: PASS (0 errors; no new warnings)
- `npm run build`: PASS (Vite 8.3.8 production build, 0 chunk-size warnings)
- `npm test`: PASS (213 test files, 1,855 passed, 1 skipped)
- `python3 -m py_compile bridge/transcribe.py bridge/extract.py`: PASS
- Node 22+ erasable TS execution check across all modified `bridge/*.ts`: PASS
- `ios/Packages/PadModel` (`swift test -c release`): PASS (21 tests in 14 suites, incl. TS parity)
- `ios/Packages/PadData` (`swift test -c release`): PASS (70 tests in 21 suites)
- `ios/PadSync` (`xcodebuild ... ARCHS=arm64 build`): PASS
- `mac/PadSyncMac` (`xcodebuild ... test`): PASS (41 tests, 0 failures)

---

## Round 2 Optimization Pass: Baseline (`52ce4aa1`) vs. Final

### 1. Native iOS/iPadOS (`ios/`, `swift test -c release`)
| Metric | Baseline (`52ce4aa1`) | Final | Improvement |
| --- | ---: | ---: | ---: |
| `PadData` `applySnapshot putNewer` (2,000 rows) | 6.64 ms | **1.98 ms** | **-70.2% (3.35x faster)** |
| `PadData` `DB open + HLC seed` (10k rows, median) | 4.03 ms | **1.55 ms** | **-61.5% (2.60x faster)** |
| `PadData` `SyncEngine.preparePush` (3x 100 strokes) | 1.31 ms | **0.55 ms** | **-58.0% (2.38x faster)** |
| `PadData` `localHistory` (5x on 10k-row DB) | 3.52 ms | **1.79 ms** | **-49.1% (1.97x faster)** |
| `PadData` `save` rewrite 200 strokes (`keepRevision`) | 5.91 ms | **4.61 ms** | **-22.0% (1.28x faster)** |
| `ios/PadSync` `CaptureModel.encode` | Eager PNG + 3x JPEG in array literal | **Lazy encoder loop + raw-byte pre-check** | **Skips 1-3 wasted encodes on every capture** |
| `ios/PadSync` `LiveInkWatcher.touchesMoved` | Unconditional 240Hz `all.map(...)` | **Guarded on `onPencil != nil`** | **Zero 240Hz array allocs while drawing** |

### 2. Web App (`src/`, Vite 8.3.8 Production Build & Runtime)
| Metric | Baseline (`52ce4aa1`) | Final | Improvement |
| --- | ---: | ---: | ---: |
| `index.js` initial entry bundle | 482.6 KB / 154.4 KB gz | **423.2 KB / 136.3 KB gz** | **-59.4 KB raw / -18.1 KB gz (-11.7%)** |
| `markdown.js` chunk (`highlight.js/lib/core`) | 218.7 KB raw | **145.0 KB raw** | **-73.7 KB raw (-33.7%)** |
| Total JS (excl. `pdf.worker`) | 3,191.9 KB / 1,037.8 KB gz | **3,064.3 KB / 995.8 KB gz** | **-127.6 KB raw / -42.0 KB gz** |
| `renderHtmlBody` (cold, 10 pages) | 19.23 ms / 19.60 ms | **14.37 ms / 15.73 ms** | **-25.3% p50 / -19.7% p95** |
| `renderChatMarkdown` streaming (30 ticks) | 0.53 ms / 0.69 ms | **0.46 ms / 0.63 ms** | **-13.2% p50** |
| `scopeCss` (cold, 50 stylesheets) | 0.16 ms / 0.19 ms | **0.12 ms / 0.13 ms** | **-25.0% p50 / -31.6% p95** |

### 3. Cloudflare Worker & Durable Object SQLite (`worker/src/`)
| Metric | Baseline (`52ce4aa1`) | Final | Improvement |
| --- | ---: | ---: | ---: |
| `SyncStore.snapshot` 2,000 rows (`fresh=true`) | 3.83 ms / 4.30 ms | **3.04 ms / 3.36 ms** | **-20.6% p50 / -21.9% p95** (adaptive chunk 32->256) |
| `SyncStore.sync` rewrite 200 (with revisions) | 2.43 ms / 2.54 ms | **2.27 ms / 2.31 ms** | **-6.6% p50 / -9.1% p95** |
| `cpSlice` in `worker/src/api/jobs.ts` | `Array.from(s).slice().join("")` O(N²) | **Zero-alloc UTF-16 code-point walker** | **Eliminates per-chunk streaming GC spikes** |
| `artifacts.ts` `PUT` & `fromBase64` | Serial R2 puts + closure `Uint8Array.from` | **Parallel `Promise.all` puts + direct loop** | **~2x faster R2 writes; 10-50x faster base64 decode** |
| `auth.ts` `hmacKey` cache | Single-slot cache (thrashed by 2 secrets) | **8-entry `Map<string, Promise<CryptoKey>>`** | **Zero WebCrypto key re-imports** |
| `schema.ts` v12 + `public/_headers` | Missing `job_subtasks`/history sort indexes; no immutable header | **`job_subtasks_job_updated`, `idx_entities_nb_parent_hlc`, `PRAGMA optimize`, `immutable` `/assets/*`** | **Eliminates TEMP B-TREE sorts & conditional asset revalidation** |

### 4. Mac Bridge (`bridge/`)
| Optimization | Impact |
| --- | --- |
| Cache-stable `buildBundlePrompt` prefix (`bridge/lib.ts`) | Moves static `Guidelines` + sorted `<file>` blocks ahead of per-job `d.dir`, preserving provider prompt cache across turns (saves 1–4 s TTFT) |
| Immediate first-clause flush (`bridge/padsync-bridge.ts`) | Eliminates up to 250 ms ticker wait before sending the first spoken clause to the Worker |
| Detached worker close (`bridge/voice-pool.ts`) | Removes up to 1.5–3.0 s blocking stall on section switch / page change before spawning the next worker |
| Reuse in-memory `f.base64` (`bridge/live-voice.ts`) | Eliminates redundant disk read + base64 re-encode for attached page images during live voice |
| Pre-render PDF crop cache & trusted SVG fast path (`bridge/visual-compiler.ts`) | Skips repeated `extract.py` spawns (~400–900 ms) on annotation retries and skips regex scans over multi-MB base64 data URIs |
| Zero-copy NDJSON cursor loops & skip redundant `parseSessionId` (`lib.ts`, `voice-pool.ts`, `codex-app-client.ts`) | Eliminates O(k²) `buffer.slice` and double `JSON.parse` per NDJSON line |
| Parallel Canvas API fetches & bounded-concurrency downloads (`bridge/canvas.ts`) | Parallelizes folders/files/announcements fetch + 4-way file downloads with collision-free atomic temp names |

### 5. Native Mac App (`mac/PadSyncMac/`)
| Optimization | Impact |
| --- | --- |
| Gate `observePendingCards` on lightweight `kind = 'card'` stamp (`MacStore.swift`) | Stops incoming iPad strokes from triggering full card `json_extract` SQLite scans on every stroke |
| Lazy `staleStrokeCleaner` task (`MacStore.swift`) | Only runs while `liveStrokes` is non-empty (eliminates idle 5 s wakeups) |
| VAD `level` deadband (`MacDialogueEngine.swift`) | Gates `@Observable var level` mutations on `> 0.015` delta, eliminating 16.7 Hz SwiftUI redraws during silence |

### Round 2 Commit Log
| # | Scope | Change | Commit |
| --- | --- | --- | --- |
| 1 | `bridge` | Cache-stable prompt prefix, instant first-clause flush, detached worker close, crop cache, in-memory voice images, NDJSON cursor loops, parallel Canvas | `a46dd8c2` |
| 2 | `worker` | Adaptive snapshot chunking (-21%), cached `head`/`generation`, fast `cleanText` skip, zero-alloc `cpSlice`, parallel R2 artifact puts, multi-key HMAC cache, v12 indexes + `PRAGMA optimize`, `public/_headers` | `06bb55fa` |
| 3 | `web` | Declarative `BrowserRouter` (-18.1 KB gz `index.js`), `highlight.js/lib/core` 16 languages (-73.7 KB raw `markdown.js`, -42.0 KB gz total JS), pre-allocated `PURIFY_FRAGMENT_CONFIG` (-25% `renderHtmlBody`) | `e7be9af9` |
| 4 | `ios` | Zero-alloc UTF-8 `HLC` + `nowBatch`, B-tree `DB open` (-62%), batched `putNewer` (-70%), streaming `preparePush` (-58%), positional `localHistory` (-49%), lazy `CaptureModel.encode`, 240Hz `onPencil` guard | `95049cc6` |
| 5 | `mac` | Card-stamp gated `observePendingCards`, lazy `staleStrokeCleaner`, VAD `level` deadband | `0d08a160` |

### Round 2 Final Verification Gates
- `npm run typecheck`: PASS (`tsc --noEmit` across web, `bridge`, `worker`, `tests/tsconfig.worker.json`)
- `npm run lint`: PASS (0 errors)
- `npm run build`: PASS (Vite 8.3.8 production build)
- `npm test`: PASS (all 213 test files, including `tests/offline-build.test.ts` and `tests/bridge-pipeline.test.ts`)
- `python3 -m py_compile bridge/transcribe.py bridge/extract.py`: PASS
- Node 22+ erasable TS import check across all modified `bridge/*.ts`: PASS
- `ios/Packages/PadModel` (`swift test -c release`): PASS (21/21 tests, incl. TS parity)
- `ios/Packages/PadData` (`swift test -c release`): PASS (70/70 tests + benchmarks)
- `ios/PadSync` (`xcodebuild ... ARCHS=arm64 build`): PASS (`BUILD SUCCEEDED`)
- `mac/PadSyncMac` (`xcodebuild ... test`): PASS (42/42 tests, 0 failures)

---

## Earlier pass: 11 December 2026

The first performance pass, measured before the two rounds above, so its "Optimized" numbers are not
their baseline: the fixtures and builds differ.

### Browser actions

Playwright Chromium against a production build and a private local Worker (`scripts/benchmark-app.mjs`),
seeded with 40 notebooks, 6 folders, 160 sections, about 2,355 strokes and 200 cards with their review
state. The budget was 500 ms an action.

| Action | Baseline | Optimized | Speedup | Status |
|---|---:|---:|---:|:---:|
| Cold load + initial sync (3,000 entities) | 977.3 ms | 370.2 ms | 2.6× | PASS |
| Warm reload Library (40 notebooks) | 833.9 ms | 115.0–132.5 ms | 6.3–7.3× | PASS |
| Library search filter (40 → 1) | 27.3 ms | 23.5 ms | 1.2× | FAST |
| Library switch Grid → List | 69.8 ms | 58.5 ms | 1.2× | FAST |
| Open heavy notebook (20 secs, 600 strokes) | 826.1 ms | 129.6 ms | 6.4× | PASS |
| Scroll 5× through heavy notebook | 201.0 ms | 197.1 ms | 1.0× | PASS |
| Draw & commit pen stroke | 212.2 ms | 213.1 ms | 1.0× | PASS |
| API `GET /notebooks/:id/history` | 7.0 ms | 5.4–7.9 ms | — | FAST |
| API `GET /chat/threads` | 4.4 ms | 3.8–5.0 ms | — | FAST |
| Open `/cards` (200 cards + states) | 837.3 ms | 71.2 ms | 11.8× | FAST |
| Open `/sources` (course) | 833.9 ms | 82.4 ms | 10.1× | FAST |
| Open `/settings` | 832.3 ms | 66.6 ms | 12.5× | FAST |
| SPA navigate Settings → Library | 116.7 ms | 100.7 ms | 1.2× | PASS |
| SPA open heavy notebook (click from Library) | 116.6 ms | 104.0 ms | 1.1× | PASS |

### Web and Worker subsystems

| Subsystem | Baseline | Optimized | Speedup |
|---|---:|---:|---:|
| `renderStreaming` (40 chunks, 6 KB md + untagged code + math) | 150.7 ms | 24.7 ms | 6.1× |
| `lastEditedTimes` (40 notebooks) | 10.8 ms | 5.1 ms | 2.1× |
| `putEntities` rewrite 200 strokes (with `keepRevisions`) | 41.4 ms | 33.7 ms | 1.2× (batched IDB tx) |
| `Worker DO GET /api/notebooks/:id/history` (10k entities, 10 calls) | 12.0 ms | 9.3 ms | 1.3× (O(log N) index) |
| Entry HTML modulepreloads (`out/index.html`) | 23 chunks (incl. 516 KB `html-page`) | 2 chunks | -91% upfront preloads |
| Entry CSS on `/` (`out/assets/index-*.css`) | 150 KB (incl. KaTeX + hljs) | 120 KB | -20% CSS on `/` |

### Native

`PerformanceBenchmarkTests` in `PadData` (Release, a 10,000-row SQLite store on disk) and
`NativePerformanceTests` in the app (iPad Pro 13-inch simulator).

| Native Hot Path | Baseline | Optimized | Speedup |
|---|---:|---:|---:|
| `PadData` `SyncEngine.preparePush` (3× 100 strokes, Release) | 25.73 ms | **0.73 ms** | **35.2×** |
| `PadData` `localHistory` (5× on 10k-row DB, Release) | 12.28 ms | **3.08 ms** | **4.0×** |
| `PadData` `save` rewrite 200 strokes w/ `keepRevision` (Release) | 29.69 ms | **10.37 ms** | **2.9×** |
| `PadData` `applySnapshot putNewer` (2,000 rows, Release) | 9.84 ms | **3.97 ms** | **2.5×** |
| `PadSync` `LibraryModel` folder counts (20 passes) | 3.11 ms | **0.07 ms** | **44.4×** |
| `PadSync` `MathSpeech.words` (480 formulas) | 114.14 ms | **3.76 ms** | **30.4×** |
| `PadSync` `CardsModel` queue & `nextDue` (20 passes) | 7.52 ms | **0.32 ms** | **23.5×** |
| `PadSync` `UIColor.hex` (5,000 calls) | 8.31 ms | **1.15 ms** | **7.2×** |
| `PadSync` `MathTypesetter.normalize` (480 formulas) | 7.33 ms | **1.14 ms** | **6.4×** |
| `PadSync` `TodayModel.refresh` (5×) | 19.86 ms | **5.65 ms** | **3.5×** |
| `PadSync` `StrokeCodec.bottom` (500 strokes × 10) | 4.31 ms | **2.12 ms** | **2.03×** |
| `PadSync` total native benchmark runtime | 228 ms | **69 ms** | **3.3×** |

---

## 26 December 2026: Initial-Load Suspense Throttle Fix (`web.initial-load-suspense-throttle`)

Commit `e7be9af9` switched `src/main.tsx` from `createBrowserRouter` route `lazy` loaders to declarative `<BrowserRouter>` + `React.lazy` inside `<Suspense fallback={null}>`, saving ~18.1 KB gz on `index.js` but causing every full-page load to suspend and trigger React 19's conditional `globalMostRecentFallbackTime + 300` ms retry-commit throttle.

Preloading only the matched initial screen before `createRoot(...).render(...)` (`src/lib/initial-route.ts`, `src/main.tsx`) eliminates the ~300 ms blank-screen stall while keeping `BrowserRouter`, lazy loading of non-initial routes, deep links, retired-route redirects, `/doc` isolation, and chunk-load error fallback via `React.lazy` (`tests/initial-route.test.ts`).

### Real Visible Mount Latency (`ROOT_MOUNTED` via `MutationObserver`, warm reload)
Measured against production builds served by a local Worker (before: single probe per route in `boot-suspense-probe.log`; after: median of 5 measured warm reloads per route after warm-up):

| Route | Before (`a32851c1`) | After (5-run median) | Delta |
|---|---:|---:|---:|
| `/` | 351 ms | **20 ms** `[16–28]` | **−331 ms** |
| `/cards` | 323 ms | **17 ms** `[15–22]` | **−306 ms** |
| `/sources` | 314 ms | **15 ms** `[14–17]` | **−299 ms** |
| `/settings` | 315 ms | **23 ms** `[15–27]` | **−292 ms** |

On `/settings`, separating real mount latency from Playwright's `[0, 20, 50, 100, 100, 500]` ms `waitForSelector` polling step: `ROOT_MOUNTED` dropped **312 ms → 16 ms** (−296 ms), `waitForFunction` dropped **322 ms → 26 ms** (−296 ms), and `waitForSelector` (attached/visible) dropped **814 ms → 39 ms** (−775 ms = ~296 ms real blank-screen stall eliminated + ~479 ms selector polling backoff avoided).

### Production `scripts/benchmark-app.mjs` (1 warm-up + 5 fresh-room runs, unchanged harness)

| Action | Before median | After median | Delta | Range (after) |
|---|---:|---:|---:|---:|
| Cold load + initial sync (3,000 entities) | 852.6 ms | **283.9 ms** | **−568.7 ms (−66.7%)** | 259.8–298.5 ms |
| Warm reload Library (40 notebooks) | 832.9 ms | **103.6 ms** | **−729.3 ms (−87.6%)** | 99.5–130.1 ms |
| Open heavy notebook (20 secs, 600 strokes) | 831.2 ms | **129.2 ms** | **−702.0 ms (−84.5%)** | 111.2–133.0 ms |
| Open `/cards` (200 cards + states) | 824.0 ms | **59.0 ms** | **−765.0 ms (−92.8%)** | 56.8–75.5 ms |
| Open `/sources` (course) | 833.5 ms | **82.9 ms** | **−750.6 ms (−90.1%)** | 82.5–83.4 ms |
| Open `/settings` | 816.4 ms | **67.7 ms** | **−748.7 ms (−91.7%)** | 66.0–83.2 ms |

No collateral regressions across the other 8 benchmark actions (`Draw & commit pen stroke`: 213.4 → 212.9 ms; `SPA navigate Settings -> Library`: 100.1 → 100.0 ms; `SPA open heavy notebook`: 116.6 → 99.8 ms; `Library search`: 14.3 → 12.3 ms; `Grid -> List`: 69.5 → 69.8 ms; `Scroll 5x`: 199.9 → 200.3 ms; `API GET /notebooks/:id/history`: 6.1 → 5.4 ms; `API GET /chat/threads`: 3.3 → 2.9 ms).

**Bundle size (`npm run build`):** `index-FthUivht.js` is **425.3 KB raw / 137.2 KB gz** (+0.9 KB gz vs Round 2's 423.2 KB / 136.3 KB gz baseline), with all route chunks (`Library`, `NotebookEditor`, `CardsView`, `SourcesView`, `SettingsView`, `DocPage`) still split separately.
