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
