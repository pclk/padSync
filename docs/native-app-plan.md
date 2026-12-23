# Fully native iOS and iPadOS app: implementation plan

Status: **revision 6** (2026-12-08): nine reviews folded in, a verification pass applied, the owner's decisions recorded (§11), and D1, D3 and D4 signed from the 0.9 spike's measurements on a physical iPad Pro (`docs/native-app-plan-baselines.md`). Implementation state per step: `docs/native-app-progress.md` (everything is done but the physical-device checks, the iPhone's re-measurement, and deploying 12.3, which is on its own branch until no hybrid build is installed). Owner: Wei Heng.

## 1. Goal

Rebuild the iOS and iPadOS app so that:

1. **Everything is Swift.** No screen of the app is the web app in a WKWebView. The library, cards,
   capture, settings, sign-in, and everything else the web view provides today become native. No web
   UI ships, and **no web engine runs on the device during normal use**: offscreen WebKit and
   JavaScriptCore are ruled out (§11, decision 1). Two web uses remain only until their replacements
   land: `BlockRenderer` (until Phase 4) and `padsyncBundle`/`padsyncStudy` (until Phase 8). The one
   lasting exception is the recovery-only legacy reader (1.6), which runs once, during migration,
   behind a progress screen, and is removed when a minimum prior build with a migration receipt is
   enforced (12.2).
2. **Each device does what it is best at**, as set out in the developer guide's philosophy
   (`docs/developer/00-philosophy.md`, "The role of each device"): the iPad is the **desk**
   (writing, annotating, working problems, reading), the iPhone is the **pocket** (flashcards,
   captures, reminders, the remote, reading), and the Mac stays the **hub** (configuration, imports,
   courses, the pipeline, the full chat, background AI). Features that belong to the Mac are not
   ported; they get, at most, a minimal path.
3. **It is easier to use** than today: faster to open, fewer steps, native gestures and navigation,
   no web-view seams (blank flashes, double sync engines, two copies of the data).
4. **It is as smooth as a first-party Apple app.** This is a hard requirement, not a goal to trade
   against effort: an approach that can't reach native smoothness is not allowed, however much work it
   saves. Concretely, on the target devices (iPad Pro M4 at 120 Hz ProMotion; current iPhone): no
   dropped frames while scrolling, zooming, paging, swiping cards or writing (Instruments' hitch ratio
   under 1 ms/s, no hitch over one frame), every touch answered within one frame, no blank or
   placeholder flash when content scrolls into view, and no main-thread work over 4 ms during
   interaction. Each option in §4 and each phase's Verify is judged against this (§8).

Constraints carried over from the philosophy, in priority order: support the user's needs; as fast as
possible; least disruptive (no data loss, nothing changed behind the user's back); show as much of the
AI's work as possible; modern, minimal, organised UI; our own effort last.

### 1.1 The trade-off this plan makes

The philosophy justifies today's hybrid by "one implementation means the iPad and the Mac always
behave the same" (`00-philosophy.md`, the iOS section). Going native gives that up for **screens**:
native screens win on speed (priority 2) and on removing seams (priority 3), and we accept a second
implementation of UI. Two things are protected instead:

- **Ink never moves.** Printed content must sit in the same place under the user's handwriting on
  every device. Where native layout can't prove that, a canonical artifact is drawn instead (§6).
- **Logic doesn't drift.** Ported logic is guarded by goldens, a ported-files manifest and
  differential fuzzing (§3.1, D11); logic that changes weekly is ported last or kept on one runtime.

Phase 12.4 rewrites the philosophy's example and `06-ios.md` "Why native at all" so the guide stops
arguing for the hybrid.

## 2. Where we start

### 2.1 What is already native (~19k lines of Swift)

| Area | Files | State |
| --- | --- | --- |
| Store | `Store/AppDatabase`, `Records`, `Queries`, `HLC`, `JSONValue`, `History` | GRDB mirror of Dexie (`entity`, `event`, `meta`). Raw JSON payloads. Typed records for the editor's kinds only. |
| Sync | `Sync/SyncEngine`, `SyncSocket` | Port of `src/lib/sync.ts`: socket, batches, snapshots, generations, quarantine. Session cookie copied from the web view. |
| Editor (iPad) | `Notebook/*`, `Controls/*` | PencilKit pages, PDF pages, text boxes, sections, layers, page history, contents, reading position, live ink, handwriting OCR, tool and prompt circles, gestures, lasso, paper. |
| Reader (iPhone) | same editor, `EditorContext.readOnly` | Read-only notebooks. |
| Ask AI | `Chat/AskBundle`, `AskOutbox`, `ChatClient`, `MacChat` | Prompts, offline outbox, hand-off to the Mac's chat. |
| Cards | `Cards/CardReminders` | Reminders and badge only. |
| Extensions | `PadSyncShare`, `PadSyncWidget`, `Shared` | Share-sheet PDF inbox, recent-notebooks widget. |
| Debug | `Debug/*` | Test control server, latency probe, workload profiler, Pencil outcome recorder. |

**Native behaviour that must survive the rewrite** (easy to drop when the root view and shell
change; each is a checklist item in the phase that touches it):

- `SigningExpiry`: notifications 24 h and 2 h before a 7-day build stops opening (Phase 5).
- `StorageErrorBanner` / `AppDatabase.unavailable()` / `retryOpenDatabase()`: if SQLite can't open,
  refuse writes, stop sync, open notebooks read-only, pin a Retry banner (Phase 5).
- iPad **auto-reopen of the last notebook** on launch and after ≥10 min away (`resumeNotebook`,
  `reopenAfter`), yielding to explicit routes (`routedAt`) (Phase 6).
- Background flush (`beginBackgroundTask "padsync.flush"`, `flushForBackground`, reminder reschedule)
  (Phase 1).
- Debug launch arguments and hooks the harnesses depend on: `-testControlPort`, `-testFailOpen`,
  `-openNotebook`, `-demo`, `-demoAsk`, `-latencyRun`, `-recordPencilOutcome`, `-profileWorkload`,
  `PADSYNC_TEST_BASE_URL`, `PADSYNC_TEST_SESSION`. `TestControlServer`'s `openWeb`/`setSession`
  use WKWebView cookies and must move to native routes and the Keychain session (Phases 2, 5, 12).
- Widget (`publishRecent` + timeline reload on create/rename/delete too) and Share extension (PDF
  only today; decide whether it accepts `.epub`) (Phase 6).
- `HandwritingIndex` search (today via `StoreBridge.searchInk`) and `HandwritingReader.file` in Ask
  bundles (Phases 6, 8).
- `CardReminders` and `NotificationRouter` (routes to web `/cards` today) (Phase 9).
- `ToolKind.painter` and `ToolState.extra` passthrough of unknown web pen fields (Phase 11).
- `VoiceRecorder` interruption handling (FT-009); iPhone capture reuses it (Phase 10).
- `ContentsSheet` / `PDFStore.contents`: PDF outlines, pack metadata, "Questions only" for Contents,
  the in-editor Notebooks quick-switcher (Phase 7).

### 2.2 What still depends on web technology

| Dependency | What it does today | Used on |
| --- | --- | --- |
| `Web/WebScreen.swift` (WKWebView on `PADSYNC_HOST`) | Every non-editor screen: library, import, cards (review, approve, browse, cards chat, phone remote), capture, daily session, settings, sign-in, the Mac-side screens reachable by link (sources, chat). | iPad, iPhone |
| `Web/StoreBridge.swift` + `src/lib/native-store.ts` | Lets the web screens read/write the native store (cards, library counts, handwriting search, inbox, PDFs). | iPad, iPhone |
| Dexie copy inside the web view | Fallback store, second sync engine. | iPad, iPhone |
| `PadSync/Renderer` (bundled from `ios/renderer/main.tsx`) | `padsyncRender`: printed section content (Markdown, KaTeX, code, study blocks, HTML pages, margins) snapshotted behind the canvas, defining the content height ink aligns to. `padsyncBundle`: the Ask AI bundle (`buildBundle`, hints, reading context, section spans). `padsyncStudy`: `study.md`. | iPad, iPhone |
| Sign-in | GitHub OAuth inside the web view; `padsync_session` cookie copied to URLSession. | both |
| Device settings | Edited in the web Settings page; the app reads `device.ipad` prefs when a notebook opens. | both |

### 2.3 What is explicitly **not** coming to iOS (stays on the Mac)

Per the device roles, these remain web-only on the Mac (a link from the app may open them in the Mac
browser via Handoff, or simply say "on your Mac"):

- Course Sources page, the pipeline (concepts, processing, rendering), orphan tray management, course
  refresh review, Canvas/Panopto/calendar set-up.
- The full chat client (thread list, search, model picker, context picker, sub-agent cards UI,
  latency reports), dialogue mode's driving device (the Mac runs speech).
- Settings for AI models, sub-agents, task models, device tokens, sync timing/Performance, Canvas.
- Importing HTML pages, Markdown, notebook JSON, problem sheets; fidelity preview; worksheet,
  reference-sheet and PDF export.
- The cards chat, *Check this week's cards*, *Make concept cards*. (Browse and edit moves to the iPad, 9.7.)
- Exams authoring, method-mark results review, office-hours list, priority view, study record editing.
- Sync debug overlay's full form, Pencil test/lab pages (the native app keeps its own Debug tools).
- Creating or linking a course ("Make it a course…"), course job controls (iOS shows read-only status
  and a completion notice), **Update PDF in place** with ink migration and the placement tray,
  evidence-change flags on notes, section statistics, applying returned AI edits, the developer guide
  (`/doc`), `toolSidebar` and `dialogueAudio` settings, web **guest mode** (iOS has signed-out
  local-only instead), signed-in devices list.

Each of these must be checked off in the feature matrix (§5) as "Mac only" with the minimal iOS path
(if any) stated.

## 3. Target architecture

### 3.1 Principles

- **One store, one sync engine.** The GRDB store is the only copy of the data on the device. No Dexie,
  no second engine, no store bridge.
- **Swift 6, strict concurrency for new packages from day one.** The 19k-line UIKit/PencilKit editor
  keeps its current mode and is migrated only when a bug or feature calls for it. GRDB's
  `DatabasePool` stays a `Sendable` wrapper (WAL: concurrent reads, one writer), **not** an actor;
  call sites move to `await writer.read/write`. Sync becomes an isolated coordinator publishing
  immutable snapshots to a `@MainActor @Observable` status model.
- **SwiftUI for app structure and most screens; UIKit where it earns it** (the editor's scroll column,
  PencilKit, text editing, the lasso). Keep the existing UIKit editor; wrap it.
- **Logic ported with golden parity, not rewritten from memory** (execution model per module: D11).
  Each port is checked three ways: goldens generated by the TypeScript implementation; a
  **ported-files manifest** (`ios/Packages/PORTED.json`: TS path, content hash, Swift twin) that fails
  CI when a listed TS file changes without the manifest being bumped in the same PR (catches the new
  branch no golden covers); and **differential fuzzing** (random valid inputs through Node and
  `swift test`, outputs compared) in CI.
- **Native for surfaces nothing is written on, first.** Card faces, the reply viewer and Today render
  natively from the start (a *flow renderer*: no ink, so no parity gate). Printed pages under ink keep
  the proven renderer until the page-renderer decision (D1) is made on measurements.
- **Strangler migration.** Replace one web screen at a time behind a feature flag; the app stays
  usable and shippable after every step; the web wrapper is deleted last.

### 3.2 Modules (local Swift packages in `ios/Packages/`)

| Package | Contents | Depends on |
| --- | --- | --- |
| `PadModel` | Typed accessors over raw JSON for **all** kinds, HLC, ids, constants (`PAGE_WIDTH`, `STROKE_STRIDE`, sizes), validation mirroring `worker/src/core.ts`, and **all pure logic** as functions over values: FSRS, card queue and checks, daily session, library sort/search, folder moves, bundle text, study file, hints, spans, reading, remote protocol messages, phone-capture placement, chat hand-off, device-settings merge, exam clock, pack page map. | — |
| `PadData` | GRDB store, migrations (path and ids v1–v6 kept), observations, revisions, events, meta, quarantine, PDF store; sync coordinator, socket, snapshots, live frames, presence; typed `/api` client and Keychain session (transport rules in 2.4); legacy migration coordinator (1.6). Queries that feed `PadModel` logic live here. | PadModel, GRDB |
| `PadRender` | **Flow renderer** (cards, replies, Today; no parity requirement), **page renderer** (whatever D1 decides), canonical-artifact drawing and tiling, AI raster compositor (4.8), paper, thumbnails. | PadModel |
| `PadUI` | Design system: colours, typography, spacing, components (cards, sheets, toasts, empty/offline/error states), haptics. | — |
| App target | Features as folders: Library, Books, Cards, Capture, Today, Settings, Reply, Editor (the editor stays in the app target). Plus `PadSyncShare`, `PadSyncWidget`, tests. | all |

Logic has no database or socket dependency, so golden tests and fuzzing run as fast `swift test` on
macOS without a simulator; the remote protocol's transport lives in `PadData`, its messages in
`PadModel`.

### 3.3 App structure per device

**iPad (the desk).** The shortest path is to *writing*, not to browsing.

| Surface | Behaviour |
| --- | --- |
| Launch | Reopens the last notebook at its saved position (today's behaviour, kept). A deep link, notification, widget or import choice wins over auto-resume. A fresh install opens Library. |
| Library | Two columns at regular width (sidebar: Library, Today, Books, course and personal folders), a stack when narrow. One-tap **Continue** and short **Recents** (by real opens) above the folder contents. **New notebook** and **Import** always in reach. Recently deleted in the Library menu; Account & Sync in the profile menu. Returning restores folder, query and scroll. |
| Notebook | The existing UIKit editor as a full-window route. Tool and prompt circles; a small edge entry for Back/Library and Contents (which can switch to Recents). In a pack, **Material** beside the current-page entry. |
| Books | Continue reading, covers, progress (current chapter/page named), opens in the margin-writing editor at the last local position. Companion, finish, read again and move in the book menu. |
| Today | Local Continue first, then actionable study items with reason and time, then a separate opt-in "Continue from Mac/iPhone". Cards are reviewed on the iPhone, so Today shows the due count as information only. |
| Cards | Browse and edit cards (list, search, filter by notebook, concept and status, edit, suspend, delete). Also the big screen for the iPhone remote. No review or approval on the iPad (§11, decision 5). |
| Answer and sources | Prompt status opens the exact reply. Material and citations share a temporary viewer (PDF region, slide, clip time) with **one** return action to the origin. |
| Settings | Contextual **Writing** controls from the tool panel; Account & Sync and grouped advanced settings from the profile. |

**iPhone (the pocket).** Cards first.

| Tab | What opens | Secondary |
| --- | --- | --- |
| **Cards** | Resume the current review or show the first eligible question at once (all notebooks by default). Next due, approvals waiting, a clear finished state. | One bottom sheet: deck, session length (open/10/20/5 min), Approve, Remote. The remote is offered when a display answers, without interrupting the card. |
| **Capture** | Two large thumb-reachable actions, photo and voice; a destination *suggestion*; saved/queued state. | Change page, assign saved captures, retry, play back. |
| **Library** | Continue reading, recents, search, read-only notebooks. | Scoped Cards per notebook, offline status; account, appearance and reminders from the profile. Desk-only items (delayed checks needing Pencil, recitations, exam prep) appear as hand-offs with their reason. |

Today's actionable phone items fold into Cards and Library rather than a separate tab. Review hides
the tab bar; Pause/Done and Undo stay reachable.

### 3.4 Data flow

Unchanged contract with the Worker: same entity format, same sync protocol, same job API. New Worker
endpoints only where the web-view cookie flow can't be reused (native auth, §7.13). Any wire change is
made in all three runtimes and deployed Worker-first.

## 4. Key decisions (owner's answers recorded 2026-12-07, §11; D1, D3 and D4 signed after the 0.9 spike)

| # | Decision | Options | Recommendation |
| --- | --- | --- | --- |
| D1 | How printed page content under ink is drawn | (a+) keep an offscreen WebKit engine (no UI) that outputs **vector PDF plus a layout map** (rects, tap regions, text runs) instead of today's bitmap; (b) native TextKit 2 + SwiftMath layout held to web parity; (c) **canonical layout artifacts**: content is laid out once (by the Mac's renderer for web-made content, by the iPad for iPad-made content), stored as a versioned vector artifact + geometry + semantic action layer keyed by a content hash, and drawn natively by every client that has ink on it | **(a+) is ruled out** (no web engine on the device, Goal 1 and §11). Between the others, **decide after the 0.9 spike**, which must show each one meets the smoothness budgets (Goal 4) at every zoom. Recommended: **(c) as the ink-safety mechanism, with (b) taking over block types progressively** where the line-geometry gate passes. Artifacts are produced on the Mac, where a web engine is fine, and drawn on iOS natively as tiled vectors. Height/block-top pinning alone can't replace any of these: it doesn't fix positions inside a paragraph and has no measurement for bridge-made or iPad-made content. |
| D2 | How **HTML study pages** (arbitrary HTML/CSS/SVG/MathML) are drawn | (a) offscreen WebKit; (b) a block twin drawn natively; (c) Mac-rendered canonical artifact | **Signed: (c)**, rendered from the sanitised in-app `HtmlColumn` at its real width (not print CSS, no PDF pagination, tiled for long sections), with semantic text, actions (folds, sources, clips) and hidden answers kept separately. **Not (b) as a draw path:** the Mac draws HTML and the iPad would draw a different document, so ink can't line up. Long term the pipeline emits a **versioned semantic tree** from one traversal and derives HTML, the AI text and the native semantics from it (4.7); that is a source of semantics, not of geometry. |
| D3 | Maths typesetting (flow renderer; page renderer if (b)) | SwiftMath (pinned release), MathJax-in-JSC (ruled out: no web engine on the device), custom | **SwiftMath, pinned to a commit**, after the 0.9 audit of real formulas and dimensions. padSync's nine colour macros are translated with a brace-aware parser to colour atoms (not `htmlClass`). Unsupported or geometrically incompatible maths falls back to an artifact made **before download**, with advance width and baseline. SwiftMath's global font state is checked under TSAN before any off-main rendering. |
| D4 | Markdown parsing | Apple `swift-markdown` (cmark-gfm), custom | **swift-markdown with smart punctuation off**, a pre-pass protecting maths, colour spans and callouts, and **separate dialects** with AST goldens: section Markdown (Marked GFM), the document renderer (Pandoc tables, front matter), the pipeline's smaller parser. |
| D5 | Native sign-in | ASWebAuthenticationSession + one-time code exchange; device token; keep cookie | **ASWebAuthenticationSession** with app-to-Worker PKCE (S256) → `padsync://auth?code=&state=` → `POST /api/auth/native/exchange` → a new **opaque, revocable native session** (30-day absolute, hash-only server storage) sent as `Authorization: Session-Token …`. Not the 365-day browser cookie format. Protocol in §7.13. |
| D6 | FSRS | port the scheduler to Swift; use an existing Swift FSRS package | **Port.** The oracle is the production wrapper in `cards.ts` with the locked `ts-fsrs` 6.0.0, which runs **FSRS-7 via `DefaultScheduler`** (not the legacy FSRS-6 `fsrs()`), fuzz off, stored fields overlaid on a fresh card, epoch-ms dates, one row per `<cardId>:<n>`, fast stability and fractional scheduled days. Record weights, retention, short-term/graduation/monotonicity/max-interval policy. An existing package is used only if it passes the whole gate **including the wire adapter**. Rows FSRS-7 rejects (e.g. learned rows without positive `stabilityFast`) are preserved with a recoverable error in both runtimes. |
| D7 | Device kind for iPhone | keep `ipad`/`desktop`; add `phone` | **Add `phone`** to `DeviceKind` (presence, device-settings backup key `device.phone`), all three runtimes. |
| D8 | Chat replies on iOS | none (Mac only); read-only thread viewer; full chat | **Read-only reply viewer, opened on request** from the prompt status (never over the Pencil): streaming answer, folded thinking, sub-agent progress, sources, exact files sent. Minimal on iPhone. Asking stays prompt-based; applying returned edits stays on the Mac (8.2). |
| D9 | Imports on iOS | none; PDF only; PDF + EPUB | **PDF (Files + share sheet) and EPUB** on iPad; nothing on iPhone except the share sheet. HTML/MD/JSON/problem sheets stay Mac. |
| D10 | Minimum OS | iOS 26 (current) | Keep **iOS/iPadOS 26** (enables `BGContinuedProcessingTask`, Liquid Glass chrome, `ControlWidget`, `SpeechAnalyzer`). |
| D11 | Where shared logic runs | (a) Swift ports guarded by goldens + manifest + fuzzing; (b) high-churn modules (`context.ts`, `hints.ts`, `cards.ts`/ts-fsrs, `daily-session.ts`) run as the TS code in **JavaScriptCore** on device (no DOM, no WebKit, no UI); (c) bundle building moves to the bridge | **Signed: (a)**, **ordered by churn**: small stable modules first (library, folders, exam clock, capture placement, hand-off, settings merge, remote, pack map); FSRS/queue next (needed for cards); bundle/hints last (they change most: `context.ts` had 14 commits last month). (b) is **ruled out** (no web engine on the device). If drift shows up, the answer is stronger guards or (c) for that module, provided the offline outbox's "frozen exactly as asked" is kept. |
| D12 | Signing team | free (Personal Team) or paid | **Signed: free team.** Builds expire after 7 days (`SigningExpiry` warns, data stays), at most three sideloaded apps per device, no push notifications, no Associated Domains (so no Universal Links: custom `padsync://` scheme + Handoff), no Keychain sharing (the main app's own Keychain only; extensions make no network calls). App Groups, which the share extension and widget use today, may not provision on a free team: the 0.8 spike records whether today's build actually gets them. **Design so nothing essential depends on them**: files arrive through the app's document types ("Open in padSync" / Copy to padSync from Files and the share sheet) as well as the share extension; the widget and Control Center capture button only deep-link when no shared data is available; local notifications and `BGAppRefreshTask` replace push. |

## 5. Feature allocation matrix

Legend: **N** = native, full; **n** = native, minimal; **M** = Mac only (iOS shows "on your Mac" or
nothing); **—** = not applicable. "Today" = how the feature reaches the device now.

| Feature (web source) | iPad | iPhone | Today | Notes |
| --- | --- | --- | --- | --- |
| Sign in / out, account | N | N | web | D5 |
| Library: folders tree, notebooks grid/list, sort, search (title) | N | n (list, search) | web | `Library.tsx`, `src/lib/library.ts`; collation contract defined before goldens |
| Create blank notebook (title, pages, `PaperPicker`: preset, pattern, colour, weight, size) | N | — | web | Opens its first writable page as soon as the local save succeeds; last paper choice is the default |
| Create folder, "New folder with selection", multi-select, bulk move/delete, cut/paste | N | — | web | Batch organisation of courses stays on the Mac |
| Handwriting search | N | n | web+StoreBridge | `Handwriting.swift` exists |
| Continue / recently opened | N | N | web | |
| Recently deleted, restore | N (**new feature**, 6.7) | — | — | Built new for iOS (§11, decision 4). No such screen exists today (only a 6 s undo toast and page history). Retention and the stored PDF are handled in 6.7. |
| Rename, move, delete notebooks/folders | N | — | web | `store.ts` folder semantics (move contents up) |
| Thumbnails | N | N | web | `src/lib/thumbnail.ts` |
| Books shelf, progress, covers, reading-companion toggle, Read again, Mark finished | N | n | web | `Bookshelf.tsx`, `reading.ts` |
| Reading bar: manual spoiler line ("Set to this page"), companion, convert PDF to book | N | n | web | `ReadingBar.tsx` |
| Course notebooks, offline readiness, job status and completion notice | N (browse + download) | n | web | `course-offline.ts`, `CourseNotices.tsx`; set-up stays Mac |
| Import PDF (Files, drop, share inbox), uploaded or **local-only** (`local-<id>`), as notebook **or as a book** | N | share only | web+StoreBridge | `pdf.ts`, `inbox.ts`, `PdfImport.tsx`; R2 multipart (`/api/pdfs`) |
| Import EPUB | N | — | web | port `epub.ts`, `zip.ts` |
| Import HTML/MD/JSON/problem sheet | M | M | web | |
| Notebook editor | N (exists) | reader (exists) | native | |
| Printed content rendering | N | N | web renderer | D1, D2 |
| Study blocks interactions (cloze, recall, steps "Show reasons", glossary "Show definitions", solutions reveal-after-attempt, checkpoints) | N | n | web renderer (static) | `StudyBlocks.tsx`; geometry kept fixed (§6.5) |
| Delayed check self-record (FT-027), transfer check (FT-026), prior-correction reveal (FT-041), section `solution` reveal | N | n (prior correction, solution) | web | `PageChecks.tsx`, `follow-ups.ts`, `transfer-practice.ts`, `SectionView.tsx` |
| Change paper and page size inside a notebook | N | — | web | `PaperDialog` |
| Pack navigation and linked material (lecture moments, answers, taught slides, worked lessons, answer sheets, related reading, cross-pack jumps, reverse links) | N | n | web side panel + native Contents | `pack.ts`, `MaterialPanel.tsx`, native `Contents.swift`; most notebooks are packs |
| Lecture playback | n (open clip from citation) | — | web | Lectern ticket + AVPlayer |
| Citations open target | N | n | web | `citations.ts` |
| Layers, page history | N (exists) | — | native | |
| Sit and submit practice/timed papers (Start, shared clock, materials, Submit, auto-expire, one policy across every answer/AI entry point) | N | — | web | `ExamBar.tsx`, `exam-clock.ts`, `exams.ts` |
| Marking status, score, revisit links | n | — | web | Method-mark review stays Mac |
| Problem-sheet pages ("work on it on its sheet") | N | — | web | `reference-practice.ts` |
| Ask AI prompts + hand-off to Mac chat | N (exists) | n | native | |
| Hints (whole-section bundle) | N | — | web renderer | `hints.ts` |
| Offline ask outbox | N (exists) | N | native | |
| Reply viewer (read-only chat thread) | N | n (latest answer, folded thinking, "open on Mac") | — | D8; only needed when the bridge is up and no Mac browser is open |
| Dialogue subtitles on iPad | N | — | partly | `dialogue.ts` frames |
| Mistake card from lasso | — (removed 23 Dec 2026 at the owner's request) | — | web | |
| Cards: review (keyboard-less, gestures) | — (big screen for the iPhone remote only) | N | web | `PhoneCards.tsx`, `useReview.ts`, FSRS. iPad: browse and edit only (§11, decision 5) |
| Cards: approval queue | — | N | web | `ApprovalQueue.tsx`; iPhone review and approval only |
| Cards: change request to AI, re-check with "before the change", warnings, presets, batch "Send requests" | — | N | web | `ApprovalQueue.tsx`, `concept-cards.ts`; part of approving |
| Card faces: inline SVG, source citations, mistake working crop + "open the page" | N (browse preview, remote display) | N | web | `CardFace.tsx`, `MistakeWork` |
| Cards badge (due + new) | n (information only) | N | web | `CardsLink.tsx`; one eligibility rule for review, badge, Today and system surfaces |
| Cards: phone as remote | N (display) | N | web | `remote.ts`, `CardRemote.tsx`; the iPad stays a display for the iPhone remote (§11, decision 5), ported natively (9.4) |
| Cards: review proposals via remote | — | N | web | |
| Cards: browse and edit (list, search, filter by notebook/concept/status, edit front/back/source/tags/concept, cloze checks, suspend, delete, undo) | N (9.7) | — | web | `CardsView.tsx` Browse; the iPad is where cards are curated (§11, decision 5) |
| Cards chat, *Make concept cards*, *Check this week's cards* | M | M | web | |
| Card reminders | — | N (exists) | native | 9.5; the iPad doesn't review |
| Daily session (Today) | N (due cards shown as information) | n (folded into Cards and Library) | web | `daily-session.ts`, typed targets (3.6) |
| Resume across devices | N | N | web | `study-session.ts` |
| Phone capture (photo, voice note) | — | N | web | `phone-capture.ts`, `PhoneCapture.tsx` |
| Device settings (pen, gestures, prompts, circles, lasso, cards per day, reminders, appearance) | N | n (account, reminders, cards, capture) | web | `device-settings.ts` backup per kind. With the web view gone only the iPad can edit iPad settings; 12.4 updates the philosophy's "settings edited elsewhere", and the Mac's Settings can also edit `device.ipad`. |
| Account settings (models, sub-agents, tokens, sync timing, Canvas) | M | M | web | |
| Sync status: held/quarantined edits guidance, retry countdown, Sync now, Re-download everything (`resetCursor`), device id, server and Lectern bridge status | N | N | web+native | `SyncBadge.tsx`, `SettingsView.tsx`; full overlay stays Mac |
| Widget, share extension, notifications | N | N | native | Free team (D12): nothing essential depends on App Groups; files also arrive through document types |
| Lock Screen / Control Center capture button | — | N | — | `ControlWidget` → `padsync://capture` |
| Signed-in devices, revoke | M | M | — | Mac Settings (2.3) |

Mac-only items not in this table are listed in §2.3.

## 6. Rendering page content (D1–D4)

The hardest part, because **ink never moves**: printed content must sit in the same place under the
user's handwriting on every device, down to the line, not just the block. Today the iPad draws a
WebKit bitmap of the same React components the Mac uses, which gives that for free (but is a still
image, blurs above 100% zoom, and costs ~130 MB per tall section at 2×).

### 6.1 Two renderers, two rules

- **Flow renderer** (`PadRender`, early): card faces, the reply viewer, Today, Material panel text.
  Nothing is written on these, so they need only semantic fidelity (Markdown dialect, maths, code),
  not geometric parity. Ships with the cards track (Phase 9) and the reply viewer (Phase 8).
- **Page renderer** (late, Phase 4): printed section content under ink. Held to the rule below.

### 6.2 The page rule: one canonical layout per content revision

A **layout revision** identifies: content hash, style/font versions, page and column widths, section
header/index inputs, resolved assets and the interaction baseline (which reveals are open). For each
revision with ink on it, every client draws the **same geometry**: either its own native layout,
when that layout passes the line-geometry gate for that revision, or the **canonical artifact**
(vector PDF + geometry + semantic action layer) made by the client that first laid it out (the Mac
for web/bridge content, the iPad for iPad-imported EPUB/PDF). Rules:

- Keyed by content hash, not entity HLC, so writing layout metadata never invalidates itself or races
  an edit. Applied in a local transaction, never restamping stale content (4.2).
- Renderer, font or style updates never silently reflow annotated content: the old revision stays
  drawable until the user accepts a re-layout.
- Covers legacy ink, history/restore, reimports, pipeline refreshes and offline iPad imports.
- Never squeeze, stretch or clip native prose into a pinned height to manufacture parity.
- Block-top/height pinning is kept only as a **diagnostic**: the iPad logs where its layout differs,
  a free real-world parity monitor.

### 6.3 The parity gate (for native page layout)

Measured per layout revision, not per block type (one `markdown` value can pass while another
fails). Records page-local fractional x/y/w/h, **text line ranges and baselines** (DOM Range),
maths/image/table-cell bounds, tap regions, content height, snapshot height and final section height,
normalised to 1376 section units; roots are instrumented without layout-changing wrappers; fonts and
decoded images awaited; assets content-addressed; OS/browser/font/style versions pinned. Compared
against **the engine the Mac actually uses** (Safari/WebKit, not only Playwright Chromium), and
today's WKWebView-vs-Mac drift is recorded first as the baseline tolerance. Provisional limits: ±1
unit per target, ±2 total, **identical line-break ranges**, no missing glyphs, overlap or clipping.
Reviewed raster overlays alongside (raw pixel identity is inappropriate with antialiasing).

### 6.4 HTML pages (D2)

- Drawn from the Mac-rendered canonical artifact: the sanitised, scoped in-app `HtmlColumn` at its
  real width, tiled for long sections, with exact placement. The Mac uses the same geometry in
  annotated mode (it checks its live layout against the artifact and draws the artifact on mismatch).
- Semantic text, accessibility, source/clip/origin actions and **separately rendered hidden answers**
  travel with the artifact; a flat PDF of the collapsed page would lose study content.
- Long term (4.7): the pipeline emits a **versioned semantic tree** (source quotation, authored claim
  with all source ids, problem/solution with origin, disclosure, column group, heading/frame,
  figure/caption, concept diagram, citation/clip action) from the same deterministic traversal, and
  derives HTML, AI text and native semantics from it. Today's `SectionData.blocks` can't hold these
  nodes (no `details`, columns, provenance or clips) and loose import schemas strip unknown keys.
- Arbitrary imported HTML keeps its artifact forever.

### 6.5 Reveals and folds (decided: fixed geometry, web fixed too)

The web **reflows** today: `toggleDisclosure` sets `details.open`; recall inserts Markdown; glossary,
steps and cloze replace blanks with text of a different size (`StudyBlocks.tsx`). Only the section
`SolutionReveal` is a floating card that keeps geometry. Recommendation: **keep annotation geometry
fixed on both clients**: answers, reasons, definitions and source folds open in overlays (like
`SolutionReveal`) or reserve their full space; initially-open worked examples are specified
separately. **Decided (§11, decision 3):** both clients keep geometry fixed, and the web's reflowing
reveals are fixed first (step 4.0), so the Mac and the iPad behave the same and ink stays put on both. Pencil writes, finger activates. Existing annotated pages keep their previous base
revision when the reveal policy changes. Tested with ink above, inside and below a reveal, after
reopen and on the other device.

### 6.6 Fonts, code and maths details

- `Renderer/fonts` holds only KaTeX WOFF2 files. Prose uses system sans, book prose
  Iowan/Palatino/Georgia, code system monospace (`globals.css`). 4.1 inventories resolved fonts,
  weights, fallbacks, ligatures, kerning, tabs and line endings; portable fonts mean a coordinated new
  layout revision on both clients.
- Code: the web uses highlight.js with auto-detection for missing or unknown languages and bold/italic
  theme spans; standalone and fenced code differ in padding. Initially **sync highlight token runs from
  the existing highlighter** (or accept reduced colour while keeping geometry); never wrap code that
  clips or scrolls on the web.

## 7. Phases and steps

### 7.0 Order: two tracks, renderer last

Phases are numbered by topic, not run in number order:

1. **Phase 0** (decisions, baselines, fixtures, spikes 0.8/0.9, incl. 5.0 test tooling) → **Phase 1**
   → **Phase 2** → **5.1–5.3** (design system, shell, routes) and the **8.6 collectors**.
2. Then two tracks in parallel:
   - **Track A, the pocket (fast):** Swift ports for cards (3.3–3.5, 3.6) → flow renderer → Phase 9
     (cards) → Phase 10 (iPhone shell, capture, Today). Card review has no ink, so no parity problem,
     and it's the iPhone's reason to exist.
   - **Track B, the desk:** Phase 6 (library, books, Recently deleted) → Phase 11 (settings) → 9.7
     (card browse/edit) and 9.4's iPad display → editor gaps that don't need the page renderer (7.2–7.11
     except 7.1). 4.0 (web reveals) can ship at any point on the Mac.
   - Cross-track: 6.5 waits for 3.6; 9.2's source citations reuse 7.3's viewer (or ship without
     citations until 7.3).
   - **Milestone: every web screen is native.** `WebScreen.swift` is retired here (after the 1.6
     migration has run for those screens); printed sections still use the proven `BlockRenderer`.
3. **Phase 8** (AI: bundle ports 3.1/3.2, compositor 4.8, reply viewer) — bundle logic is ported
   last because it changes most (D11).
4. **Phase 4** (page renderer, artifacts) + **7.1** (interactive printed content).
5. **Phase 13** (release sign-off with the fallback still in the build; most checks already ran per
   phase) → **Phase 12** (removal, then a repeat of 12.1 and the 13.3 matrix on the removal build).

Rough effort is in §10.1; Phase 4 is the largest single block and the reason it isn't on the critical
path to the native screens.

Each step lists **Deliver**, **Verify** and **Done when**. A step is complete only when its
verification passes and the app is shippable. Steps within a phase can run in parallel where noted.

### Phase 0 — Decisions, baselines, fixtures

0.1 **Record the signed decisions** (§11: D2, D5–D12, §6.5, the matrix as revised) in the work-order
queue. D1, D3 and D4 are signed after the 0.9 spike. Done when the queue cites them.

0.2 **Baselines.** Measure today's app: cold launch to library, library → notebook open, notebook →
first ink, memory on a 300-page notebook, sync catch-up on a fresh device, card review latency
(swipe → next card), cold and warm time to first card question, capture time to shutter,
cold-to-first-ink on a cached pack, offline launch, the current renderer's cost (0.9), using
`Debug/WorkloadProfiler`, `LatencyProbe`, `scripts/profile-ipad.mjs` and Instruments, each with its
conditions recorded (build, OS, device, refresh rate, fixture, cache and sign-in state, sample count,
statistic). Done when the numbers are in `docs/native-app-plan-baselines.md`; every later phase must
not regress them and should beat the web-view ones.

0.3 **Golden fixture exporter.** A script (`scripts/export-golden.ts`) that runs the TypeScript
implementations on fixture inputs and writes JSON goldens to `ios/Packages/*/Tests/Golden/`:
bundles (`buildBundle` for each scope and option combination, hints, reading, spans), `studyFile`,
FSRS schedules (sequences of ratings at fixed times), card queues, card checks, daily sessions,
library sort/search, folder deletion moves, lastEdited, chat hand-off selection, phone-capture
placement, layer views. Done when CI regenerates and diffs them (a TS change that alters output fails
until goldens are updated). Mechanics:
  - Driven through a dedicated **Vitest** export entry (it supplies the `@/` alias and
    `fake-indexeddb`; `daily-session.ts` uses Dexie), with controlled timestamps, zone,
    calendar/locale, ids and randomness. Canvas, PDF and renderer acquisition stay in separate
    browser/simulator gates; bundle logic gets fixed rasters.
  - Committed, versioned inputs and outputs with a manifest of cases and producer versions; Swift
    reads them as `Bundle.module` resources. Missing, empty, unreferenced or stale cases fail.
  - Two lanes: Linux `npm run check:golden` regenerates into a temp tree and byte-compares (fails on
    additions, deletions, changes); macOS `swift test --package-path ios/Packages/<pkg>` consumes the
    same files with no Node. `npm run golden:update` is an explicit developer action. Proven with a
    deliberately stale TS PR and a deliberately stale Swift PR. One family passes end to end in the
    first work order.
  - **Determinism envelope** written down and fixtured: fixed clock and explicit timezone (`study-file.ts`
    uses `toDateString()`, which is timezone dependent; change TS to a stable format first or pass the
    zone explicitly), JS-compatible missing/null fields, key order/indentation/escaping, UTF-16 sizing
    and the 32-bit hash in `context.ts`, NFKD slugging, rounding; boundary timestamps and non-ASCII.
  - **HTML inputs need a DOM**: `context.ts` → `htmlText` (`html-page.ts`) uses `document`, sanitising
    and `[data-math]`. HTML goldens are generated in a real browser (Playwright), not Node.
  - **Final bundle limits**: fixtures at the byte/file thresholds after hints, `study.md`, focus and
    voice attachments are appended (today `hints.ts` appends without a cap and counts differently from
    the base builder). Fix TS first, regenerate, then port.
  - Bundle text and file order are byte-identical **for the same frozen raster inputs**; real raster
    parity is checked by pixels, geometry and content inclusion (PNG encoders differ).

0.4 **Section corpus export** for the parity gate (§6.3): real long course, book and annotated
sections (with consent), all 14 block types, every reveal state, long wrap-boundary prose, mixed
inline maths, nested lists/tables, both margin sides, broken images, EPUB typography and real
Overview/Reference pipeline pages. (`tests/fixtures/corpus` tests conversion, not parity, and its
generated examples are handwritten.) Done when the corpus manifest covers all 14 block types × reveal
states and the 0.9 spike consumes it.

0.5 **Legacy storage inventory.** List every piece of state the web view holds on the device today,
where it lives and what must happen to it (§7.12 table). Done when each Dexie table, meta key prefix,
localStorage key and App Group directory has a written disposition.

0.6 **Contract corpus.** Extend 0.3 with fixtures shared by TS, Swift and the Worker: valid and
malformed HLCs, tombstones, unknown nested fields and variants, equal-stamp correction, UTF-8 byte
budgets, quarantined rows, deferred winners, partial batches, snapshot priority→full, generation reset,
writes during acknowledgments. Bundle files compare byte for byte; entity JSON compares semantically
(key order and number formatting are not promised by `JSONSerialization`). Done when TS, Swift and
Worker tests all read the corpus in CI.

0.7 **Compatibility manifests.** Every wire or format change in this plan (1.4 `phone`, 2.1 native
auth, 3.3 device-setting keys and the new-card budget, 4.2 layout revisions, 4.3 canonical artifacts,
4.7 semantic tree, 8.6 ask-job `clientRequestId`) gets a manifest: producer
and consumer files, old and new shapes accepted, deployment order (Worker first, then tolerant readers, then producers), invalidation
and rollback limits. Done when each listed change has a manifest reviewed in its work order.

0.8 **Platform spike** (half a day). Install the current build on a physical iPad and iPhone with the
real free-team `DEVELOPMENT_TEAM` (D12): record whether App Groups actually provision for the app, widget
and share extension, how the 3-app limit counts extensions, and that a document-types "Open in padSync"
route receives a PDF and an EPUB with no App Group. Then a minimal SwiftPM package wired through `xcodegen` with
`swift-tools-version: 6.0`, GRDB 7: `swift test` on macOS and `xcodebuild test` both pass.
Then `ASWebAuthenticationSession` + PKCE end to end against a local Worker stub, through to a socket
ticket.

0.9 **Renderer spike** (2–3 days; decides D1–D4). Measure today's renderer (time to first printed
page, per-section render time, WebContent memory on a 300-page notebook) and today's WKWebView-vs-Mac
drift. Run every LaTeX expression in the corpus through a pinned SwiftMath (failures and dimensions
recorded, colour macros, TSAN off-main). Prototype five representative sections (prose + inline maths,
display maths, callout, code, a study block) in TextKit 2 and measure them with §6.3. Prototype a
Mac-made vector artifact of one HTML page drawn on iPad. **Smoothness is part of the decision**: for the
artifact path and the native-layout prototype, record hitches, frame times and memory while scrolling,
pinch-zooming 25–300% and writing over the content, against Goal 4's budgets; an option that misses
them is out. Done when D1, D3 and D4 are signed with numbers.

### Phase 1 — Core packages

1.1 **Create `ios/Packages`** and move existing Store/Sync code into `PadModel` and `PadData` (§3.2)
without behaviour change. The current code isn't extractable as is, so in order:
  - (a) Public/package access and module names distinct from the `PadSync` app target.
  - (b) Foundation-only model, HLC and JSON into `PadModel`; GRDB conformances (`Entity` today mixes
    both, `Records.swift`) into `PadData`. `Entity.wire: [String: Any]` becomes `Sendable` DTOs.
  - (c) Inject a `Sendable` HTTP transport and socket-ticket provider from the app's composition root;
    no package depends on `Server` (which imports WebKit).
  - (d) Move `RemoteHistory` fetching to the API client in `PadData` (or inject it); replace
    `TestFaults` access in `AppDatabase` with a package-owned injectable failure hook.
  - (e) Keep the Application Support `padsync.sqlite` path, migration identifiers v1–v6, PDF paths and
    App Group identity. A checked-in SQLite fixture from the current build is upgraded in place and
        entities, dirty flags, events, revisions, outbox, device id and cursor must survive.
  - (f) Split `PDFStore` (it imports UIKit and PDFKit): file paths, download/verify and cache policy
    go to `PadData`; rendering and outlines stay in the app target (or `PadRender`).
Verify: package tests on macOS and app/extension tests on iOS at each sub-step; all existing
`PadSyncTests`; three-store harness (`npm run check:native-harness`). Parallel: none (foundation).

1.2 **Typed accessors for every kind** (all 11 current kinds), every nested structure (blocks,
source/course provenance, card pending changes and FSRS state, notebook reading/layers/doc/paper,
section migration/orphan/layout data, audio/image fields) and every presence variant (`chatfocus-`,
`chatping-`, `session-`; note `deviceKind: "chat"`/`"session"` are semantic discriminators, not device
roles). The canonical raw JSON stays the stored form; typed accessors read it and typed patches edit
it, so absent vs explicit `null` and unknown fields (nested, inside arrays) survive. Unknown enum,
block and presence values are kept opaquely. A row never has to decode for the UI to be stored and
forwarded; an unsupported envelope kind is either stored opaquely or fails the whole apply without
advancing the cursor (today `compactMap` silently skips it).
Verify: goldens that **edit one known field** and compare every other field; a malformed row in a
batch on all three receive paths (HTTP pull, socket rows, snapshot).

1.3 **Concurrency and sync lifecycle contract.** Swift 6 is already enabled in `project.yml`; this
step is the isolation refactor after 1.1. Separate the UI's `@MainActor` observable status from an
isolated sync coordinator; pass `Sendable` DTOs instead of `[String: Any]` and UI callbacks. Preserve
exactly one push loop, ordered socket-row processing (today an `AsyncStream`) and atomic
acknowledge+apply+cursor transactions; no suspension points inside a GRDB transaction; keep GRDB's own
serialisation rather than wrapping it in an actor. Add a **session/store epoch** checked before send,
after every network wait and before apply; logout or store replacement cancels and awaits old work,
including queued socket frames and background flush.
Verify: edits during an in-flight batch, socket+HTTP overlap, logout during prepare/send/apply,
background timeout, rapid restart; no stale epoch can send under a new login or write to a replacement
store. Deferred winners, equal-HLC server correction, quarantine, generation resets and interrupted
priority snapshots are covered by contract fixtures (0.6). TSAN run of sync tests.

1.4 **Add `phone` device kind (D7).** The real rejection point is `/api/prefs` (whitelist and
timestamp merge cover only `ipad`/`desktop`, `worker/src/api/account.ts`). Order: Worker accepts
`device.phone` **and merges it by per-key timestamps** → web readers/writers (`deviceKind()` returns
`desktop` for iPhone today) → native identity. Inventory each consumer separately: follow, view
frames, capture target selection (deliberately `ipad`/`desktop` only), chatfocus/chatping,
study-session fallback, reminders, settings, diagnostics. Before any native defaults are saved, this
iPhone's existing local settings (with their timestamps) migrate into `device.phone`, then merge with
the server copy; never copy desktop settings to phone or overwrite `device.ipad`.
Verify: old web + new iOS and new web + old iOS against the new Worker; simultaneous settings edits;
iPhone reader activity can't take over "follow iPad"; two signed-in devices on a local Worker.

1.5 **Sync debug data model** natively (requests, events, averages) for a compact native status sheet.
Verify: unit tests of averages and rollover; the sheet shows a forced quarantine.

1.6 **Legacy migration coordinator** (procedure in §7.12). Must ship **before the first native route
writes data (5.2) and before any web screen is retired (6.6, 10.6)**, and stays in every build that
supports a direct upgrade from a hybrid build. Includes the recovery-only WebKit reader (in the app
target, not `PadData`; no UI) that runs the bundled extractor at the original origin.
Verify: the §7.12 step 10 matrix.

### Phase 2 — Native sign-in and account

2.1 **Worker: native auth** (protocol and endpoint list in §7.13).
  - New `GET /api/auth/native/start`, extended GitHub callback, `POST /api/auth/native/exchange`,
    `GET /api/auth/native/sessions`, `POST /api/auth/native/revoke`. Browser `/api/auth/github`
    unchanged.
  - **Caller parsing** in `worker/src/api/router.ts`: exactly one native transport,
    `Authorization: Session-Token <opaque>`. Browser cookie, `Bearer psd_…` (bridge), `Session …`
    (two-minute admin tokens, `worker/src/auth.ts`), sync tickets and bridge tickets stay distinct.
    Unknown or invalid Authorization never falls back to a cookie; native-session-plus-cookie is
    rejected. A native session maps to the existing session caller (with transport and session id),
    so session handlers and `/api/status` keep working; bridge and admin routes refuse it.
  - **Storage**: Durable Object tables (hash-only) for OAuth transactions, exchange grants and native
    sessions; cleanup and rate limits.
  - **Sockets**: `/api/sync/ticket` carries the session id and expires no later than the session
    (max two minutes); `/ws` admission re-checks the session; session id kept in hibernation-safe
    socket metadata; revoke and expiry close that session's sockets.
  - **Logout**: native uses revoke; cookie logout gains an Origin check (today `auth: none` bypasses
    CSRF).
  - **Honest capability lifetimes**: signed PDF URLs (5 min download / 1 h upload) and Lectern
    tickets already issued stay valid until expiry; revocation stops new ones. Say so in UI/docs.
  - Tests: caller matrix on required/optional routes, `/api/bridge/*`, `/admin/*`, PDF import and
    sockets; intercepted code, mismatched verifier/state, expired/replayed code, simultaneous
    redemption, redirect tampering, wrong GitHub login, overlapping browser/native sign-ins,
    revoke-while-connected, expired-ticket reconnect.

2.2 **iOS sign-in** with `ASWebAuthenticationSession`, PKCE and app `state`. Keychain item keyed by
server and login, `ThisDeviceOnly` (`AfterFirstUnlock` only if background work needs it), no iCloud
sync; shared access group for extensions only if the signing team supports it.
**Hybrid credential strategy** during the strangler period: the existing web login keeps working for
remaining web-view screens (a native sign-in does not sign in the WKWebView, and tokens are never
injected through page JS or URLs); if a fallback screen needs it, a tightly scoped same-origin cookie
bootstrap. Switch native requests atomically: keep the old cookie until `/api/status` and a socket
ticket succeed with the new session, then stop sending legacy cookies natively.
On 401, pause retries until re-auth; queued asks are **not** marked failed because a credential
expired (today `AskOutbox.swift` does). Sign-out (online) revokes, then clears Keychain, the legacy
cookie, both sync engines and both outboxes; offline sign-out records that revocation is unconfirmed.
Local stores, migration receipts and outboxes are tagged with deployment and validated owner; if the
owner can't be established offline, data stays local and upload waits rather than attaching to a new
account. Migrate: if a web-view cookie exists on first launch, keep using it until native sign-in
completes. A Keychain session found with an empty store (it survives uninstall) is treated as a fresh
sign-in: first sync, nothing uploaded. Test hooks: `TestControlServer.setSession` and
`PADSYNC_TEST_SESSION` write a native session to the Keychain; the fault proxy's cookie injection is
off for the native lane.

2.3 **Account screen**: signed-in login, sync status, sign out, "Local only" mode explanation. The
Mac's Settings gains a **signed-in devices** list with revoke (lost iPad/iPhone).

2.4 **API client transport rules** (`PadData`): credentials attached only to the exact configured HTTPS origin;
cookie storage off for native-session requests; cross-origin redirects rejected; secrets redacted in
errors and diagnostics; a separate credential-free session for signed PDF URLs, remote assets and
Lectern (which gets its own ticket). HTTP/local allowances Debug-only. Replaces `Server.url`
resolving arbitrary strings and `ChatClient` using `URLSession.shared`.

Verify: staging check (`scripts/staging-check.mjs`) extended with native exchange and a real
`ASWebAuthenticationSession` smoke; revoke/expiry handling; offline launch with an expired session
keeps local data usable; `npm run check:native-harness` green on the native-session lane; two
signed-in devices on a local Worker: sign-in, revoke while connected (socket closes), expired-ticket
reconnect, Keychain relaunch, a legacy-cookie install upgrading into native sign-in.

### Phase 3 — Shared logic ports (parallelisable)

Each step: port + goldens + manifest entry + differential fuzzing + unit tests; no UI. Run in D11's
churn order, not number order: 3.7, 3.9, 3.10, 3.11, 3.12, 3.5 first; 3.3, 3.4, 3.6 with Track A;
3.8 with Phase 6; 3.1, 3.1a, 3.2 last (Phase 8).

3.1 **Bundle builder** (`context.ts`, `blocks.ts` text form, `section-span.ts`, `reading.ts`,
`hints.ts`) → `PadModel` `BundleBuilder`. Byte-identical README/notebook.md/notebook.json for frozen
inputs. Replaces `padsyncBundle`. Reading goldens include the spoiler line advancing to the open
section (`reading.ts`), not only persisted `reached`.
  - **HTML-to-AI-text contract**, versioned and independent of rendering: either port the
    parser/sanitiser with browser-generated fixtures, or have import/pipeline store the exact AI text
    (and migrate existing HTML pages while the web renderer still exists). One authoritative AI text
    per page, so the semantic tree (4.7) doesn't duplicate content in `notebook.md`. Keep `html.concept` until study,
    citation and record lookups use its replacement.

3.1a **Native bundle-input gathering** (port of `ask-bundle.ts`): notebook order/title and every
section field; live notes sorted by y; section/child HLCs including deletions; active/faint layers;
PDF bytes, geometry and text; pasted images; textbox bounds; viewport slices and zoom; selected
text/lasso box; reading data; frozen time; raster sizes and failures. Data is frozen while async
renders run; the preview is invalidated on relevant changes and exactly the previewed files are sent.
3.2 **Study file** (`study-file.ts`) → replaces `padsyncStudy`.
3.3 **FSRS + queue + session** (`cards.ts`, `useReview.ts`, `format.ts`) per D6.
  - Gate: explicit clock/retention/state/rating; all four preview and committed outcomes from one
    timestamp; persisted rows and partial/unsupported fixtures; seeded differential replay across
    new/learning/review/relearning with early/late reviews, sub-day gaps, lapses, same-time reviews,
    retention changes, rounding/cap boundaries, DST and time zones; **alternating Swift → TS → Swift
    reviews of one row**. Exact epoch ms, counters, states, steps, queue order; any float tolerance
    explicit.
  - **Atomic answers**: cardstate + event + session checkpoint in one GRDB transaction with a stable
    action id; the displayed prompt and expected cardstate revision are validated inside the write
    (stale row → refresh, keep progress). Undo is validated against the revision it created, restores
    the previous state or tombstones a first review, is logged, and updates the checkpoint atomically.
    Same for approve and approve-undo. Two offline devices grading one prompt keep both events; HLC
    picks the schedule; progress and undo eligibility reconcile visibly.
  - **One new-card budget across notebooks** per device per local day, deck filter applied before
    picking fresh prompts (a deliberate change from today's per-deck web allowance, made in TS too).
    Stable ties, local Gregorian day, DST/travel, deleted/orphan state rows, malformed cloze; the
    reminder's cloze count fixed (it counts openers today). `retention` and `newPerDay` added to the
    device-settings allowlist (they aren't in `device-setting-keys.ts` today).
3.4 **Card checks + approval queue logic** (`cardChecks`, `buildQueue`, `concept-cards.ts` apply).
3.5 **Remote protocol** (`remote.ts`): `probe/here/find/offer/act/end`; six stages (question, answer,
proposal, approve, finish, done); allowlisted actions incl. reveal, Again/Good, Undo, approve/exclude,
proposal Back, explicit final **Apply**, caught-up; labels/tones from the offer, field limits,
display/token binding, top-view-only acceptance. Timings kept (3 s probes, 7 s nearby expiry, 1 s
find, 3.5 s display expiry). Never queue actions for replay; consume the token before dispatch and
expect a fresh offer only after the write commits or fails. New ack fields optional. The Swift socket
has `sendFrame` but no cards receive dispatch yet.
3.6 **Daily session** (`daily-session.ts`, which reads Dexie and the local calendar today),
**resume** (`study-session.ts`), **follow-ups**. Activities become **typed targets** with a per-device
route adapter (5.3), so a web Sources route is never a dead end on iOS: exam prep opens an existing
paper or course notebook; Mac-only work shows a Mac action.
3.7 **Library logic** (`library.ts`, `store.ts` folder moves, lastEdited, counts via indexes).
3.8 **Import**: PDF (`pdf.ts` metadata, page sizes, text extraction via PDFKit, SHA-256 of original
bytes, each with fixtures). Upload uses the existing binary protocol (no new endpoint):
`POST /api/pdfs {action:create, notebookId, name, size, pageCount, sha256}` → sequential raw-byte PUTs
to the returned signed **Worker** part URLs (1-based, 8 MiB parts; 100 MiB/2,000-page cap) →
`{action:complete, id}`; abort on cancel; reconcile after ambiguous completion; handle 1 h URL expiry
and 409 finalize/abort races. There's no part-status or URL-refresh endpoint, so interrupted uploads
**restart** unless resumability is promised (then add those endpoints). Downloads check signature,
size and hash and renew the 5-minute URL. This is distinct from job attachments (`uploads.ts`, base64
JSON chunks, 0-based). EPUB (`epub.ts`, `zip.ts`: spine, nav/NCX, XHTML→Markdown, DRM refusal, chunking,
covers).
3.9 **Phone capture** placement (`phone-capture.ts`), **offline ask** (`offline-ask.ts`, exists), **chat
hand-off** (`chat-handoff.ts`, exists — align with goldens).
3.10 **Device settings backup** (`device-settings.ts`): per-key timestamps, merge, server copy per
device kind.
3.11 **Pack reader**: extend the existing Swift parser (`Contents.swift`, which drops references and
pack filename identity) with the v1 attachment, reference validation and resolution, cross-pack
resolution by original pack/document identity (chooser when ambiguous) and reverse lookups. Fixtures:
absent attachment, malformed refs, duplicate imports, renamed notebooks, companion imported later.
3.12 **Exam state machine** (`exam-clock.ts`, `exams.ts`): start (incl. remotely started), shared
start time, expire (`expireIfDue`), submit (persisted with its working before acknowledging), graded;
**one policy function** every answer/AI entry point calls (7.4).

### Phase 4 — Page renderer and canonical artifacts (D1–D4; runs late, see §7.0)

Until this phase the editor keeps today's `BlockRenderer`. It's independent of `WebScreen.swift`, so
every web *screen* can be gone before this phase starts.

4.0 **Web: reveals keep geometry** (§6.5, can ship any time after 0.4, before 4.2). On the Mac web app,
answers, reasons, definitions, recall answers, cloze blanks and source folds open as overlays (like
`SolutionReveal`) or in space reserved for them, instead of reflowing the page (`StudyBlocks.tsx`,
`toggleDisclosure` in `html-page.ts`/`page-taps.ts`). Pages that already have ink keep their current
base layout until the user accepts the change. Verify: ink above, inside and below each reveal stays
attached after opening, closing, reloading and on the other device; the bundled iOS renderer picks up
the same behaviour.

4.1 Layout spec + font inventory (§6.6). Done when every resolved font and version in the 0.4 corpus
is listed.
4.2 **Layout revisions** (§6.2), before any renderer slice: content hash,
renderer/font/layout version, fixed width, stable block identity, geometry, invalidation; readers and
fallbacks ship before producers (0.7); applied only if the section still matches the measured content,
in a local transaction, never restamping; covers bridge pages, imports, AI edits
(`applyNotebookChanges`), native edits, old clients carrying a stale `layout`.
4.3 **Canonical artifacts**: Mac producer (vector, tiled, `HtmlColumn` at real width), iPad producer
for iPad imports, blob transport and cache, artifact metadata, Swift drawing with `CATiledLayer`-style
tiles (bounded memory, sharp at every zoom). Backfill existing annotated sections before switching
them. **Web client**: in annotated mode it compares its live `HtmlColumn`/section layout with the
artifact's geometry and draws the artifact on mismatch. Verify with a signed-in Mac↔iPad HTML section
with ink.
4.4 Semantic action layer: tap regions, text runs (search, AI), folds/reveals per §6.5, citations,
clip ▶, "Work on it on its sheet".
4.5 Native page layout, progressively, per layout revision that passes §6.3 (starts once 4.6's gate
runs on the 0.4 corpus; each slice's flag waits for it): spaces and dividers →
images → code → prompt/checkpoint → markdown/callout/rewrite → steps/glossary/cloze/recall →
concept map → section header, margins, book prose. Maths per D3, Markdown per D4.
4.6 Parity gate in CI on a macOS runner **and** the iOS simulator (macOS TextKit doesn't certify
iPadOS UIKit).
4.7 Pipeline **semantic tree** (§6.4), HTML and AI text derived from it; backfill from cached
pipeline inputs where available.
4.8 **AI raster compositor** (port of `export.ts` and the render half of `ask-bundle.ts`), required
before 8.1: printed content + PDF background + wrapped text boxes + pasted images + shown handwriting
layers, blank answer space cropped, comparison layers faded; full-page, offscreen, viewport, selection
(+24-unit margin) and whole-section tiled-hint paths; the 16,384-px side cap with lasso coordinates
mapped to the real bitmap width; the same omit rules (an omitted note or image must never be sent).
Until the page renderer lands it composites today's `BlockRenderer` output. Tests: hidden layers,
erased ink, offscreen pages, tall pages, PDFs, zoomed crops, omitted items.
4.9 `PadRender` tile and artifact caches: `totalCostLimit`, byte-accurate costs, purge on memory
warning, budgets scaled by `os_proc_available_memory()`.

Verify: the native harness checks line-target geometry; `npm run check:devices` with two signed-in
devices on a local Worker explicitly exercising the native renderer (the device scripts often use the
web touch editor as the iPad): annotations stay attached across reveal, reload, history, sync, offline
reopen, layout updates, source deletion and pipeline refresh; memory/time per page ≤ today's.
Removing WebKit (12.2) requires a Swift-only path for **every** existing page and offline import,
including unsupported maths and arbitrary HTML.

### Phase 5 — Design system, shell, routes

5.0 **Test tooling first** (runs in Phase 0 alongside 0.3; numbered here with the shell): a `PadSyncUITests` XCUITest target with one launch/routing
smoke per idiom; macOS CI proven end to end (Node, both lockfiles, Chromium, iOS runtime, XcodeGen,
ad-hoc-signed Debug build reused via `APP`, simulators chosen by UDID); path filters that also catch
TS-only, Worker-only, fixture-only and harness-only changes (verified with sample PRs); xcresults,
screenshots, redacted proxy traces kept as artifacts. The harness picks an iPad and an iPhone UDID
independently, each with its own proxy and container, and can **install in place without
uninstalling** (needed for 7.12's upgrade tests).
5.1 **`PadUI`**: tokens matching the web's (brand blues, slate scale, dark mode), typography, spacing,
components (list rows, cards, sheets, toasts, banners, empty/offline/error/loading states, progress),
haptics, accessibility (Dynamic Type where it doesn't affect page layout, VoiceOver, Reduce Motion).
Liquid Glass chrome where it fits. Verify: snapshot tests in light/dark and at Dynamic Type sizes;
VoiceOver labels.
5.2 **Shell per idiom** (§3.3) behind a default-off `nativeShell` flag, with a **route-to-owner map**
(native or web fallback) and explicit store/sync ownership for hybrid routes (web actions that still
need Dexie, refresh when switching back). First slice: library → existing editor → back. Carries
`SigningExpiry`, `StorageErrorBanner` + retry, and background flush. Cold launch must work without
mounting `WebScreen` (today the root always mounts it), including fresh-store first sync with no
notebook open and local-only launch. **Existing caches capped** here, not in Phase 4: `BlockRenderer`'s
uncapped `NSCache` and `PDFStore` get `totalCostLimit`, byte costs and memory-warning purges.
5.3 **One route** for library, Contents, search, widget, notifications, citations, Today, hand-off and
App Shortcuts: notebook id + optional section id and offset or source region + a return location for
temporary visits. Explicit targets win over the saved position, **including when that notebook is
already open** (today's route skips a same-id reopen). Missing, deleted or still-syncing targets keep
the local bookmark. `padsync://` custom scheme; `NSUserActivity` Handoff to the Mac; no Universal Links
(free team, D12). Files opened through the app's document types arrive here too. `onOpenURL` ignores `padsync://auth`.

Verify: UI tests with the flag on and off on both idioms; signed-in sync while on the library;
fallback round trips; widget/notification/share each dispatched once; warm and cold deep links.

### Phase 6 — iPad: library, books, import, courses, Today

6.1 Library per §3.3: Continue and Recents, folders, grid/list, sort, one search field for titles and
indexed handwriting (local matches at once, snippets, page destinations; `HandwritingIndex` wired
directly), thumbnails and OCR loaded independently of the editor (`preparingForDisplay`, off main),
**New notebook** (§5 row), folders, multi-select, context menus (rename, move, delete with undo toast;
folder delete moves contents up). Indexed projections (title, folder, archived, lastEdited) so 500
notebooks paint in ≤300 ms. Widget timeline reloads on create/rename/delete.
6.2 Books: shelf, progress (furthest-read shown separately from last position), covers, filter/sort,
Move to Books/notebooks, Mark finished and placement changes with undo, **Read again** resets the
spoiler line and opens at page 1 keeping annotation layers, companion toggle.
6.3 Import: Files picker + drag and drop (PDF, EPUB), choice **Annotate as notebook / Read as book**,
uploaded or local-only, progress visible from the library while the user goes back to writing,
cancel, errors. PDFKit text extraction in an `autoreleasepool` per page, off main; upload per 3.8 via
background `URLSession` or `BGContinuedProcessingTask`. Share inbox drained natively on foreground
(per-file ack after durable save, PS-001), with an import status action if a share arrives mid-writing.
6.4 Courses: course notebooks, **Download for offline** with progress, partial retry by missing file,
what's on this device; read-only job status and completion notice; "manage on your Mac".
6.5 **Today and local Continue** (3.6 adapter): Start/Done/Skip and local-day semantics kept; due cards
are shown as a count to review on the iPhone (the iPad doesn't review, §11 decision 5).
6.6 **Cut over**: auto-reopen of the last notebook is kept; the library is the fallback start. Gate:
durable create/open/resume, shared and local import, book and course availability, recovery, basic
Writing controls (11.1a) and Today.

6.7 **Recently deleted** (new, iOS only; §11 decision 4): a Library screen listing deleted notebooks
and folders (soft-deleted rows, newest first, with deletion date and where they were), **Restore** (writes
the rows back undeleted with fresh stamps, restoring folder placement and the contents moved out by
`deleteFolders`) and an explicit **Delete now** that only hides the item from this list. Retention: 30
days, matching page history. The stored PDF must survive: today the Worker's sweep deletes the R2 object
once a notebook is tombstoned, so a restored PDF notebook would come back without its pages. Change the
sweep to keep PDFs of deleted notebooks for the same 30 days (Worker first, 0.7 manifest), and make the
iPad keep its cached PDF bytes until then. Verify: delete and restore a PDF notebook and a folder with
contents, offline and online, on iPad, with the Mac seeing both; restore after 29 days works, after 31
says the pages are gone.

Verify: UI tests per flow; signed-in check that create/rename/move/delete on iPad reach the Mac;
149-page PDF import within memory budget; share inbox kill-mid-import; folder delete and undo restore
the backing PDF; 0.2 additions (cold-to-first-ink on a cached pack, offline launch, same-notebook
section link, return to a scrolled search, rotation and compact window).

### Phase 7 — iPad: editor completeness

7.4 **Timed papers first** (policy before any new answer surface): open at the saved question; compact
clock from the shared exam state after launch, resume and sync; permitted materials; **Submit**
persisted with its working before acknowledging; grading status, score, revisit links. The 3.12
policy gates solutions, pack answers, gated blocks, hints, lasso and voice asks, dialogue, reply
access and citation jumps from the paper, including read-only material views; queued and in-flight
actions are rechecked on reconnect. 7.1–7.3, 7.5, 7.9 and Phase 8 depend on it.
7.2a **Material**: a context-labelled button on a pack page opens a popover/sheet headed by the
current question; linked material grouped by kind, answers collapsed, material-side preview on
request; on a source page, the questions using it; each reference has an exact Open page or a reason
it's unavailable; offline for cached packs. Previews don't move the iPad's advertised position.
7.2b **Questions only on the canvas**: collapses known non-question runs with labelled expanders,
unmapped pages visible, current question and zoom held, a link into a folded run reveals it and offers
Back to question (across notebooks too); section ids, coordinates and ink untouched. Until it ships,
the Contents filter is labelled "Questions in Contents". Extends `ContentsSheet`/`PDFStore.contents`.
7.3 **Citations** via the shared route: PDF region, slide, section, exact recording time (Lectern
ticket over HTTPS + `AVPlayer`; audio session switches explicitly between `.playback` and
`.playAndRecord`); source label and quote kept with missing/deleted/offline/bridge-asleep reasons; a
temporary viewer with explicit **Open notebook**; one return restores the origin and its scroll.
7.5 Problem sheets: "Work on it on its sheet" targets the existing source page with earlier attempts;
reveal-after-attempt uses the web's committed ink/text rule plus the exam policy; prior-correction
reveal; delayed-check self-record and transfer check (§5 rows).
7.1 Interactive printed content (after Phase 4): reveals per §6.5, accessible finger controls,
zoom-correct hit regions, checkpoint boxes as Pencil marks, Pencil input stays on the canvas.
7.6 Reading: dwell-based `reached` and reading prompts (existing, verified), manual "Set to this
page", companion, convert PDF to book; Ask preview and send obey the same cutoff after jumps.
7.7 **Preserve** native dialogue controls and subtitles; verify on Mac and iPad.
7.8 Phone captures land at the originally chosen destination after a notebook switch; playback is
deliberate; viewport held.
7.9 Hints keep whole-section scope and the lasso focus crop.
7.10 Continue from Mac or iPhone, separate from this iPad's Continue; exact surviving section and
offset; optional lecture and passage restore (reply restore added with 8.2), naming unavailable parts without delaying the
page; session rows kept separate from live following.
7.11 Paper and page size inside a notebook (`PaperDialog`).

Verify: practice paper and timed mock with Pencil; remotely started mock; offline submit and
reconnect; suspension past expiry; an answer or AI action tried from each entry point. Warm/cold pack
cache, mixed-PDF pack with a blank page, missing companion then imported, round trip between two
notebooks at non-default zoom. Physical iPad for Pencil, palm and touch arbitration. Signed-in
Mac↔iPad checks for 7.2–7.10.

### Phase 8 — AI on iOS

8.1 Replace `padsyncBundle`/`padsyncStudy` with Swift (3.1, 3.1a, 3.2, 4.8) and a shared
**finalisation** step: reserve room for `study.md`, `hint.md`, focus and voice attachments; enforce the
Worker's `fileBytes`, unique case-insensitive paths, MIME rules and file count on the completed
bundle; deterministic drop/error rules before the preview; never silently drop a hint's grounding or
send an empty selection. Every send returns a durable **receipt** (request id, notebook/section,
thread/turn when known) from which the exact files sent can be inspected.
8.2 **Reply viewer (D8)**, opened **on request**, never over the Pencil: after a prompt the canvas stays
and a compact status (queued, waiting for bridge, streaming, ready, failed with action) is reachable
from the prompt circle, with **View answer here** in one tap even when the Mac has the chat. Presence
is used only for the "on your Mac" message (a `chatfocus-` row can be 12 h old). The sheet is keyed to
the submitted turn: prompt, streaming answer, model, folded thinking, sub-agent progress, source links,
returned files listed with "Apply on your Mac", proposed changes with "Review on Mac". Closing returns
to the writing position. Mechanics: initial full `GET`, then `sinceRev` + `pollCursor` (`chat-api.ts`:
`turn:outputLength:thinkingLength:outputRev:thinkingRev`); port `mergeTurns` (in `chat-api.ts`) using
`unicodeScalars` offsets (the Worker counts code points); full refetch on missing base or revision
mismatch; reset on thread switch, stale response, reconnect, 404; Swift `Turn` DTO extended (thinking,
revisions, subtasks, results, model/options); polls paused offscreen and nudged by socket hints; no SSE.
**Hint replies** port `splitHintLadder`: grounding and the first rung shown, each next rung behind a
tap, unfinished or malformed `padsync-hints` JSON never shown raw. iPhone gets the minimal form (§5).
8.3 Card change requests ship with the approval UI (9.3) on the devices that have it.
8.4 Voice prompts and the `send: false` prompt editor polished; `SpeechAnalyzer` considered for
on-device transcription.
8.5 Outbox status, retry and cancel, in the **first** reply release.
8.6 **Native structured-job completion**, needed **before the shell launches without `WebScreen` by default (5.2 flag on) and before 6.6, 9.3 and 10.6**, because the hidden web view runs the collectors today (`ClientOnly.tsx`: concept-card, mistake-draft and study-record collectors). Mistake-card drafts (`MistakeCard.swift` saves
a pending card with `drafting.jobId` and relies on the hidden web view's `startMistakeDraftCollector`)
and card revisions are collected natively: fetch results via `GET /api/jobs/:id`, validate JSON,
re-read current rows, keep pending-review and duplicate-application protection, original card
versions, deterministic ids for split cards, explicit approval of revisions. Ask-job creation isn't
idempotent today: add `clientRequestId` or keep these online-only. Outstanding hybrid collector state
is in the 7.12 inventory. Verify: the no-web-client scenario is part of the 6.6 and 10.6 gates.

Verify: bridge-simulated viewer test (replacement revisions, subtasks, hints, returned files,
bridge-offline queue; no paid AI run); emoji, combining marks, ZWJ, equal-ms revisions, out-of-order
responses, a reclaimed turn; hint goldens (partial JSON, fallback paragraphs, empty and >6 steps);
fresh/stale focus row, sleeping bridge, arrival mid-stroke, close/reopen mid-stream, notebook switch
while queued, retry without duplicate turns, citation round trip; mistake draft completed with no web
client open.

### Phase 9 — Cards (iPhone: review and approve; iPad: browse, edit and remote display)

9.1 **Review**: full screen, tap reveals only; in the answer state swipe left Again, right Good (both
announced with intervals); Hard/Easy secondary in an action menu if shipped; VoiceOver custom actions
and optional visible buttons; long cards scroll vertically with horizontal axis locking; links
consume their tap; a cancelled gesture returns to the same card; a second tap, scroll, cancelled
swipe, call, lock or overlay dismissal **never** grades. Commit per 3.3, success feedback after
commit. **Resume** across interruptions: account, deck, goal, committed grades, last activity and a
safe undo checkpoint persisted; a visible card survives passive sync while still eligible; ~30 min
resume window; five-minute goal in active time; summary between questions. iPhone only.
9.2 **Card faces** via the flow renderer: Markdown, maths, cloze (hinted and repeated), bounded inline
SVG or prepared image fallback, source citations (return to the same card and reveal state), mistake
working crop with "open the page". Card-specific content corpus.
9.3 **Approval** (iPhone): one complete candidate; right approves, left excludes with undo, hold or an
accessible action opens preset feedback plus optional dictation/text; skip/defer; warnings, why,
exact source and before/after behind progressive disclosure; re-check opens the earlier version and
feedback; queued/running/re-check/failure states. Batch "Send requests to the AI" and change requests
(8.3). iPhone only; the iPad doesn't approve.
9.4 **Remote** per 3.5 over the native signed-in socket: attached screen shown; searching / waiting /
action pending states; wake lock released on Done, expiry or background; offer invalidated on socket
loss, new display/session, background or account switch; success shown with the next authoritative
state; timeout says the outcome is unknown and re-discovers. **The iPad stays a display** (§11 decision
5): port the display side natively (answer `probe`/`find` with an `offer` from its topmost card view, show
the card large, apply the iPhone's `act` once); proposals stay on the Mac.
9.5 **Reminders**: asked once from a user-initiated setting; one optional daily phone reminder by
default; generic Lock Screen text (exact counts go stale); **Review now** and optional **Remind me
later** actions; reconciled on grade/undo, applied sync, foreground, day/zone/settings change and
sign-out; `BGAppRefreshTask` keeps the badge and reminders current when reviews happen elsewhere;
`NotificationRouter` → native Review route.
9.6 Deck picker (all / one notebook), counts from the shared eligibility rule; distinguishes "still
downloading" from an empty queue (priority snapshot already exists).

9.7 **Browse and edit on the iPad** (§11 decision 5): the cards of one notebook or all, as a list with
search and filters (notebook, concept, status, suspended), a preview through the flow renderer, and an
editor for front, back (cloze syntax checked with `cardChecks` as you type), source quote and citation,
concept and tags; suspend, delete and undo; new card. Edits write the `card` row only (never its
`cardstate` schedules), so editing on the iPad while the iPhone reviews loses nothing. Typing uses the
iPad keyboard or Scribble. Verify: an edit on the iPad during an iPhone review session; a cloze edit
that adds or removes a number keeps the other prompts' schedules; offline edit then sync.

Verify: 3.3 gate; UI tests for gestures; native equivalents of `cards.mjs`, `cards-phone.mjs` and
`cards-phone-deck.mjs` (native iPhone driving the real Mac review/proposal UI: offer/act, current-offer
semantics, once-only application, undo, no-display fallback; exactly-once state/events after offline
cold relaunch; zero unrelated PDF fetches); Mac focus switch, modal takeover, duplicate/stale/dropped
actions, relock, failed save, two displays, Apply after reconnect; kill before/after commit and
commit failure; airplane mode; physical iPhone.

### Phase 10 — iPhone shell

10.1 Cards-first tab bar (§3.3); Today's phone items folded into Cards and Library;
`tabBarMinimizeBehavior` where it helps.
10.2 **Capture**: camera and mic open **immediately**; destination shown as a suggestion from fresh
presence ("last seen" when stale); a capture can be saved unassigned; a chosen target binds at
shutter/record start; media, capture id and target persisted before "saved"; drafts survive a call or
lock; a vanished target keeps the media and asks; sync size bounds and payload compatibility kept;
shares `VoiceRecorder` (FT-009). `NSCameraUsageDescription` added (only the microphone string exists
today). Simulator image-injection path for tests (VisionKit isn't available in the simulator).
Optional **Scan handout** (VisionKit) after a physical whiteboard trial; define multi-page scans.
10.3 Library tab: browse/search, read-only reader, scoped Cards per notebook, offline status, an
iPhone PDF inbox consumer.
10.4 Settings (account, appearance, cards, reminders, capture).
10.5 **System entry points**: App Shortcuts (Review cards, Take a photo, Record a voice note) through
the one route handler; a `ControlWidget` for capture; a small Review widget from a timestamped,
account-scoped App Group snapshot cleared on sign-out, **only if 0.8 shows App Groups provision on
the free team**; otherwise the widget is a plain deep link with no count. Live Activities and lock-screen grading
deferred.
10.6 Cut over the iPhone after every required route (incl. Settings) is native.

Verify: native iPhone → native iPad capture through a local Worker with deterministic photo/audio
injection; iPad page moved after an offline capture; iPhone killed before reconnect; both captures
arrive once at the original section and play on the iPad; two offline captures on one page don't
overlap; old and new audio playback on both receivers; real camera/mic and permission flows on
hardware; cold and warm time-to-first-question and time-to-shutter against 0.2.

### Phase 11 — Settings (both devices)

11.1a **Writing** sheet early (Phase 6): colour/width, rail placement, paper defaults, with a sample.
11.1 Grouped settings: Pencil, paper and in-session controls (**N** iPad); advanced device setup
collapsed (gesture mapping, prompt order, lasso, Pencil double-tap/squeeze, `sectionSpan`, painter);
appearance; cards (retention, new per day); reminders; notifications. Audit existing keys before
cutover. Layout changes apply at a safe interaction boundary; stroke styling stays immutable.
11.2 Backup/restore via `/api/prefs` per device kind, reusing `DeviceSettingsStore`'s cached values,
pending writes, per-key timestamps and `ToolState.extra`, with native auth; restore is explicit.
11.3 "On your Mac" section listing Mac-only settings; the Mac can edit `device.ipad`.
11.4 Diagnostics: sync status (§5 row), copy debug report, Debug-build tools.

Verify: conflicting online/offline iPad and web writes, restore after relaunch, controls after
opening the next notebook; Mac/iPad/iPhone prefs isolation.

### Phase 12 — Cut-over and removal of web code

12.1 **Migration acceptance re-run** (§7.12 step 10) on the release candidate, including direct
upgrades from every supported hybrid build with no intermediate launch, and flag rollback with fresh
native edits.
12.2 Remove `Web/WebScreen.swift`, `PadSync/Renderer/`, `ios/renderer/`,
`scripts/build-ios-renderer.mjs`, `check:ios-renderer` (only once no supported build ships the
bundle), App-Bound Domains config, cookie copying, and web routes/cookies in Debug helpers and
`scripts/apple-integrations.mjs`. `Web/StoreBridge.swift` goes after inbox ownership moves out of it.
The **recovery-only WebKit reader** (1.6) stays until a minimum supported prior build is enforced and
every install has a durable migration receipt.
12.3 Web side: remove or gate `src/lib/native.ts`, `native-store.ts`, `cardsAppStore`, native cover
events, `padsyncNative` checks, **only after supported hybrid builds have retired** (they need the
hosted bridge and routes).
12.4 Docs: developer guide chapters (philosophy's hybrid example and device-role text on settings,
iOS app, web app, sync, testing) and READMEs.

Verify: the app links no WebKit outside the recovery reader (`otool -L` on the main binary and
extensions), no `padsync.render` resources are bundled, `check:native-harness` and `check:devices`
pass, and the 12.1 re-run and the 13.3 matrix pass on this build.

### Phase 13 — Release

Most checks run in the phase that introduces the behaviour; this phase repeats them on the release
candidate with fallback still in the build.
13.1 Accessibility (VoiceOver, Switch Control basics, Dynamic Type outside pages, contrast;
`docs/accessibility-review-checklist.md` for native screens).
13.2 Performance against 0.2 with stated conditions (build, OS, device, refresh rate, fixture, cache
and sign-in state, sample count, statistic); memory < 1 GB on long notebooks; launch < 1 s to library
on iPad Pro M4; `os_proc_available_memory()`-scaled caches.
13.3 Full CI and signed-device matrix; zero unexpected fallback use.
13.4 Physical devices: lock/unlock, airplane, network switch, Pencil, camera/mic, links, widget,
share, notifications, 7-day re-sign without data loss; switching signing team needs a full sync and
reinstall (D12).
13.5 Rollback: flags re-enable web fallback per screen until Phase 12 (which runs after this phase). Document what an archived
hybrid build sees after new GRDB writes and native credentials; after removal, recovery is a forward
fix.

### 7.12 Legacy-store migration (procedure for 0.5, 1.6, 12.1)

The web view's storage is origin-specific (`WebScreen.swift` uses the default persistent website data
store at the configured host; Dexie databases `padsync` and `padsync-guest`). A "drain release" that
users must run before upgrading isn't enough: direct or offline upgrades would strand data. So the
migration is a coordinator that ships early and stays.

**What has to move** (not only dirty rows and unsent events):

| Data | Where it lives | Disposition |
| --- | --- | --- |
| Any entity incl. tombstones, captures | Dexie `entities` (`store.ts` generic writes; `phone-capture.ts`) | Export all, clean rows too, original stamps |
| Card/cardstate + review events | GRDB via bridge v3+; Dexie on older builds | Reconcile; never overwrite newer GRDB reviews |
| Card proposal receipts | Dexie meta `cards.proposal.<jobId>` | Import, or old proposals re-apply |
| Queued asks | Dexie meta `ask-outbox:<id>` | Convert to native `AskOutbox` shape (`body`, `newThread`), same ids |
| PDF bytes | Dexie meta `pdf-bytes:<id>` (Blob) | Stream to native PDF store; check size, signature, hash |
| Layer visibility, daily plan, offline courses | Dexie meta | Translate; archive what isn't supported |
| Local page history | Dexie `revisions` (not synced) | Import by entityId+hlc |
| Device settings + per-key times | localStorage (`padsync.deviceSettingsAt`) | Export before defaults/restore run; merge by time |
| Share inbox | App Group files | Keep files; per-file ack after commit |
| Cursor, generation, snapshot, quarantine, device id | Dexie meta, localStorage | Don't copy into GRDB; keep quarantine diagnostics |
| Guest database | `padsync-guest` | Keep separate; never merge into the signed-in store |
| Outstanding job receipts (card revisions, study records, course jobs) | localStorage `padsync.conceptCards.job.*`, `padsync.study.jobs`, the course-jobs key | Import into 8.6's native collector queue with original ids; never re-submit |

**Merge semantics.** A dedicated transactional import, separate from `save` (restamps), sync apply
(marks clean) and `StoreBridge` (rewrites event device). Preserve ids, HLCs, tombstones, event device
and time; observe imported clocks before the first native edit. Strictly newer valid row wins by the
shared rule; a newer native row keeps its dirty bit; a web-only winner stays dirty until acknowledged.
Same stamp and same content keeps pending upload state; **same stamp, different content archives both**
and reconciles with the Worker, never silently. Invalid stamps go to a recoverable error path.

**Procedure.**
1. Install in 1.6, keep across upgrades. Receipt keyed by origin, database, deployment/owner, source
   schema and migration version.
2. Quiesce: block legacy writers, await importer and entity transactions, stop and await web sync,
   outbox and socket; pause native upload/apply. While Dexie writers remain (strangler period), new
   writes go to native storage or the source is rescanned; a one-time flag isn't valid.
3. Export offline with a **bundled** extractor (not the deployed page or service worker): entities,
   events, revisions, every meta key with a disposition, settings with timestamps, inbox/PDF manifest.
   Bounded acknowledged chunks; Blobs separate from JSON; counts and hashes recorded.
4. Write export chunks durably with checksums **before** any sync can replace source rows. Never clear
   website data. Handle low disk and WebKit process termination.
5. Import per the merge semantics; journal each chunk in the same transaction as its data; native
   writer id and cursor/generation/snapshot unchanged.
6. Translate local-only state (asks, receipts, daily/layer state, settings, PDFs via staging files
   and atomic commit, inbox files kept until their own commit).
7. Verify offline: reopen GRDB and files, check hashes and a per-record ledger (copied, identical,
   superseded by a retained newer row, archived). `localMigrationComplete` ≠ `serverReconciled`.
8. Reconcile online with the native engine only; pull to the Worker head/generation. Quarantined
   records stay visible as unresolved. A "synced" badge is not evidence.
9. Write the receipt last; every step idempotent after a kill at any boundary. Source and archive stay
   available for recovery; deleting them is a separate, deliberate decision.
10. **Acceptance matrix** (before the first route writes natively, before 6.6/10.6, again at 12.1): real persistent WKWebView IndexedDB and
    localStorage seeded in an old build, new build installed in place. Dirty notebooks/folders/
    captures, tombstones, legacy Dexie reviews, GRDB-only reviews, receipts with zero dirty rows, both
    outboxes, Blob-only PDF, local history, settings timestamps, quarantine, same-HLC divergence, newer
    native delete vs older web live row, guest isolation, interrupted snapshot. Kill at every boundary;
    offline/expired login; disk full; skipped releases; second launch. Assert exact payloads and
    stamps, no resurrection, no duplicate cards/turns/events, native clocks above imported ones.

### 7.13 Native auth protocol (for D5, 2.1, 2.2)

1. **Start.** App makes a PKCE verifier (43–128 chars), S256 challenge and a separate ≥128-bit app
   `state`, opens `ASWebAuthenticationSession` at `GET /api/auth/native/start?code_challenge=…&
   code_challenge_method=S256&state=…&redirect_uri=padsync%3A%2F%2Fauth`. The server origin is
   configured, never taken from a deep link; the callback must match an exact allowlist (a claimed
   HTTPS callback if signing supports it, else the custom scheme + PKCE).
2. **OAuth transaction.** Worker validates inputs, stores a 10-minute transaction (challenge, app
   state, callback, nonce hash) bound to an HttpOnly Secure SameSite=Lax cookie, and redirects to
   GitHub via the existing HTTPS callback.
3. **Callback.** Verify cookie, state, mode and expiry; consume the transaction atomically; exchange
   the GitHub code on the Worker; check the allowed login (and pin the GitHub numeric user id);
   discard the GitHub token. Mint a random exchange code, store only its hash (login, challenge,
   callback, 60 s), redirect to the stored callback with `code` and the app `state`. No GitHub code or
   session ever appears in the custom-scheme URL. `no-store`, `no-referrer`, callback queries redacted.
4. **Exchange.** App checks scheme/host/path, `state` and that a session is in progress, then `POST
   /api/auth/native/exchange {code, verifier, redirect_uri}`. Grant consumption and session creation
   happen in one transaction; parallel redemptions give one success; a lost response restarts sign-in.
5. **Session.** Returns `{token, tokenType:"Session-Token", expiresAt, sessionId, login}`: random
   256-bit, hash-only on the server, 30-day absolute life, created/last-used/expiry/revoked stamps, a
   device label. No refresh token at first; on expiry the offline store stays usable and the user
   signs in again. Revocation, expiry and allowed account are checked on every request.
6. **Sign-out/revoke** as in 2.1/2.2; a signed-in Mac lists and revokes native installs. Legacy
   browser cookies remain stateless sessions until a separate browser-revocation migration.

## 8. Cross-cutting requirements

- **No silent data loss**: every native write path (import, capture, review, settings) commits to GRDB
  before acknowledging; share inbox ack after save; capture persisted before "saved"; card answers
  atomic (3.3).
- **Offline**: every iOS feature in the matrix works offline except sign-in, AI replies, first PDF
  download and the remote; offline states are explicit.
- **Transparency (priority 4)**: wherever AI output appears on iOS (reply viewer, card drafts, hints,
  approvals), show model, thinking (folded), sub-agent progress, sources, and the exact files sent.
- **Ink never moves** (§6.2): annotated content is drawn from one geometry per layout revision.
- **Smoothness (Goal 4) is a release gate**: no dropped frames while scrolling, zooming, paging,
  swiping cards or writing (hitch ratio < 1 ms/s, no hitch over one frame at 120 Hz), touch answered
  within one frame, no blank flashes, no main-thread work over 4 ms during interaction. Measured with
  Instruments (Hitches, Time Profiler) on the physical devices in every phase that adds a screen;
  a regression blocks the slice's flag.
- **Performance budgets**: page tile drawn within one frame (8 ms at 120 Hz) once visible; card swipe
  to next card ≤ 50 ms; library first paint ≤ 300 ms with 500 notebooks; bounded caches purged on
  memory warning.
- **Readers before writers**: every wire/format change deploys the Worker and tolerant readers first,
  smokes the deployment, then enables writers per build or flag (0.7). Tested combinations: last
  hybrid build + new Worker/web; new iOS + the Mac's cached old frontend; new iOS + new frontend.
- **Cross-device checks in the phase that introduces the behaviour**: two signed-in devices against a
  local Worker (`npm run check:devices`, the native three-store harness) for sync, follow, settings,
  cards and capture. Guest mode can't show these, and a Chromium result never stands in for the
  native half.
- **Parity tests over memory**: goldens, the ported-files manifest and differential fuzzing (§3.1).
- **Security**: Keychain (`ThisDeviceOnly`, no iCloud); no tokens in logs, URLs or page JS; ATS
  strict; credentials only to the configured origin; Debug-only test server and HTTP allowances.

## 9. Testing strategy

| Layer | Tool | What |
| --- | --- | --- |
| Logic | `swift test` per package; `npm run check:golden` | goldens, manifest, differential fuzzing, contract corpus (0.6) |
| Rendering | parity gate on macOS **and** iOS simulator; raster overlays | line geometry per layout revision (§6.3), artifacts |
| UI | `PadSyncUITests` (XCUITest) per idiom | routes, gestures, real controls |
| Deterministic faults and state | `TestControlServer` Debug actions | store seeding, fault injection, service entry points |
| Cross-device | `npm run check:devices`, native three-store harness, per-idiom UDIDs and proxies | sync, follow, cards remote, capture, auth, migration |
| Upgrade | in-place install of the previous hybrid build, no uninstall | §7.12 acceptance matrix |
| Manual | physical iPad and iPhone checklist | Pencil, palm, lock, network, camera/mic, accessibility, re-sign |

**Web scenarios kept and their native additions** (keep FT-001–005, FT-014/037 and the thin
`check:native-web` smoke throughout):

| Scenario | Keep on the web | Add with the native slice |
| --- | --- | --- |
| `check.mjs`, `live.mjs`, `ink.mjs` | Mac follow, side panel, settings and import regressions, Mac ink | Signed-in native iPad scroll/section change followed by the Mac; distinct phone presence; native live draw/erase; performance sampling split from functional checks |
| `subagents.mjs` | Mac chat/job updates, Stop, follow-ups | Native Ask to the active Mac chat, missing Mac, native reply viewer with streaming thinking and sub-agents |
| `cards*.mjs` | Mac display, proposals, apply/undo, approval UI, review-event assertions | Native iPhone driving the Mac (Phase 9 Verify) |
| `course-offline.mjs`, `citations.mjs` | Mac browser flows | Native cache and citation tests, partial PDF failure and retry, offline reopen, exact region, return to an unanswered card |
| `resume.mjs`, `problem-sheet.mjs` | Mac partial-resume notice, Mac-only problem-sheet import and ink-stable reveal | Native publish/consume resume; Mac imports a sheet, native iPad opens and reveals with stable geometry |
| `capture.mjs` | Mac as fixture and receiver | Native iPhone → native iPad (Phase 10 Verify) |
| FT-004 | Mac importer fault | Native-originating import failure and retry |

## 10. Risks

| Risk | Impact | Mitigation |
| --- | --- | --- |
| Native page layout can't match the web line for line | ink misaligned | canonical artifacts per layout revision (§6.2); native layout only where the gate passes; renderer work off the critical path (§7.0) |
| LaTeX coverage/metric gaps in SwiftMath | broken or shifted maths | 0.9 audit; pinned commit; artifact fallback made before download |
| FSRS divergence | cards scheduled differently per device | D6 oracle, differential replay, alternating-runtime tests |
| Data stranded in the web view's storage | data loss | early migration coordinator (1.6, §7.12), in-place upgrade tests, recovery-only reader kept |
| Free signing team (D12) | App Groups may not provision, 3-app cap, 7-day expiry, no push | 0.8 spike; nothing essential depends on App Groups (document types for files, deep-link-only widget); no Keychain sharing or Universal Links; local notifications |
| An approach can't reach native smoothness | janky app, against Goal 4 | measured in the 0.9 spike and every phase's Verify; the approach is replaced, not shipped |
| TS and Swift logic drift | subtle cross-device bugs | goldens + manifest + fuzzing; churn-ordered ports (D11); bridge-side building (D11 c) for a module that keeps drifting |
| Auth tokens stolen from a sideloaded build | account access | opaque revocable sessions, 30-day life, revoke from the Mac, socket close on revoke |
| Memory (PDFKit, caches, tall sections) | jetsam | autoreleasepool per page, capped caches, tiling, memory-warning purges |
| Background limits | interrupted imports/downloads | background `URLSession`, `BGContinuedProcessingTask`, restartable uploads |
| Scope creep porting Mac features | delay | matrix enforced; "Mac only" is a valid answer |

### 10.1 Rough effort

r8's estimate for an agent writing code with a human testing on devices (working days): Phase 0 2–3
(+ about 4.5 of spikes), 1: 4–6, 2: 2–3 (more with the full auth protocol), 3: 8–12, 4: 12–20,
5: 3–4, 6: 5–7, 7: 6–9, 8: 4–6, 9: 5–7, 10: 3–5, 11: 3–4, 12: 3–4, 13: 4–6. Total roughly
**64–96 days**, less if D1 lands on artifacts rather than full native parity. Phase 4 is about a
fifth of it.

### 10.2 From plan to work orders

After sign-off, the plan becomes a numbered queue in the work-order format the first implementation
sequence used (`docs/native-app/README.md`, one Markdown work order per slice). Each work
order cites plan steps, D decisions and PS/FT rows, and has: **Deliver** (entry point, idioms,
behaviour, migration, files, default flag state); **Acceptance** (observable invariants, expected
results incl. failure/retry); a **verification gate** (exact commands from a clean checkout and which
simulator/device runs each; for cross-device work the two signed-in builds, local Worker scenario,
write action and receiving assertions; for wire changes the old/new combinations, enable order and
rollback; for performance the fixture, statistic and bound; physical/staging steps); and a
**Handoff** checklist with evidence links. Range steps (e.g. 4.5, 7.2a–b) split into one work order
per slice. A slice's flag is enabled only after its signed-in acceptance passes.

## 11. Owner decisions (recorded 2026-12-07)

1. **Native smoothness decides.** Every implementation must be as smooth as a native app; an approach
   that can't match it is not allowed. So no web engine runs on the device during use: offscreen
   WebKit for page layout (D1 a+) and JavaScriptCore for shared logic (D11 b) are out. Logic is ported
   to Swift with drift guards (D11 a); page content is drawn natively, as canonical artifacts or native
   layout, chosen by the 0.9 spike's measurements including smoothness (Goal 4, §8). The one-time
   recovery reader (1.6) is allowed because it runs only during migration, never during use.
2. **HTML pages** are drawn from a Mac-made artifact, with a pipeline semantic tree later (D2, signed).
3. **Fixed geometry for reveals** on both clients; the web's reflowing reveals are fixed too (§6.5,
   step 4.0).
4. **Recently deleted** is built new for iOS (6.7), with PDFs kept for the same 30 days.
5. **Cards by device:** the iPad browses and edits cards (9.7) and stays a display for the iPhone
   remote (9.4); the iPhone only reviews and approves (9.1, 9.3). No review or approval on the iPad;
   no browsing or editing on the iPhone.
6. **One new-card budget per day across all notebooks** (3.3), changed in TypeScript too.
7. **Free signing team** (D12): nothing essential depends on App Groups, Keychain sharing, Universal
   Links or push.

8. **D1, D3 and D4 signed from the 0.9 spike** (2026-12-08, numbers in `docs/native-app-plan-baselines.md`):
   D1 (c) canonical artifacts, with native layout only where a page has none yet; D3 SwiftMath pinned,
   normalised, main actor only; D4 no new Markdown dependency (no native Markdown on the ink path).

## 12. Review record

Nine reviews (2026-12-07) were folded into revision 3: sync/store/migration (r1), rendering (r2),
Worker/auth/AI parity (r3), iPad experience (r4), iPhone and cards (r5), testing and rollout (r6),
completeness audit (r7), Apple platform and effort (r8), architecture (r9). Main changes: an early,
permanent migration coordinator instead of a drain release; a full native auth protocol with revocable
sessions; canonical layout revisions and artifacts instead of height pinning; the page renderer moved
off the critical path with a cards-first pocket track; a five-package graph with pure logic; drift
guards for ported logic; a feature matrix extended by ~30 rows and a list of native behaviour that
must survive; per-phase signed-in verification and a work-order queue.

Revision 5 recorded the owner's decisions (§11) and applied them throughout: the smoothness requirement
(Goal 4, §8, the 0.9 spike), iPad card browse/edit and remote display (9.4, 9.7), the web reveal fix (4.0),
Recently deleted (6.7) and the free-team constraints (D12).

Revision 4 applied a verification pass (r10) that checked every High/Critical finding against the
plan: collectors moved ahead of the first cutover, release sign-off placed before removal, track
dependencies made explicit, job receipts added to the migration inventory, the offscreen-engine list
written down, and verification added to the steps that lacked it.
