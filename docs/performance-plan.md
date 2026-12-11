# padSync Performance & Responsiveness Plan

## 1. Benchmark Summary (Before vs After)

Measured end-to-end with Playwright Chromium against a production build served by an isolated local Worker (`scripts/benchmark-app.mjs`) seeded with **40 notebooks, 6 folders, 160 sections, ~2,355 ink strokes, and 200 flashcards + review states (~2,938 entities)**, plus subsystem microbenchmarks (`scripts/benchmark-subsystems.test.ts`).

### End-to-End Browser Actions (Budget: <= 500 ms)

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

### Subsystem Microbenchmarks

| Subsystem | Baseline | Optimized | Speedup |
|---|---:|---:|---:|
| `renderStreaming` (40 chunks, 6 KB md + untagged code + math) | 150.7 ms | 24.7 ms | 6.1× |
| `lastEditedTimes` (40 notebooks) | 10.8 ms | 5.1 ms | 2.1× |
| `putEntities` rewrite 200 strokes (with `keepRevisions`) | 41.4 ms | 33.7 ms | 1.2× (batched IDB tx) |
| `Worker DO GET /api/notebooks/:id/history` (10k entities, 10 calls) | 12.0 ms | 9.3 ms | 1.3× (O(log N) index) |
| Entry HTML modulepreloads (`out/index.html`) | 23 chunks (incl. 516 KB `html-page`) | 2 chunks | -91% upfront preloads |
| Entry CSS on `/` (`out/assets/index-*.css`) | 150 KB (incl. KaTeX + hljs) | 120 KB | -20% CSS on `/` |

---

## 2. Actions That Inherently Exceed 500 ms

Some actions are bounded by external compute (LLM inference, speech transcription/TTS), network bandwidth (large textbooks/PDF uploads), or multi-page rasterization/encoding and **cannot** finish in under 500 ms. Below is every such action, why it exceeds 500 ms, what feedback exists today, and concrete UI elements to stream or show progress so the app always feels immediate.

### 2.1 AI Chat Turns & Sub-Agents
- **Where:** `src/components/chat/ChatPanel.tsx`, `src/components/chat/useChat.ts`, `src/components/chat/Message.tsx`
- **Why > 500 ms:** Remote Mac bridge + LLM time-to-first-token (typically 1–5 s) and full generation (5–60 s), plus optional sub-agent fan-out.
- **Current UI:** Streams thinking (collapsible + elapsed seconds), streamed markdown/widgets, sub-agent cards, queued/running status, and latency trace.
- **Recommended UI Enhancements:**
  1. **Immediate optimistic turn bubble (< 16 ms):** Append the user message and a pulsing assistant skeleton immediately on send before the `/api/chat/threads/:id/turns` POST returns, transitioning cleanly to `Queued on Mac → Thinking → Streaming`.
  2. **Stage pill with bridge heartbeat:** Show explicit sub-states (`Uploading context (X KB)` → `Waiting for Mac bridge` → `Reading notes` → `Thinking (Ns)` → `Writing…`) so a 3 s cold start never feels frozen.
  3. **Token/step cancel button always reachable:** Keep a single-click `Stop` control inline beside the streaming indicator.

### 2.2 Course Pipeline (`Scan`, `Propose Concepts`, `Process Sources`, `Render Pages`)
- **Where:** `src/components/sources/PipelinePanel.tsx`, `src/components/sources/PipelineRun.tsx`, `src/lib/course-jobs.ts`
- **Why > 500 ms:** Runs on the Mac bridge for 10 seconds to tens of minutes (extracting PDFs, calling LLMs per concept/week, generating HTML pages).
- **Current UI:** Stage groups, step counts, elapsed timer, streamed output lines, sub-agent cards, and global `CourseNotices`. Currently polls HTTP every 1 s (`PipelineRun.tsx`).
- **Recommended UI Enhancements:**
  1. **WebSocket push for pipeline steps:** Broadcast step deltas over the existing sync WebSocket (`t: "job"`) instead of 1 s HTTP polling so stage transitions appear instantaneously.
  2. **Determinate overall progress bar + ETA:** Compute `completedSteps / totalSteps` (and `completedWeeks / totalWeeks` for chained runs) with a smooth top progress bar on the course card in Library and in `PipelineRun`.
  3. **Incremental week availability:** Surface a `"Week N ready — Open"` chip as each week finishes instead of making the user wait for the full chained run to end.

