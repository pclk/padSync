# The iOS app

The iPad is where you study, and the native app is how you write there. It is a **hybrid**: the
notebook editor is native Swift, drawing with Apple's [[pencilkit]] and keeping its own [[sqlite]]
database; the library, chat, flashcards and settings are the deployed web app shown inside a
[[wkwebview]]. The same build installs on an iPhone, where it becomes a reader and a flashcard
reviewer.

## Why native at all

padSync started as a [[pwa]] in Safari, and the web editor still works on the iPad. The native
editor exists for three reasons:

1. **Feel.** PencilKit draws with Apple's own low-latency path. A web page has to wait for pointer
   events, draw on a canvas and hand the result to the browser's compositor, which adds visible lag.
2. **Pencil Pro features.** Squeeze, barrel roll (rotating the Pencil to change the nib angle),
   hover previews and haptic feedback are only available to native code.
3. **Reliability.** A PWA's storage can be cleared by Safari, and it can be suspended in ways an app
   controls better.

Only the editor needed those things, so only the editor was rewritten. Everything else reuses the
web app, which means one implementation of the library, chat and cards instead of two.

## How the app is put together

```
┌──────────── padSync.app ─────────────────────────┐
│ SwiftUI shell (PadSyncApp.swift)                  │
│  ├─ WebScreen (WKWebView on PADSYNC_HOST)         │  library, chat, cards, settings
│  │    └─ "openNotebook" message  ───────────────┐ │
│  └─ NotebookScreen (native)  ◀──────────────────┘ │  pages: PKCanvasView + printed content + text boxes
│ Store (GRDB SQLite): entity, event, meta          │
│ SyncEngine + SyncSocket: same contract as sync.ts │
│ StoreBridge: the web screens read/write the store │
└───────────────────────────────────────────────────┘
  + PadSyncShare (share extension: the PDF inbox)
  + PadSyncWidget (recent notebooks on the Home Screen)
  + Shared/ (what the app, extension and widget share through an app group)
```

When the web library wants to open a notebook, it posts `openNotebook` to the app
(`src/lib/native.ts`), and `WebScreen.swift` presents the native `NotebookScreen` over the web view.
Closing the notebook reveals the web screens again, still in the state you left them.

| Path | What's there |
| --- | --- |
| `project.yml` | The [[xcodegen]] project description. The `.xcodeproj` is generated from it, not edited by hand or committed. |
| `Config/Base.xcconfig` | `PADSYNC_HOST` (which deployment the web view loads) and `PADSYNC_BUNDLE_ID`. Your signing team goes in `Config/Local.xcconfig`. |
| `PadSync/Web/WebScreen.swift` | The web view; catches `/notebook?id=…` and opens the native editor instead. |
| `PadSync/Web/StoreBridge.swift` | Lets the web screens read and write the native store. |
| `PadSync/Notebook/` | The editor: `NotebookScreen` (entry point), `NotebookViewController` (the scrolling column, mounting pages near the screen, zoom with `ZoomFit`), `SectionView` (one page), `Sections` (adding, moving, deleting pages), `Tools`, `TextBoxes`, `StrokeCodec`, `InkMerge`, `LiveInk`, `BlockRenderer`, `PDFStore`, `Paper`, `InkLayers`, `Handwriting`, `ReadingPosition`, `PageHistorySheet`, `Contents`/`ContentsSheet`, `ReaderBar`, `AskSelection`. |
| `PadSync/Store/` | The database: `AppDatabase`, `Records`, `Queries`, `HLC`, `JSONValue`, `History`. |
| `PadSync/Sync/` | `SyncEngine` (a port of `src/lib/sync.ts`) and `SyncSocket` (the room socket). |
| `PadSync/Controls/` | The tool and prompt circles and their fan, the lasso, finger gestures, Pencil hover, resizing boxes, prompts, device settings. |
| `PadSync/Chat/` | Asking the AI from the iPad: `AskBundle`, `AskOutbox` (offline queue), `ChatClient`, `MacChat` (handing the reply to the Mac), `MistakeCard`. |
| `PadSync/Cards/CardReminders.swift` | Daily flashcard reminders and the icon badge. |
| `PadSync/Renderer/` | The bundled web renderer, built from `ios/renderer/`. |
| `PadSync/Debug/` | Debug-only tools: the test control server, a latency probe, a workload profiler, a Pencil outcome recorder. |
| `PadSyncTests/` | Unit tests, plus `NativeWebSyncTests`, which syncs against a local Worker when asked to. |

## A stroke, end to end

