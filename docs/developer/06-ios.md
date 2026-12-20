# The iOS app

The iPad is where you study, and the native app is how you write there. It is **native Swift**
throughout: the library, books, Today, flashcards, settings, capture and the notebook editor are
SwiftUI and UIKit screens over the app's own [[SQLite|sqlite]] database (through [[GRDB|grdb]]), drawing ink with
Apple's [[PencilKit|pencilkit]]. The same build installs on an iPhone, where it becomes a flashcard reviewer,
a capture camera and a reader.

The app draws printed content from shared [[layout artifacts|artifact]] and native
layouts. It does not load the site's library, settings or editor. Two narrow uses
of [[WebKit|wkwebview]] remain. One imports data from earlier builds. The other
displays course previews and interactive activities in isolation.

## Why native

padSync started as a [[PWA|pwa]] in Safari, and the web editor still works on the iPad. The app went
native, screen by screen, for four reasons:

1. **Feel.** PencilKit draws with Apple's own low-latency path, and native lists, sheets, gestures
   and haptics respond at the system's speed. The owner's rule: if an approach can't match native
   smoothness, it isn't used.
2. **Pencil Pro features.** Squeeze, barrel roll, hover previews and haptic feedback are only
   available to native code.
3. **Reliability.** A PWA's storage can be cleared by Safari; the app's database and its offline
   queues are its own.