### 2.3 PDF / EPUB / HTML / Problem-Sheet Import & Replace PDF
- **Where:** `src/components/PdfImport.tsx`, `src/components/ProblemSheetImport.tsx`, `src/components/UpdatePdfDialog.tsx`, `src/lib/pdf.ts`, `src/lib/epub.ts`
- **Why > 500 ms:** Parsing multi-hundred-page PDFs (page dimensions + text extraction), multipart R2 upload of large files (10–200 MB), and EPUB ZIP/HTML parsing.
- **Current UI:** `PdfImport` has a determinate 0–100% progress bar + status text + cancel button. `ProblemSheetImport` and `UpdatePdfDialog` only show static text status without a determinate bar.
- **Recommended UI Enhancements:**
  1. **Unified determinate `ProgressBar` component** across `PdfImport`, `ProblemSheetImport`, and `UpdatePdfDialog`, showing phase + count + bytes (`Extracting text: page 14 / 80` → `Uploading PDF: 12.4 / 28.0 MB` → `Saving notebook`).
  2. **Off-main-thread PDF worker:** Re-enable `pdfjs-dist` Web Worker rendering (remove `disableWorkerRendering: true` in `src/lib/pdf.ts` where supported, with main-thread fallback) so the progress bar and Cancel button stay 60 fps during heavy PDFs.
  3. **Streamed first-page preview:** Render page 1 as soon as metadata loads so the user sees the document immediately while remaining pages index/upload in the background.

### 2.4 Multi-Page PDF Exports (Notebooks, Printable Workbook, Reference Sheet)
- **Where:** `src/components/PrintNotebook.tsx`, `src/components/sources/CourseExports.tsx`, `src/lib/pdf-export.ts`, `src/lib/workbook-export.ts`, `src/lib/reference-sheet.ts`
- **Why > 500 ms:** Rasterizing each section via `html-to-image` + canvas compositing + JPEG encoding scales linearly with page count (~150–400 ms/page; a 20-page notebook takes 3–8 s).
- **Current UI:** `Library` shows `"Exporting X / Y…"` text; `CourseExports` now disables buttons and shows `"Exporting…"` / `"Rendering N pages…"` (added in this pass).
- **Recommended UI Enhancements:**
  1. **Per-page determinate progress bar + Cancel:** Wire an `onProgress(done, total)` + `AbortSignal` callback through `exportWorkbook` and `exportReferenceSheetPdf` (matching `notebooksPdf`) and render a determinate bar (`Page 4 of 12`) with a `Cancel` button.
  2. **Yield between pages:** Insert `await new Promise(r => requestAnimationFrame(r))` between pages in `sectionPages()` so the progress bar animates smoothly without main-thread stalls.

### 2.5 Course Offline PDF Download
- **Where:** `src/components/sources/CourseOffline.tsx`, `src/lib/course-offline.ts`
- **Why > 500 ms:** Downloading multiple textbook/slide PDFs (tens to hundreds of MB) from R2 into local cache.
- **Current UI:** Shows `"X of Y PDFs — filename"` with a Cancel button.
- **Recommended UI Enhancements:**
  1. **Dual-level progress bar (file count + streamed bytes):** Read `Response.body.getReader()` against `Content-Length` to show per-file MB progress (`18.2 / 45.0 MB`) alongside overall course progress (`3 / 7 PDFs`), so a single 80 MB textbook never looks stuck.