```
PencilKit draws on the page's PKCanvasView
  ├─ LiveInk sends the points so far as "ink" frames, for a Mac that is following
  ▼
SectionView.canvasViewDrawingDidChange → saveInk()
  ▼
StrokeCodec.data: PKStroke → StrokeData (samples with stride 6, plus the PencilKit original in pk/pkAt)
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
- **Samples**: pressure is the Pencil's force divided by its maximum possible force; altitude and
  azimuth come straight from PencilKit; time is the point's offset from the stroke's start.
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

## Printed content: the bundled renderer

Pages carry Markdown, [[katex]] maths, code, study blocks and HTML study pages. Writing a native
renderer for all of that would duplicate a great deal of web code, so the app uses the web's own:

- `ios/renderer/` builds a small web bundle from the web app's rendering components.
  `npm run build:ios-renderer` writes it to `PadSync/Renderer/`, and the output is committed.
- `BlockRenderer.swift` loads it in an offscreen WKWebView, renders a page's content at the web's
  exact layout and height, and takes a snapshot image that sits behind the PencilKit canvas. Images
  are cached in memory and on disk by page id and stamp.
- Because heights match the web exactly, ink lines up with the printed content on both devices.
- The snapshot is a still image: links and fold-out solutions in an HTML page can't be tapped in the
  app, and the snapshot blurs above 100% zoom.
- CI fails if the committed bundle is out of date (`npm run check:ios-renderer`).

The same bundle also exposes web logic the app needs, such as building an AI bundle
(`buildBundle`) and a study file (`studyFile`), so the iPad and the Mac send identical context.

PDF pages are drawn by PDFKit from bytes fetched through `/api/pdfs` and cached on disk
(`PDFStore.swift`). Rasters are capped in size, since a tall page at high resolution can exhaust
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

Settings are edited in the web app's Settings screen; the app reads them when a notebook opens and
writes back the tool and any circles you moved.

## Handwriting recognition

`Handwriting.swift` reads ink with Apple's Vision framework, entirely on the device. It powers
handwriting search in the library and sends recognised words along with the picture when you ask the
AI about ink. Maths and diagrams read poorly, so the picture remains the source of truth. Images for
recognition are size-capped to keep memory bounded.

## Asking the AI from the iPad

The iPad has no chat panel: the reply is meant to be read on the Mac's big screen. Two synced
[[presence]] rows coordinate the hand-off (`src/lib/chat-handoff.ts`, `PadSync/Chat/MacChat.swift`):

1. The Mac, while its chat shows a notebook, publishes `chatfocus-<device>` naming that chat, and
   refreshes it regularly. A focus older than twice the refresh interval means "no Mac is open".
2. When you pick a prompt on the iPad, the app sends the turn to that chat (else the notebook's
   newest chat, else a new one), with a bundle built by the web's own `buildBundle` inside the
   renderer.
3. The app then writes `chatping-<device>`, and the Mac opens that chat at once so the reply streams
   there.

Voice prompts record an audio file and attach it. Prompts set to "don't send yet" open a text box
first.

**Offline**, a prompt goes to `AskOutbox`: it is frozen exactly as asked (the question, the context
files gathered then, the notebook and page) and sent when the connection returns. It carries a
client request id from the first attempt, so the server creates one turn however many times it is
retried ([[idempotent]]).

## The web screens and the native store

For a long time, the web screens inside the app kept their own [[dexie]] copy of the data, which
caught up with the native store only through the server. A stroke drawn natively offline didn't
appear in the web library until both had synced, and a new device's web view could lag hours behind
while it downloaded old ink.

`StoreBridge.swift` and `src/lib/native-store.ts` fix this: the web screens can call `get`, `list`,
`notebooks` and `put` on the native store directly, and the app fires `padsync-native-change` when
the store changes so live queries re-run. Flashcards and the library's counts use it (bridge
version 3 and later). The web view's own copy remains a fallback for older app builds and for plain
browsers.

## The share extension and the widget

- **Share sheet** (`PadSyncShare/`): share a PDF from any app to padSync. The extension writes it to
  an inbox in the [[app-group]] folder with a collision-free name; the web library imports it the
  next time it runs (see [The web app](#md-the-web-app)).
- **Widget** (`PadSyncWidget/`): the notebooks edited last, from a list the app keeps in the app
  group. Tapping one opens it in the editor.

## On the iPhone

The same app installs on an iPhone, for reading and reviewing rather than writing:

- The library and `/cards` are the web screens, as on the iPad.
- A notebook opens in a **read-only reader**: the iPad's column with every tool, gesture and the
  Pencil turned off, fitted to the width. Pinch to zoom or turn the phone for wide pages. It doesn't
  publish its position, so "where the iPad is" stays the iPad's.
- **Card reminders** (`CardReminders.swift`): a local notification at 9:00 on days with cards
  waiting, for the week ahead, and the icon's badge for what's waiting now, both counted from the
  app's own store and rescheduled whenever the app goes to the background.

## Building and installing

The app is [[side-loaded|side-load]] from Xcode rather than distributed through the App Store:

```bash
brew install xcodegen
cd ios
cp Config/Local.xcconfig.example Config/Local.xcconfig   # set DEVELOPMENT_TEAM to your team id
xcodegen                                                  # regenerate the project after pulling
open PadSync.xcodeproj                                    # pick the iPad, press ⌘R
```

The iPad needs Developer Mode on (Settings → Privacy & Security), and after the first install you
trust the developer under Settings → General → VPN & Device Management. From the command line:

```bash
xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS,name=<iPad name>' \
  -derivedDataPath build -allowProvisioningUpdates build
xcrun devicectl device install app --device '<iPad name>' build/Build/Products/Debug-iphoneos/padSync.app
```

With a free Apple ID, an install **expires after 7 days**: build and run again (your data stays).
At most three side-loaded apps fit on a device. To debug the web half from the Mac, use Safari →
Develop → (the iPad) → padSync.