4. **Fit to the device.** The iPad writes and browses; the iPhone reviews, approves and captures; the
   Mac manages and talks to the AI (see [Philosophy](#md-philosophy)). Native screens can be shaped
   for each instead of one page shrinking to fit.

## How the app is put together

```
┌──────────── padSync.app ─────────────────────────────────┐
│ SwiftUI shell (Shell/AppShell.swift)                      │
│  ├─ iPad: sidebar (Library, Books, Today, Cards, folders) │
│  ├─ iPhone: tabs (Cards, Capture)                         │
│  └─ NotebookScreen (native editor), full screen           │
│ PadModel package: logic shared with the web, ported       │
│ PadData package: the store (GRDB SQLite: entity, event,   │
│   meta), SyncEngine + SyncSocket (same contract as        │
│   sync.ts), page history, PDF files on disk               │
│ Account: native sign-in and session                       │
└───────────────────────────────────────────────────────────┘
  + PadSyncShare (share extension: the PDF inbox)
  + PadSyncWidget (recent notebooks, capture control)
```

Every way in (a notification, a widget, an App Shortcut, a citation, a `padsync://` link) goes
through **one route**, `AppModel.route`: `padsync://notebook/<id>?section=…&offset=…`,
`padsync://cards`, `padsync://capture`, `padsync://today`, and the web's own paths. Mac-only destinations are handled separately from notebook links.

| Path | What's there |
| --- | --- |
| `project.yml` | The [[XcodeGen|xcodegen]] project description. The `.xcodeproj` is generated from it, not edited by hand or committed. |
| `Packages/PadModel/` | Pure logic shared with the web, ported to Swift and checked against the TypeScript with golden fixtures (below). |
| `Packages/PadData/` | The store (`AppDatabase`, `Entity`, `HLC`, queries, page history), `SyncEngine` (a port of `src/lib/sync.ts`), `SyncSocket` (the room socket) and `PDFFiles` (where PDFs live, their checked download). No UIKit, WebKit or app code: the app passes in how to reach the server (`HTTPTransport`, the socket ticket), so `swift test` runs it on macOS, including the upgrade of a store written before the package existed (`Tests/PadDataTests/Fixtures/store-v6.sqlite`). |
| `PadSync/Shell/` | The iPad sidebar and the iPhone tabs. |
| `PadSync/Library/` | Library, Books, Recently deleted, new notebooks, PDF and EPUB import. |
| `PadSync/Notebook/` | The editor: `NotebookViewController` (the scrolling column, folding "Questions only" runs), `SectionView` (one page), `SolutionOverlay` (reveal, earlier correction, delayed checks), `MaterialSheet`, `PaperSheet`, `ExamBar`, `Contents`, `PageHistorySheet`, `TextBoxes` (incl. voice-note playback), `PDFStore`, and the rest. |
| `PadSync/Cards/` | `CardsModel` (queue, answers, approvals, edits), the iPhone's review and approval (`PhoneCards`), the iPad's browse and edit (`CardsBrowser`), `CardReminders`, `JobCollector`. |
| `PadSync/Capture/` | The iPhone's camera and voice capture to a notebook page. |
| `PadSync/Chat/` | Prompts' outbox and client, the reply viewer, citations, mistake cards. |
| `PadSync/Render/` | Printed pages: `PrintedContent` (which layout a page draws), `ArtifactView` (an artifact as tiles), `NativePageLayout` (this device's own layout of a page with no artifact yet), `PageActionsView` (its tap regions); and `RichText`, the flow renderer: Markdown with maths for card faces, replies and solutions. |
| `PadSync/Settings/` | Account, sync, appearance, writing, gestures, lasso, prompts, cards, reminders. |
| `PadSync/Store/` | The one-time migration from the old web screens (it reads WebKit storage, so it stays in the app). |
| `PadSync/Sync/` | `HTTPTransport`: PadData's requests with the app's session, and the engine and socket built on it. |
| `PadSync/Renderer/` | Not built into the iOS app: the web page renderer (from `ios/renderer/`) the **Mac app** bundles to make artifacts (`mac/project.yml`). |

## Shared logic: ports and golden fixtures

Logic that must give the same answer on every device (scheduling a flashcard, the review queue,
sorting the library, Today's plan, what a prompt sends to the AI, merging a streamed reply, reading a
citation, the exam clock, EPUB import) lives in the `PadModel` Swift package as a port of the
TypeScript. Each port is pinned by **golden fixtures**: `tests/golden/*.golden.ts` runs the
TypeScript on fixed inputs and writes what it produced to
`ios/Packages/PadModel/Tests/PadModelTests/Golden/`, and `swift test` replays every case against
the Swift. `npm run golden:update` rewrites them; `npm run check:golden` fails when they are stale.
`ios/Packages/PORTED.json` lists every TypeScript file with a Swift twin and the version it was
checked against, so a change to one fails `npm run check:ported` until the port is reviewed.

## A stroke, end to end

```
PencilKit draws on the page's PKCanvasView
  ├─ LiveInk sends the points so far as "ink" frames, for a Mac that is following
  ▼
SectionView.canvasViewDrawingDidChange → saveInk()
  ▼
StrokeCodec.data(for:device:layerId:): PKStroke → StrokeData (samples with stride 6, plus the PencilKit original in pk/pkAt)
  ▼
AppDatabase.save: stamp with the clock, mark dirty, commit to SQLite
  ▼
SyncEngine.requestEditSync() → SyncSocket → the room → every other device's socket
```

Ink from other devices flows the other way: `SyncEngine` stores the incoming rows, and
`InkMerge.plan` works out how to apply them to the open canvas.

## Strokes: converting between PencilKit and the shared format

PencilKit has its own stroke type (`PKStroke`), and the rest of padSync uses `StrokeData`.
`StrokeCodec.swift` converts between them:

- **Coordinates**: page-local points. A page is 1,376 points wide (`PAGE_WIDTH`), so iPad points
  and page units are the same.
- **Samples** come from the PencilKit path at two-point intervals. The codec includes
  the endpoint, applies the stroke transform and records position, normalised force,
  altitude, azimuth and elapsed milliseconds. This keeps quick short marks visible on
  clients that draw from the samples.
- **Tools**: the pen becomes `PKInkingTool(.pen)`, the highlighter `.marker`.
- **Widths aren't what they seem.** PencilKit's width isn't a point size: measured in
  `RenderWidthTests`, the pen draws `2 × (size − 2)` points wide, so a size of 2 (close to the web's
  default pen) is invisible, and the marker draws `0.485 × size`. `StrokeCodec.pointSize(forWidth:)`
  converts so a stroke looks the same width on both.
- **The original is kept.** A stroke drawn on the iPad also stores the PencilKit stroke itself
  (`pk`, base64) and where it was drawn (`pkAt`), so it reopens exactly as drawn rather than rebuilt
  from samples. When the Mac's lasso moves such a stroke, it only shifts the samples; the app sees
  the shift and applies it to the original as a move.
- **Identity.** On iPadOS 26 a PencilKit stroke has no stable id; the app identifies it by creation
  date, point count and a random seed. Strokes from the web get a seed derived from their id, so a
  rebuilt stroke keeps the same identity.
- **The eraser removes whole strokes.** Strokes sync as whole rows, and a pixel eraser would cut one
  stroke into pieces with no shared format.

PencilKit and perfect-freehand draw similar but not pixel-identical outlines, so the same stroke
looks very slightly different on the iPad and the Mac.

### Undo across remote changes

PencilKit's undo steps refer to their drawing by an internal id, and any new drawing object gets a
fresh one. If remote ink were applied by building a new drawing, every undo step on that page would
silently stop working. `InkMerge.swift` avoids this by **appending** new remote strokes to the
existing drawing, which keeps its id, so undo keeps working. A remote *delete* or *change* still has
to rebuild the drawing (there is no public way to remove one stroke in place), which clears that
page's undo. A private PencilKit method can keep the id but crashed a test, so it isn't used.

## Printed content: canonical artifacts

![The printed PDF, page actions and PencilKit drawing share coordinates. A tap can reveal a solution without moving the handwriting.](figures/page-layers.svg)

Pages carry Markdown, [[KaTeX|katex]] maths, code, study blocks and HTML study pages, and ink written
beside them must stay where it was written on every device. So a page's printed content has one
layout per **layout revision** (its content, the renderer's version and the page width, hashed in
`LayoutRevision`, PadModel), and every device with ink on it draws that same layout:

- **The Mac app makes the artifacts.** It renders each page with the web's own components at the
  page's real width (`mac/PadSyncMac/Web/ArtifactMaker.swift`, using the bundle built from
  `ios/renderer/` by `npm run build:ios-renderer`) and keeps the result on the Worker
  (`/api/artifacts/<rev>`): a vector PDF, plus its geometry (block tops, tap regions for reveals,
  citations and "Work on it on its sheet", and the text runs for search and the AI).
- **The iPad draws them** (`Render/ArtifactView.swift`): the PDF as `CATiledLayer` tiles, sharp at
  every zoom, with memory bounded by the tiles in view, over a small render of the whole page so
  scrolling never shows a blank one. `PageActionsView` turns the geometry's tap regions into
  controls; the Pencil still writes through them.
- **A page with no artifact yet** (made on the iPad, or before the Mac has seen it) is laid out
  natively (`Render/NativePageLayout.swift`, with the flow renderer and SwiftMath). The moment ink
  goes on it, that layout becomes the revision's artifact and is offered to the Worker; if another
  device's arrived first, the page draws that one.
- Artifacts are kept in Application Support (not Caches), so annotated pages draw offline; a course
  downloaded for offline brings its pages' artifacts with it.
- Measured on the iPad Pro (docs/native-app-plan-baselines.md): drawing artifacts costs nothing
  measurable over the editor itself while scrolling and zooming, where the snapshot bitmaps the app
  used before cost eight times the hitch time and three times the memory.

Reveals never move a page, on the Mac or the iPad: answers, reasons, definitions and HTML fold-outs
open in a card over the page, so ink written beside them stays attached (plan step 4.0).

Everything else that isn't printed on a page (card faces, the reply viewer, solutions) uses the
native **flow renderer**, `Render/RichText.swift`: the same Markdown dialect, with maths typeset by
SwiftMath (pinned to a commit) and padSync's colour macros.

PDF pages are drawn by PDFKit from bytes fetched through `/api/pdfs` and cached on disk
(`PDFStore.swift`; the files themselves, `PDFFiles` in PadData). Rasters are capped in size, since a tall page at high resolution can exhaust
memory.

## The controls

The editor is full screen, with native versions of the web's iPad controls, driven by the iPad's own
synced device settings (`padsync.rail`, `prompts`, `gestures`, `lasso`, `tool`):

- **The tool circle and the prompt circle**, docked or placed wherever you dragged them. Hold or drag
  to fan out, flick to pick. A tap on the tool circle opens colours, sizes, undo and redo, the page
  menu and the way back to the library.
- **Finger gestures**: two-, three- and four-finger taps, double taps, and press-and-hold with a
  filling ring. Holding can start a lasso, with the magnifying lens.
- **The lasso circle**: Ask AI (fans out the prompts), and under ⋯ delete, duplicate, colour, bigger,
  smaller. Drag the dashed box to move ink. Each edit is one undo step.
- **Apple Pencil**: double tap and squeeze follow Settings → Apple Pencil (previous tool, eraser, or
  the tool fan where the Pencil hovers). Hover previews the nib. The last tool, colour and width are
  remembered across launches.
- **Pages**: a page menu adds a blank page after the current one, moves pages, and deletes one with
  confirmation and an Undo banner. Deleting only flags the page, so its ink is kept.
- **Any window size**: portrait, landscape, Split View and Stage Manager. When the width changes, the
  zoom refits if the page filled the old width, and the point at the top of the screen stays put.
- **Text boxes**: the text tool adds a box where you tap, edited with a native text view (Scribble
  works). Drag to move, drag the right edge to resize, long-press for Edit and Delete.

The iPad has its own Settings screens under `ios/PadSync/Settings/`. The writing
controls save tool choices, gestures and placement. `Notebook/SidePanel.swift`
hosts Contents, Paper, Page history or Material, one at a time. The rest of the
page stays writable.

Before applying remote ink, `SectionView` checks the active canvas. Replacing a
drawing under the Pencil can discard a stroke. A failed save retains the proposed
stroke ids for retry. Other layers are overlays. See `InkLayers.swift` for the
difference between hiding an attempt and deleting its strokes.

## Courses on the iPad

`ios/PadSync/Library/CourseOffline.swift` inspects local rows, PDF files and
layout revisions. Download syncs first and fetches missing files. Cancelling
keeps completed downloads. Inspect the named missing items before retrying.
Forgetting a course's offline status leaves stored PDFs available for eviction.

**Preview study pages** reads changes from the job's [[workspace]]. During an
active run you can request a week next, add instructions, and approve or hold
a ready page. Drafts still await checks. Existing notebook changes need review
in Sources. Disputed handwritten solutions have a separate review screen
shared with the Mac, `ios/PadSync/Library/HandwritingReview.swift`.

`CourseDraftView` uses a nonpersistent web view. Drafts have scripts disabled.
Only explicitly opened study activities can run inline scripts. The viewer blocks
external resources and navigation into the signed-in app.

## Handwriting recognition

`Handwriting.swift` reads ink with Apple's Vision framework, entirely on the device. It powers
handwriting search in the library and sends recognised words along with the picture when you ask the
AI about ink. Maths and diagrams read poorly, so the picture remains the source of truth. Images for
recognition are size-capped to keep memory bounded.

## Asking the AI from the iPad

The Mac runs the AI and has the full chat; the iPad asks from the page and can read the answer.
Two synced [[presence]] rows coordinate the hand-off (`src/lib/chat-handoff.ts`, `PadSync/Chat/MacChat.swift`):

1. The Mac, while its chat shows a notebook, publishes `chatfocus-<device>` naming that chat, and
   refreshes it regularly. A focus ten minutes old or older means "no Mac is open".
2. When you pick a prompt on the iPad, the app sends the turn to that chat (else the notebook's
   newest chat, else a new one), with the files `AskBundles` builds: a Swift port of the web's
   `buildBundle`, so the iPad sends exactly what the Mac would.
3. The app then writes `chatping-<device>`, and the Mac opens that chat at once so the reply streams
   there.
4. A pill under the notes says where the answer is (queued, waiting for the Mac, answering, ready).
   Tapping it opens the **reply viewer**: the question, the model, folded thinking, sub-agents, the
   answer (hints one rung at a time) and its citations, which open at their source. Returned files
   and proposed changes are applied on the Mac.

**Offline**, a prompt goes to `AskOutbox`: it is frozen exactly as asked and sent when the
connection returns, with a client request id so the server creates one turn however many times it
is retried ([[idempotent]]).

**Structured jobs** the iPad starts (a card from a lassoed mistake) are completed by `JobCollector`,
which polls the job while the app is in front and fills in the draft card when it's done.

## The old web screens

Before the native screens, the library, cards and settings were the web app in a web view, keeping
some things only on the device (its own [[Dexie|dexie]] copy, queued questions, card jobs). On the first
launch of a native build, `LegacyMigration` reads that copy once with a hidden, script-free web view
and moves anything not yet synced into the native store, with a receipt so it never runs twice.
The receipt is local. A successful migration on the phone says nothing about the iPad's copy.

## The share extension and the widget

- **Share sheet** (`PadSyncShare/`): share a PDF from any app to padSync. The extension writes it to
  an inbox in the [[app group|app-group]] folder with a collision-free name; the app imports it natively the
  next time it comes to the front, and each file leaves the inbox only once its notebook is saved.
  PDFs and EPUBs also arrive without the extension, through "Open in padSync" from Files.
- **Widget** (`PadSyncWidget/`): the notebooks edited last, from a list the app keeps in the app
  group. Tapping one opens it in the editor.

## On the iPhone

The phone opens on Cards. Its second tab is Capture. `PhoneShell` in
`ios/PadSync/Shell/AppShell.swift` places Library and Settings under Account on Cards.

- **Cards** first: review one card at a time by gesture (tap for the answer, swipe left for Again,
  right for Good, with haptics and an Undo), with session goals and a summary; approve the AI's new
  cards by swiping, or hold to ask for a change. Every answer is saved on the phone at once, offline
  too. When the iPad shows the deck, the phone can drive it as a remote.
- **Capture** accepts photos, document scans and voice notes. Pick a page or use the
  suggestion from the iPad or Mac. If none is available, Quick captures collects them.
  The destination is fixed at capture time. An id derived from the capture prevents
  duplicates after a retry. Move lets you correct a destination after saving.
- **Library** opens a read-only notebook reader. Follow a notebook link to get there directly.
- **Reminders** (`CardReminders.swift`): off until turned on in Settings, which is the only place
  that asks for permission. One reminder a day when cards are waiting, with Review now and Remind
  me later; the badge shows how many, kept current by a background refresh.

The iPad browses and edits cards and can display them for the phone remote. Remote
commands are live socket messages. After a disconnect, the phone discovers the display
again. Ordinary solo review saves locally and can sync later.

## Building and installing

For a [[side-loaded|side-load]] build, install Xcode with iOS 26 support
and add your Apple ID. Copy `ios/Config/Local.xcconfig.example` to
`Local.xcconfig` in the same directory once and set `DEVELOPMENT_TEAM`. Run these
commands from the repository root.

```bash
brew install xcodegen
(cd ios && xcodegen)
open ios/PadSync.xcodeproj
```

Pick the PadSync scheme and the device, then press ⌘R. For a physical
device enable Developer Mode in Settings → Privacy & Security. If prompted,
trust the developer under Settings → General → VPN & Device Management.
A free team's signing profile expires after seven days. Reinstall using the
same team and app identity to keep the local store.

For a configured checkout, run the repository installer from the root.
It discovers the devices and records the installed build.

```bash
node .claude/skills/ship/scripts/install.mjs --list
node .claude/skills/ship/scripts/ship.mjs --targets ipad,iphone --config Release
```

Use Xcode's debugger and `ios/PadSync/Settings/SyncStatusSheet.swift` for native
issues. To reproduce a failure involving a second device, use the native harness
in [Testing and operations](#md-testing-and-operations).