### 2.6 Exam Generation, Method-Mark Grading, Transfer Practice & Card Drafting
- **Where:** `src/components/ExamBar.tsx`, `src/components/PageChecks.tsx`, `src/components/sources/StudyTools.tsx`, `src/lib/mistake-cards.ts`, `src/lib/concept-cards.ts`
- **Why > 500 ms:** Capturing section ink PNGs + uploading + remote AI grading/generation on the Mac bridge (5–30 s).
- **Current UI:** `ExamBar` shows `"Marking on the Mac…"` and polls every 4 s; `MistakeCardDraft` shows a toast and pending card.
- **Recommended UI Enhancements:**
  1. **Immediate submit busy state:** Disable `Submit paper` immediately on click with a two-phase indicator (`Capturing pages (2 / 5)…` → `Marking on the Mac…`) before the server `jobId` returns.
  2. **Streaming per-question marks:** Stream question-by-question grades as the bridge finishes each rubric item so marks populate live instead of appearing all at once after 20 s.
  3. **WebSocket completion push:** Replace 4 s HTTP polling with WebSocket job completion events so results land within < 50 ms of the bridge finishing.

### 2.7 Voice Recording, Transcription & Spoken Dialogue (TTS)
- **Where:** `src/components/chat/useVoice.ts`, `src/components/chat/useDialogue.ts`, `src/components/DialogueControl.tsx`, `src/components/DialogueSubtitles.tsx`
- **Why > 500 ms:** Audio upload, Whisper/ASR transcription (0.5–3 s), LLM response, and TTS audio synthesis.
- **Current UI:** Live subtitles, phase indicator (`listening` / `thinking` / `speaking`), and recording timer.
- **Recommended UI Enhancements:**
  1. **Waveform + upload progress ring:** Show an audio-level waveform while recording and a subtle indeterminate progress ring during `Transcribing…` so the handoff from stop-recording to text is unambiguous.
  2. **Sentence-level TTS streaming:** Begin audio playback on the first complete sentence while subsequent sentences continue synthesizing.

### 2.8 Lasso Copy Image / Crop PNG on Dense or PDF Pages
- **Where:** `src/components/NotebookEditor.tsx`, `src/lib/export.ts`, `src/lib/ask-bundle.ts`
- **Why > 500 ms:** On dense HTML or high-DPI PDF pages, `html-to-image` + PDF rasterization can take 300–900 ms.
- **Current UI:** Toast appears only after completion.
- **Recommended UI Enhancements:**
  1. **Immediate inline spinner on the lasso action button / pill** (`Copying…`) as soon as the user taps Copy Image / Crop, replaced by a brief `"Copied"` checkmark toast on completion.

### 2.9 First-Time Cold Sync on Very Large Accounts (> 10,000 Entities)
- **Where:** `src/lib/sync.ts`, `worker/src/core.ts` (`/api/sync/snapshot`)
- **Why > 500 ms:** Downloading and bulk-writing tens of thousands of historical strokes + images into a fresh browser's IndexedDB takes 1–5 s depending on network speed.
- **Current UI:** Two-phase snapshot already pulls `folder,notebook,card,cardstate` first so the Library paints quickly (370 ms for 3,000 entities), followed by the full snapshot in the background.
- **Recommended UI Enhancements:**
  1. **Non-blocking Library sync progress pill:** While the second-phase background snapshot is still hydrating strokes/sections, show a subtle `"Syncing pages (1,200 / 8,400)…"` badge in `SyncBadge` so users opening a notebook mid-sync know strokes are still arriving.

---

## 3. Steps

Each section of §2 is one step: deliver its *Recommended UI Enhancements* (or record under the step why one
was changed or already exists). Step 1.1 commits the measured optimisations of §1. Every step's gate is
`npm run typecheck`, `npm run lint`, `npm test`, plus whatever `node .claude/skills/verify/scripts/verify.mjs`
selects for the files it changes (two-device checks against a private Worker). Anything that needs the
iPad, a live model or the Mac bridge with real credentials is recorded as **Pending** for the owner.

### 1.1 Commit the measured optimisations

**Deliver.** The changes behind §1's tables (`scripts/benchmark-app.mjs`, the sync, store, history and
render changes), verified and committed as they are.

**Gate.** `node .claude/skills/verify/scripts/verify.mjs --run`

## Checklist

- [x] 1.1 Commit the measured optimisations. `node .claude/skills/verify/scripts/verify.mjs --run --keep-going`:
  typecheck, lint, pencil, golden, unit, swift-packages, build, dev:check, dev:live, dev:ink, dev:course-offline,
  dev:study-questions, dev:a11y, dev:cards, native-web ✓. Fixed on the way: `subscribeSync`'s cleanup returned
  `Set.delete`'s boolean (typecheck in `CourseOffline.tsx`); `ported` needed `node scripts/check-ported.mjs --update`
  (the `exams.ts` and `html-page.ts` changes are a parallel query and a cache, so `Exam.swift` and `AskBundle.swift`
  still match); lint now ignores `.next/`, `mac/build/` and SwiftPM `.build/` output. `dev:resume` failed once and
  passed on `--only dev:resume` (timing). `dev:citations` and `dev:subagents` fail the same way on HEAD 61d3b1ee
  with these changes stashed, so they were already failing: not caused by this step, left for a separate fix.
- [x] 2.1 AI chat turns: optimistic bubble, stage pill, reachable Stop. Pressing send shows the question at once
  (`OutgoingTurn` in `src/components/chat/Conversation.tsx`, fed by `outgoing` in `useChat.ts`) with its stage:
  *Gathering the page and N attachments…* → *Sending (X KB)…*, then the server's turn takes over with *Uploading
  attachments…* / *Waiting for the Mac…* / *Thinking…*, now with elapsed seconds (`Elapsed` in `Message.tsx`), and the
  existing streamed thinking and caret. Shown only in the chat it was asked in. Changed from the plan: no *Reading
  notes* sub-stage, since the bridge reports no tool-use phase before output (that needs a bridge protocol change);
  Stop was already one tap away (the composer's Stop while a reply runs, and Stop under each active turn), so nothing
  was added. Test: `tests/chat-ui-render.test.ts` ("a question on its way"). `node .claude/skills/verify/scripts/verify.mjs
  --run --keep-going --base HEAD`: typecheck, lint, unit, build, dev:subagents ✓. Pending: how the first second feels
  on the iPad with the real Mac bridge (owner).
- [x] 2.2 Course pipeline: WebSocket step push, determinate progress + ETA, "Week N ready" chips. The Worker sends
  `{t: "job", jobId}` over the sync socket whenever a job outside a chat is claimed, updated, given steps or cancelled
  (`jobHint`, `worker/src/api/jobs.ts`); `useRunSteps` (`PipelineRun.tsx`) and the course-job loop
  (`src/lib/course-jobs.ts`) fetch within 120–150 ms of a hint (hints that come together make one look), and poll only as
  a backstop (8 s / 10 s with the socket open; 1 s / 2 s without, as before). The pipeline writes `(k/n) Week N` as it
  starts each week (`bridge/pipeline.ts`), beside the existing `(i/n)` source lines; `runFraction` and `etaMs` turn the
  last one into a determinate `ProgressBar` (new shared `src/components/ProgressBar.tsx`) under the run, *Week 2 of 5 ·
  follow-up 1 · about 6 min left*, and a `2/5 weeks` count on the Library's course card. Changed from the plan:
  "Week N ready" already exists per chained run (each run's completion notice links to the pages it applied); a chip
  per week *within* one run needs the bridge to upload partial results mid-run, a protocol change left out here.
  Docs: `docs/developer/10-courses-and-pipeline.md` (*Watching a run*). Tests: `tests/worker-run-steps.test.ts`
  (hints), `tests/course-jobs.test.ts` (fraction, ETA). `verify.mjs --run --keep-going --base HEAD`: typecheck, lint,
  unit, build, dev:check, dev:course-offline, dev:study-questions ✓; dev:subagents failed once and passed twice on
  `--only` (it fails intermittently on HEAD too). Pending: a real course run on the Mac bridge, watched from the iPad
  (owner).
- [x] 2.3 Imports: shared determinate progress bar, PDF worker, first-page preview. `PdfImport`, `ProblemSheetImport`
  and `UpdatePdfDialog` all use `ProgressBar` (`src/components/ProgressBar.tsx`): the bar follows pages read (*Reading page
  14 of 80*), then bytes uploaded (*Uploading PDF: 12.4 / 28.0 MB*), with Cancel in all three (the two dialogs gained an
  `AbortController`; `readRevisedPdf` and `storeRevisedPdf` in `src/lib/pdf-revise.ts` take `onProgress`). A PDF import
  draws its first page as a thumbnail beside the bar as soon as the document opens (`firstPagePreview`). Changed from the
  plan: parsing and text extraction already run in pdf.js's worker (`GlobalWorkerOptions.workerSrc`), and the import
  never draws pages, so the main thread was not the bottleneck there; `disableWorkerRendering` only keeps *drawing* on the
  main thread, and turning it off would change how the editor rasterises PDF pages under the pen, which isn't touched
  without an iPad check (the drawing experience must not regress). Upload progress for the two dialogs is per 5 MiB part
  (`fetch` has no upload events). Fixed on the way: `scripts/two-device/problem-sheet.mjs` raced the Library's load (it
  also failed on 61d3b1ee); `verify-rules.json` now sends `ProblemSheetImport`, `UpdatePdfDialog` and `pdf-revise` to it.
  Test: `tests/progress-bar.test.ts`. `verify.mjs --run --keep-going --base HEAD`: typecheck, lint, unit, build ✓;
  `--only dev:problem-sheet` ✓.
- [x] 2.4 PDF exports: per-page progress + Cancel, yield between pages. An `ExportControl` (`onProgress`, `signal`) runs
  through `sheetsPdf` (`src/lib/print-sheets.ts`), `exportWorkbook`, `exportReferenceSheetPdf`, `sectionPages`, and
  `sectionsPdf` / `notebooksPdf` (`PrintNotebook.tsx`); each checks the signal before every page. The workbook and
  reference-sheet dialogs (`CourseExports.tsx`) show a `ProgressBar` with *Page 4 of 12* and Cancel; the Library's
  selection bar and the side panel's export gained Cancel beside their *Exporting 2 / 5…* / *Page 3 of 12…* text, and a
  cancelled export says so instead of "Export failed". Yielding: `sheetsPdf` and the off-screen notebook export already
  waited a frame per page; `sectionPages` (the on-screen path) now does too. Test: `tests/workbook-export.test.ts`
  (progress to the last page; cancel stops after the page in hand). `verify.mjs --run --keep-going --base HEAD`:
  typecheck, lint, unit, build, dev:check, dev:live, dev:resume, dev:study-questions, native-web ✓; dev:course-offline
  failed once (the offline PDF page draw) and passed twice on `--only`. Pending: a long notebook export on the iPad,
  cancelled midway (owner).
- [x] 2.5 Course offline download: per-file byte progress. `downloadPdf` (`src/lib/pdf.ts`) reads the body in chunks
  against the stored size when asked (`readWithProgress`, at most every 256 KiB), `PdfStoreAdapter.fetch` passes
  `onBytes` through, and `DownloadProgress` carries `bytes`. `CourseOffline.tsx` shows one `ProgressBar` that moves with
  both (PDFs done plus the share of the current one) and *1 of 2 PDFs — lectureB.pdf · 18.2 / 45.0 MB*, Cancel as
  before. Test: `tests/course-offline.test.ts` (bytes reported, ending at the whole size). `verify.mjs --run --keep-going
  --base HEAD`: typecheck, lint, unit, build, dev:course-offline, dev:study-questions ✓.
- [x] 2.6 Exams and grading: immediate two-phase submit state, streamed marks, WebSocket completion. *Submit paper*
  disables on the tap and reads *Submitting…* → *Capturing pages (2 / 5)…* → *Sending to the Mac…* (`gradeExamWorking`
  in `src/lib/method-marks.ts` takes `onProgress`), then *Marking on the Mac…*. Completion: the marking job has no chat,
  so step 2.2's `{t: "job"}` hint reaches `ExamBar`, which reads the grades at once; the 4 s poll is now a backstop
  (15 s with the socket open, 4 s without), and a failed look (offline) no longer throws out of the timer. Changed from
  the plan: per-question streamed marks need the bridge to write `grades.json` question by question while the model
  grades (today it is one call that writes them all at the end), which can't be built or checked without a live model:
  **Pending** for the owner as a bridge change. Test: `tests/method-marks.test.ts` (capture progress).
  `verify.mjs --run --keep-going --base HEAD`: typecheck, lint, unit, build ✓. Pending: submitting a real paper on the
  iPad with the Mac bridge marking it (owner).
- [x] 2.7 Voice: level meter + transcribing indicator, sentence-level TTS. While recording, `useVoice` taps the
  microphone with an `AnalyserNode` (best effort; closed with the stream) and exposes `level()`; `VoiceLevel`
  (`src/components/chat/VoiceLevel.tsx`) moves five bars straight on the DOM each frame, so the composer doesn't
  re-render (still under reduced motion), in the composer's recording row and the prompt recorder. A voice turn now reads
  *Uploading the recording…* and *Transcribing…* (until the Mac sends its words back) before *Thinking…*, after step 2.1's
  *Sending (X KB)…* bubble. Changed from the plan: sentence-level speech already existed (`useDialogue` queues each
  sentence as the reply streams and prefetches the Mac's voice for it), so nothing was added. Test:
  `tests/chat-ui-render.test.ts` ("a voice message on its way"). `verify.mjs --run --keep-going --base HEAD`: typecheck,
  lint, unit, build, dev:subagents, dev:a11y ✓. Pending: the meter with the iPad's microphone, held to talk (owner).
- [x] 2.8 Lasso copy/crop: immediate inline busy state. Copy image sets `lassoBusy` in `NotebookEditor.tsx` on the tap:
  the selection's pill (`LassoCircle`, new `busy` prop) swaps its icon for a spinner and shows *Copying…* under it until
  the picture is ready, then pasting starts as before; a failed render now says *Couldn't copy that area* instead of
  failing silently. The state changes only for Copy image, never while drawing. Changed from the plan: the fan closes on
  the tap, so the busy state is on the pill rather than the action button; Crop already opens its frame at once and says
  *Cropped the image* when done, so it was left as it was. Test: `tests/lasso-busy.test.ts`. `verify.mjs --run
  --keep-going --base HEAD`: typecheck, lint, pencil, unit, build, dev:ink ✓. Pending: Copy image on a dense PDF page on
  the iPad, with the Pencil (owner).
- [x] 2.9 Cold sync: background hydration progress badge. `src/lib/sync.ts` keeps `hydrating` (`{after, upto, rows}`) in
  the sync state from the moment the library-and-cards pass finishes until the full snapshot is in, updated with each
  reply. `SyncBadge` puts a small *42%* under its icon and adds *Syncing pages: 1,200 rows so far (42%). Notebooks open now;
  their ink fills in as it arrives.* to its details and tooltip. Changed from the plan: the room's snapshot doesn't say how
  many rows it holds, so the share is by room position (`after / upto`), with the rows counted as they arrive rather than
  "1,200 / 8,400". This is the web badge; the native iPad app keeps its own sync (`ios/`), not changed here. Test:
  `tests/sync-snapshot.test.ts` (set after the first pass, cleared when done). `verify.mjs --run --keep-going --base
  HEAD`: typecheck, lint, unit, build, dev:check, dev:resume, native-web ✓. Pending: a fresh browser signing in to the
  real account, to watch the badge fill (owner).

---

## 3. Native iOS / iPadOS & Mac App Benchmarks (Before vs After)

Measured with [PerformanceBenchmarkTests.swift](file:///Users/weiheng/Repo/padSync/ios/Packages/PadData/Tests/PadDataTests/PerformanceBenchmarkTests.swift) (Release mode, 10,000-row on-disk SQLite `DatabasePool`) and [NativePerformanceTests.swift](file:///Users/weiheng/Repo/padSync/ios/PadSyncTests/NativePerformanceTests.swift) (booted iPad Pro 13-inch Simulator):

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
