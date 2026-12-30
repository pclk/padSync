# The iOS app

One SwiftUI and UIKit app serves both devices. The iPad editor uses
[[PencilKit|pencilkit]]. The iPhone focuses on card review, capture, reading and remote jobs.
See [Philosophy](#md-philosophy) for device roles.

## Why native

Native input supports Pencil Pro squeeze, barrel roll, hover previews and haptics.
The app owns its [[SQLite|sqlite]] database and offline queues through [[GRDB|grdb]].
Safari can clear the web [[PWA|pwa]]'s storage independently.

Printed pages use shared [[layout artifacts|artifact]] or native layouts.
[[WebKit|wkwebview]] lays out lessons no other device has laid out yet. It also handles legacy data import, isolated course previews and activities, and rich chat replies.

## How the app is put together

The iPad sidebar opens Library, Cards, Books and folders. The top of Library offers
the page your Mac or iPhone was on in the last twelve hours (`HandoffModel`). Touch and hold a folder
to archive it. **Archive** then appears in the sidebar, and at the end of the iPhone's
read-only Library. The iPhone opens on Cards with tabs for Capture and Jobs. `NotebookScreen` hosts the
full-screen notebook. Both use the same native account and PadData store
(`entity`, `event`, `meta` and `revision`). The share extension and widgets
exchange files and state through the app group.

Every way in (a notification, a widget, an App Shortcut, a citation, a `padsync://` link) goes
through **one route**, `AppModel.route`: `padsync://notebook/<id>?section=…&offset=…`,
`padsync://cards`, `padsync://capture`, and the web's own paths. Mac-only destinations are handled separately from notebook links.

| Path | What's there |
| --- | --- |
| `project.yml` | The [[XcodeGen|xcodegen]] project description. The `.xcodeproj` is generated from it, not edited by hand or committed. |
| `Packages/PadModel/` | Pure logic shared with the web, ported to Swift and checked against the TypeScript with golden fixtures (below). |
| `Packages/PadData/` | The store (`AppDatabase`, `Entity`, `HLC`, queries, page history), `SyncEngine` (a port of `src/lib/sync.ts`), `SyncSocket` (the room socket) and `PDFFiles` (where PDFs live, their checked download). No UIKit, WebKit or app code: the app passes in how to reach the server (`HTTPTransport`, the socket ticket), so `swift test` runs it on macOS, including the upgrade of a store written before the package existed (`Tests/PadDataTests/Fixtures/store-v6.sqlite`). |
| `PadSync/Shell/` | The iPad sidebar and the iPhone tabs. |
| `PadSync/Library/` | Library, Books with the classic novels to add (`ClassicBook`, shared with the Mac), Recently deleted, new notebooks, PDF and EPUB import, and where another device left off (`HandoffModel`). |
| `PadSync/Notebook/` | The editor: `NotebookViewController` (the scrolling column, folding "Questions only" runs), `SectionView` (one page), `SolutionOverlay` (reveal, earlier correction, delayed checks), `MaterialSheet`, `PaperSheet`, `ExamBar`, `Contents`, `PageHistorySheet`, `TextBoxes` (incl. voice-note playback), `PDFStore`, and the rest. |
| `PadSync/Cards/` | `CardsModel` (queue, answers, approvals, edits), the iPhone's review and approval (`PhoneCards`), the iPad's browse and edit (`CardsBrowser`), `CardReminders`, `JobCollector`. |
| `PadSync/Jobs/` | The signed-in job list, new course requests, progress, recovery and cancellation. |
| `PadSync/Capture/` | The iPhone's camera and voice capture to a notebook page. |
| `PadSync/Chat/` | Prompts' outbox and client, the reply viewer, citations. |
| `PadSync/Render/` | Printed pages: `PrintedContent` (which layout a page draws), `ArtifactView` (an artifact as tiles), `PageMaker` (lays out an HTML page no device has laid out yet) on `PageRenderer` (the part it shares with the Mac's `ArtifactMaker`), `NativePageLayout` (this device's own layout of any other page with no artifact yet), `PageSkeleton` (what an HTML page, or a drop-down just opened, shows until then), `PageActionsView` (its tap regions); and `RichText`, the flow renderer: Markdown with maths for card faces, replies and solutions. |
| `PadSync/Settings/` | Account, sync, appearance, writing, gestures, lasso, prompts, cards, reminders. |
| `PadSync/Store/` | Recovery from legacy WebKit storage. |
| `PadSync/Sync/` | `HTTPTransport`: PadData's requests with the app's session, and the engine and socket built on it. |
| `PadSync/Renderer/` | The built web page renderer (from `ios/renderer/`). The iOS app and the Mac app both bundle it to make artifacts. |

## Shared logic: ports and golden fixtures

![Fixed inputs run in TypeScript to produce expected results. Swift runs the same cases and compares its output with the fixtures.](figures/golden-parity.svg)

`PadModel` ports TypeScript logic for flashcard scheduling and review queues, library
sorting, study sessions, prompt context, streamed replies, citations, the exam
clock and EPUB import.

- `tests/golden/*.golden.ts` writes fixed-input TypeScript results to
  `ios/Packages/PadModel/Tests/PadModelTests/Golden/`. Compare with `swift test`,
  detect stale fixtures with `npm run check:golden` and regenerate with
  `npm run golden:update`.
- `ios/Packages/PORTED.json` tracks each port's reviewed TypeScript version.
  Changes fail `npm run check:ported` until reviewed.

## A stroke, end to end

1. PencilKit draws in a `PKCanvasView`. `LiveInk` can send independent
   previews over the direct link and cloud relay.
2. When the Pencil adds a pen or highlighter stroke, `SectionView` queues it
   in `InkWrites.swift`. Each page saves in drawing order on a background queue
   so the next letter can start while SQLite is busy. `StrokeCodec` encodes each
   new `PKStroke` as six-value samples plus `pk` and `pkAt`.
3. `AppDatabase.save` stamps the rows, marks them dirty and commits to SQLite.
4. New strokes use `SyncEngine.requestSync()`. Edits such as erasures use
   `requestEditSync()`, which takes the shorter of the edit and send delays.
   The engine exchanges rows over `SyncSocket` or HTTP.

The page checks the returned row clocks against the store's updates so its own
saves don't reload the drawing. Edits that need the stroke ids, closing the
notebook and going into the background finish pending writes first. For a
change to existing ink, `saveInk()` compares the full drawing with the saved rows.

On iPad, writing in the last two lines adds six lines of paper below the section
when the Pencil lifts. The writing stays in place. On dotted paper, a line is
one row of dots. `EditorContext` remembers that extra room as you scroll. When
you reopen the notebook, the page fits its content again, keeping at least
one line below your handwriting and respecting the original page size.

**Opening a page.** PencilKit draws a canvas's ink as 512-point tiles in the background, and it can
lose one when several canvases draw at once or one changes while it's still drawing. The page then
showed a blank square where there was handwriting; the ink itself was safe in the store. So a page's
canvas joins it only once its ink is on it, and pages with ink take turns, the ones on screen first
(`TileTurns` in `InkTiles.swift`). `SectionView` also looks for lost tiles whenever it has changed a
canvas, such as after a zoom or ink from the Mac, and has them drawn again.

**Pictures of ink.** `PKDrawing.image(from:scale:)` draws into one GPU texture. Past what that
takes, an iPad returns a solid black picture with no error, and the simulator stops the app. A long
lesson at 2× (2,752 × 11,386 pixels) once reached the AI as a black page that way. Use `draw` or
`picture` in `InkPicture.swift` instead, which ask for the ink in pieces. `PagePictureTests` covers it.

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
- **Width.** `RenderWidthTests` measures visible width as `2 × (size − 2)` for a pen
  and `0.485 × size` for a marker. A pen point size of 2 can disappear.
  `StrokeCodec` clamps exported pen widths to at least 0.25 points and uses
  `pointSize(forWidth:marker:)` for the reverse conversion.
- **The original is kept.** A stroke drawn on the iPad also stores the PencilKit stroke itself
  (`pk`, base64) and where it was drawn (`pkAt`), so it reopens exactly as drawn rather than rebuilt
  from samples. When the Mac's lasso moves such a stroke, it only shifts the samples; the app sees
  the shift and applies it to the original as a move. `pkScale` does the same for a stroke that grew
  or shrank with its slide.
- **Identity.** On iPadOS 26 a PencilKit stroke has no stable id; the app identifies it by creation
  date, point count and a random seed. Strokes from the web get a seed derived from their id, so a
  rebuilt stroke keeps the same identity.
- **The eraser removes whole strokes.** Strokes sync as whole rows, and a pixel eraser would cut one
  stroke into pieces with no shared format.

The iPad uses PencilKit, the browser uses perfect-freehand and the native Mac
canvas uses Core Graphics. They share coordinates but can draw different outlines.

### Undo across remote changes

![Matching strokes need no change. Append new pen ink to preserve undo. A changed stroke or a new highlighter beneath existing pen ink requires a redraw.](figures/ink-merge.svg)

PencilKit keys page undo to the drawing id. `InkMerge.plan` appends new strokes
unless a new highlighter must sit under existing pen ink. A marker-only canvas
can accept another marker. Missing, duplicated, unrecognised or restamped canvas
strokes trigger a redraw, which clears that page's undo. PencilKit has no public
in-place removal API. A private method that preserved the id crashed a test.

## Printed content: canonical artifacts

![The printed PDF, page actions and PencilKit drawing share coordinates. A tap can reveal a solution without moving the handwriting.](figures/page-layers.svg)

PadModel's `LayoutRevision` hashes content and page width, not the renderer's version, so an update never
reflows a page you've written on.
Devices reuse one printed layout per revision to keep ink aligned with
Markdown, [[KaTeX|katex]] maths, code, study blocks and HTML pages.

- **Mac.** `mac/PadSyncMac/Web/ArtifactMaker.swift` renders at page width
  using the web components built from `ios/renderer/` by `npm run build:ios-renderer`.
  Worker route `/api/artifacts/<rev>` stores the vector PDF and geometry, including block tops,
  tap regions (reveals, citations and “Work on it on its sheet”) and text
  runs for search and AI. A page is always one PDF page, however tall: past 14,400
  units it's drawn in strips, each cut at its own edges (`PageRenderer.onePage`). What's inside a closed
  drop-down is measured with no size, so it leaves no stray tap region.
- **iPad.** `Render/ArtifactView.swift` draws visible `CATiledLayer` tiles
  over a small full-page preview to bound memory and avoid blanks while
  scrolling. `PageActionsView` maps tap regions to controls that pass Pencil
  input through.
- **Missing HTML page.** `Render/PageMaker.swift` lays the page out on the iPad or iPhone with the Mac's
  renderer, so a new lesson needs no Mac and no network. It makes one page at a
  time in a hidden web view, the page on screen first, and drops the web view after 30 idle seconds.
  The result goes to the Worker, or waits until the device is online. If another device submitted first,
  use its layout.
- **While an HTML page is on its way.** `Render/PageSkeleton.swift` draws grey shapes where the page's
  headings, lines, boxes and pictures will be, in the page's own column. PadModel's `PageOutline` works
  them out from the HTML in one quick pass, along with the page's height (within about 5% on the
  pipeline's pages), so the notebook below hardly moves when the layout comes in over them. Never show the
  page's words in another layout first: they'd jump. Only a page that can't be laid out, or is still
  waiting after 8 seconds, shows its bare words, in that same column. Opening a notebook also fetches its
  other lessons' layouts ahead (`PrintedContent.warm`), so mostly the first one is waited for.
- **Any other missing page.** `Render/NativePageLayout.swift` uses the flow renderer
  and SwiftMath. First ink fixes that revision’s layout and submits it in the same way.
- **Offline.** Store artifacts in Application Support, outside Caches.
  Offline course downloads include them and their fold sheets.
- **Performance.** On iPad Pro, artifacts added no measurable scrolling or
  zooming overhead. Earlier snapshot bitmaps cost 8× the hitch time and 3×
  the memory (docs/native-app-plan-baselines.md).

A study block's Show chip (answers, reasons, definitions) opens a card over the page and never moves it.

### Writing room in a lesson

Drag a handle between the printed column and the pad with one finger. The guide
snaps to rows of paper. Lift to move the following blocks and their handwriting.
Double-tap the handle to fit the space to the working above it. Dragging up
takes back unused space. The Pencil can write straight across a handle.

A dotted line through the handle marks where a question starts or ends, across the
printed column and the pad. `PageLinesLayer` draws it under the ink here and in the Mac app.

**Settings → Writing → Add writing space automatically** starts on. Finish a pen
stroke on the pad within one row of the next block and the iPad adds three rows
after you lift the Pencil. A long stroke can add more. Highlighting, writing on the
printed text or an open answer, and reopening an old page leave the spacing alone.
The preference belongs to this device. The gaps themselves sync.

`LessonSpacing.swift` treats each gap as a blank opening. New layouts record
the breaks between lesson blocks. For older PDFs, it looks for whitespace
between text runs and keeps marked sources and problems whole. The original
layout and stored stroke points stay unchanged.

### Drop-downs open in the page

Tap a drop-down's line and what it holds opens under it in the page: a slide or an answer at the
column's width, with the pad beside it free, and a book's pages two across over the whole page.
Tap the line again to close it. Each line is a full-height row (44 units, `src/globals.css`) with an arrow
at its end, and takes a tap over at least 44 points on screen however far out you zoom
(`SectionView.action(at:)`). If you have written on what it holds, dots go into the pad from it in ink with a
pencil at the end. Inside a book's pages, a bar at the top names them, jumps between them and closes them.

Hint, Answer and Solution share the question's writing room. On the printed side,
each reply unfolds under its label. On the pad, `PageOpening` counts that height
at the question's bottom divider. This keeps separate lines of working together,
including strokes you add with a reply open. Any extra paper stays when you close
it. Double-tap the handle to fit it to your writing. At the last question, the
page grows only when the print or your handwriting needs more room.

On iPad, **Practise** opens the question in place. **New** asks the Mac for a
variation. The lettered tabs switch between versions, each with its own answer
and PencilKit drawing. **Try again** gives a version a second pad. **Earlier work**
returns to the first. **Original** returns to the printed lesson and its ink.

Open an answer and choose **Test a step** to pick a phrase or formula. The Mac
writes a multiple-choice question about that part. Tap a choice for feedback.
**Replace** asks for another check. You can delete a check or a generated version
and undo the last deletion. The original question stays in the lesson.

These actions need a full-size answer or solution row with readable text and a
loaded fold sheet. `PracticeSource.swift` pairs the row with its question.
`QuestionPractice.swift` keeps the versions, checks and pending job in the
iPad's local store. Generation needs a connection and AI on the Mac.
The practice drawings also stay on this iPad.

An artifact shows its page with every line closed and never changes. So a page with drop-downs has a
second one, its **[[fold sheet|fold-sheet]]**: the same page with every line open, made beside
the first and kept under a revision derived from it. `PageOpening` (`src/lib/page-opening.ts`,
PadData's `PageOpening.swift`, held together by `Golden/opening.json`) cuts the page at each open line and
puts that part of the sheet in between. `OpenedPage` draws the result into one PDF, so tiles, search
and actions work on it as on any artifact.

- **What's open** is a `fold` row for each line, so it's open on every device.
- **Ink keeps two places.** *Stored*, it's where it is on the closed page, or, when it's written on what a
  line opened, under that line's `fold` row with `y` from the top of what it opened. *Shown*, it's where
  that is with these lines open. Opening a line rewrites no ink: `shown(_:)` and `stored(_:)` convert as
  rows are read and saved, and every editor works in shown places.
- **A note that runs past a line** stays in one piece beside it. The row's `keep` lists the strokes, and
  `lead` leaves room above a book's pages.
- **A line without its sheet** still opens as you tap it. `FoldGuess` stands in for the sheet: the closed page with
  room under the line, about as tall as `PageOutline` works out from what the line holds in the HTML. A
  `PageSkeleton` shows those shapes in the room, with light passing over them. The `fold` row is saved at the tap,
  and ink written meanwhile stays by its line when the sheet comes. If the sheet can't be had, the line closes again.
- **Who makes the sheet.** The iPad makes it itself, a moment after you stop at the page or when you tap the line. A
  browser tab can't make one, so it lays the lines out from the page's own HTML. Offline course downloads include
  the sheets that exist.
- **Pages written on before rows** had small lines, which left everything lower on the page higher up. Such a page
  has `compactRows: true` in its section's data (`RowMove.markWritten`, once, as the iPad app starts) and is
  drawn the old way under its old revision. When the iPad opens its notebook it lays the page out both
  ways, waits until nothing is under your hand, and moves the ink with the words beside it in one
  transaction, a line of handwriting at a time (`RowMove`, `NotebookViewController.growRows`). Then the flag is
  `false`. If the two layouts don't match, the page keeps its small lines. The mark is stamped just after the
  page it's put on, so an edit made elsewhere that hasn't arrived still wins, and is marked as it's
  stored (`RowMove.remark`). Undo steps from before the
  move are dropped, and strokes restored from older page history return to their old height.
- **Page history** includes what's written on what a line opened, and names the line. The preview
  shows that line open, and restoring the writing opens it in the page.

Card faces and solutions use the native **flow renderer** in `Render/RichText.swift`, with
SwiftMath and padSync's colour macros. Rich chat answers use the same offline reader as the Mac.
`Chat/ChatAnswer.swift` keeps plain replies native and falls back to the flow renderer if the reader fails.

PDF pages are drawn by PDFKit from bytes fetched through `/api/pdfs` and cached on disk
(`PDFStore.swift`; the files themselves, `PDFFiles` in PadData). Rasters are capped in size, since a tall page at high resolution can exhaust
memory.

## The controls

The editor is full screen, with native versions of the web's iPad controls, driven by the iPad's own
synced device settings (`padsync.rail`, `prompts`, `gestures`, `lasso`, `tool`):

- Tap **Local** or **Server** in the corner to see how ink and scrolling reach the Mac.
  In **Settings → Sync** you can also change the connection or hide the button.
- **The tool circle**: one circle, at the middle of the left edge unless Settings → Writing docks it
  elsewhere, that grows into a dial (`Dial.swift`). The first ring picks *what*: a tool, Ask AI,
  Dialogue or More. The second ring picks *which*: that tool's colours and sizes, a prompt, or one of
  More's actions (Library, Contents, Page, New page, Redo, Undo).
  - The notebook title and page counter stay off the writing area. The circle stays at the same
    opacity as you write. Open **More → Contents** to jump to a page or return to your last position.
    More also says when edits aren't reaching the server (Offline, Signed out, Sync error).
  - **Page** opens in More's place, so the dial never grows past two rings: Delete, Paper, Layers,
    History and the moves, plus Material on a PDF's page and Paste when something was copied. What can't
    apply isn't there. The name under the circle says which page it's for. Moving the page leaves the
    ring open, and tapping More goes back.
  - Tap it and the dial stays open to be tapped. Hold or drag and it follows your finger, so a tool
    and its colour are one stroke. Both show the same layout.
  - A quick flick picks from the first ring only, however far it goes. The second ring opens to the
    finger after 0.15 s on an item, so a flick to Ask AI opens the prompts and never sends one.
  - Picking **Lasso** switches it between freehand and rectangle, and its icon shows which. It has no
    second ring. A held finger draws the lasso, so the Pencil keeps the tool it had.
  - A coloured ring around the circle shows what dialogue mode is doing. While the AI speaks, the
    circle is a stop button.
  - The iPad's browser version keeps its separate circles (chapter 5).
- **Finger gestures**: two-, three- and four-finger taps, double taps, and press-and-hold with a
  filling ring. Holding can start a lasso, with the magnifying lens.
- **The lasso circle**: Ask AI (fans out the prompts), and under ⋯ delete, duplicate, copy, and crop
  when a picture is selected. Copy keeps ink as ink, to place with a tap, and puts a picture of it on
  the system clipboard for other apps. A rectangle with no ink or picture in it copies that part of
  the page as a picture. Drag the dashed box to move ink, or its handles to resize it. The painter
  tool changes colours. Each edit is one undo step.
- **Apple Pencil**: double tap and squeeze follow Settings → Apple Pencil (previous tool, eraser, or
  the tools: a fan where the Pencil hovers, or the dial when it doesn't). Hover previews the nib. The
  last tool, colour and width are remembered across launches.
- **Pages**: the dial adds a blank page after the current one, moves pages, and deletes one at once. The
  note that says so offers Undo for five seconds, and a two-finger tap undoes it too. The section's ink
  stays in the store. **Questions only** is in Contents, and folds the notebook's other pages with it.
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

Courses open **By week** in both Grid and List. The latest week comes first.
Each heading shows the topic above its Overview, Lesson and personal notes.
The iPad and Mac share `LibraryWeek` in PadModel. A published notebook keeps
its assigned week after a rename. For your own notes, a title such as “Week 2
practice” puts the notebook in Week 2. **Other notebooks** comes last.
The course sort menu remembers your choice separately from folders and search.

Open a course in **Library** and tap **Sources**. Search by file or folder,
or show only **PDFs** or what's **Downloaded**. Quick Look opens the whole document.
Opening a document also saves it here. **Requires Mac** marks files that
come from the bridge, including recordings and larger PDFs. See
`ios/PadSync/Library/CourseSourcesView.swift`.

**Choose what to download.** Tap the arrow beside a file. For several, tap
**Select** in Sources, then tick files or a whole folder. Nothing else comes with
them. A downloaded recording or large PDF opens without the Mac. **Remove download** frees the space.
**Download notebooks** is separate. It gets the PDFs the course's notebooks are
drawn on and their page layouts.

After a Lesson with programming exercises syncs, open **Code practice** on the course.
The player and interpreters come with the app. You can work offline and sync answers later.

`ios/PadSync/Library/CourseOffline.swift` keeps the choice in this device's meta
and compares it with the files it holds. A chosen file that fails, or that the
Mac has since replaced, is listed as missing. Cancelling keeps completed
downloads. Identical files download once. A course downloaded before files
could be chosen keeps the files it already has.

**Make a notebook from a course PDF.** On iPad, choose **New notebook** in the file's
**…** menu, in the open document, or after ticking several PDFs (one notebook each).
It gets one page per PDF page, in the course's folder. `Importer.swift` draws the
pages on the downloaded copy, under the same `source-` id, so this works offline
and uploads nothing twice. A PDF of 50 MB or more is uploaded as the notebook's
own copy, which needs a connection. A file stays downloaded while a notebook is drawn on it.

**Choose where the slides go.** Making a notebook from a PDF, by **Import** or from Sources, first opens
`SlidesSheet`. **Left half** leaves the right half of each page to write on, over the paper you pick.
**Full width** fills the page. The sheet starts from your last choice. A PDF shared from another app,
or opened while a notebook or Sources is on screen, uses that choice without asking. Books keep their
notes margin.

**Change it later** in **Page → Paper**, for this page or all of them. Its two pictures show the
page with your writing at both sizes. `SlideLayout` in PadModel (a port of `src/lib/slide-layout.ts`)
decides where everything goes:

- Writing on the slide grows or shrinks with it, so it stays on the same words.
- Notes elsewhere keep their size and move together: from beside the slide to under it, and back.
  `pdf.notesShift` remembers how far. If they no longer fit beside it, they stay under it.
- The page gets longer when it has to.

`SlideStep` in PadData saves each page in one transaction, and one Undo reverses every page.
**Page history** keeps strokes as they were saved, so restoring one from before a change brings it
back at its old size and place.

**Preview study pages** is in a job on the iPhone. It reads changes from the job's
[[workspace]]. During an active run you can approve, hold or reject a ready page.
Drafts still await checks. Existing notebook changes need review in Sources.
Disputed handwritten solutions are reviewed on the Mac or the web.

`CourseDraftView` uses a nonpersistent web view. Drafts have scripts disabled.
Only explicitly opened study activities can run inline scripts. The viewer blocks
external resources and navigation into the signed-in app.

## Handwriting recognition

`Handwriting.swift` reads ink with Apple's Vision framework, entirely on the device. It powers
handwriting search in the library and sends recognised words along with the picture when you ask the
AI about ink. Maths and diagrams read poorly, so the picture remains the source of truth. Images for
recognition are size-capped to keep memory bounded.

## Asking the AI from the iPad

![An online iPad prompt tries the last focused thread for up to 12 hours, then the most recently updated active chat, then a new chat. The 10-minute limit only affects open-chat status.](figures/chat-target.svg)

The iPad uses `chatfocus-<device>` [[presence]] rows for two different decisions.

- **Where to send.** `targetThread()` in `ios/PadSync/Controls/Prompts.swift`
  tries the newest focus under 12 hours old, first in the unarchived list and
  then by thread id. If unresolved, use the notebook's most recently updated
  unarchived thread or create one on the default model.
- **Whether a Mac appears open.** `PadSync/Chat/MacChat.swift` requires another
  device's focus to be under 10 minutes old for receipts and dialogue status.
  The web panel refreshes every 5 minutes (`src/lib/chat-handoff.ts`).

The iPad reads the saved chat model while finding the conversation. When one
is set, the prompt uses that provider, login, model and effort for this turn.
The conversation keeps its history and tool switches. Without a saved model
the existing chat keeps its model, and a new chat starts on Claude.

For **Screen** and lasso prompts the iPad draws just the requested area. It
draws printed content from the lesson PDF, even if the screen tiles have been
discarded, then adds the handwriting. If the picture is solid black, it tries
again at half scale. If that fails too, it stops and tells you nothing was sent.

After a successful online turn with files from `AskBundles`, the iPad attempts
to save `chatping-<device>` so the Mac can show the thread.

The iPad says nothing about a prompt that went through. Only a queued or failed one leaves a
note. The reply appears on the Mac: with this notebook open there, the ping switches it to that chat
and opens a hidden chat panel. A Mac that ignores the ping looks like a prompt that never sent. Check
`MacNotebookModel.observePrompts` in the Mac app and `latestChatPing` in the browser.

Offline, `AskOutbox` freezes the request and retries with the same
[[idempotent]] client request id. It reuses a known thread or creates one
with a separate stable request id. If the iPad was offline before it could read
the saved model, it resolves that choice on reconnect. Outbox replay sends no `chatping`.

**Structured jobs** (a card the web app asked for from a lassoed mistake) are completed by `JobCollector`,
which polls the job while the app is in front and fills in the draft card when it's done.

## The old web screens

`LegacyMigration` opens a hidden WebKit page at the old origin and runs a
local reader script. It merges rows, history and queued work into the native
store, then copies missing PDFs individually. The local receipt skips unchanged
storage after a complete run. A newer source, a new receipt version or an
incomplete PDF copy can trigger another pass on that device.

## The share extension and the widget

![The share extension puts the file in the app group. The foreground app imports it and removes it only after the notebook is saved.](figures/share-inbox.svg)

- **Share sheet.** `PadSyncShare/` gives each shared PDF a unique name in
  the [[app group|app-group]] inbox. On foregrounding, import natively and
  remove only after save. Files → Open in padSync also accepts PDFs and
  EPUBs directly.
- **Widget** (`PadSyncWidget/`): the notebooks edited last, from a list the app keeps in the app
  group. Tapping one opens it in the editor.

## On the iPhone

The three tabs are Cards, Capture and Jobs. `PhoneShell` in
`ios/PadSync/Shell/AppShell.swift` places Library and Settings under Account on Cards.

- **Cards** first: review one card at a time by gesture (tap for the answer, swipe left for Again,
  right for Good, with haptics and an Undo), with session goals and a summary; approve the AI's new
  cards by swiping, or hold to ask for a change. Every answer is saved on the phone at once, offline
  too. When the iPad shows the deck, the phone can drive it as a remote.
- **Capture** accepts photos, document scans and voice notes. Pick a page or use the
  suggestion from the iPad or Mac. If none is available, Quick captures collects them.
  The destination is fixed at capture time. An id derived from the capture prevents
  duplicates after a retry. Move lets you correct a destination after saving.
- **Jobs** shows the account’s active work and 30 recent completions, failures
  and cancellations. Search by course, notebook or question. A background helper
  can stay active after the lead finishes.
- **Library** opens a read-only notebook reader. Follow a notebook link to get there directly.
- **Reminders** (`CardReminders.swift`): off until turned on in Settings, which is the only place
  that asks for permission. One reminder a day when cards are waiting, with Review now and Remind
  me later; the badge shows how many, kept current by a background refresh.

The iPad browses and edits cards and can display them for the phone remote. Remote
commands are live socket messages. After a disconnect, the phone discovers the display
again. Ordinary solo review saves locally and can sync later.

### Start and control jobs

Sign in to the same account on both devices. In **Jobs**, tap **+**, choose a
course and pick **Scan folder**, **Process pending files** or **Process selected files**. Choose the desktop
that holds your course settings. **Mac app** is the default. **Desktop browser**
uses a signed-in desktop tab. The bridge runs on the Mac in either case.
A request can wait for the desktop even after you put the phone away.

Before you start, Jobs shows whether the Mac bridge has been active in the
last two minutes. For processing, it counts new, changed and failed files
in the phone’s synced copy. The count and picker both leave out textbooks
and files marked supplementary. The desktop applies its own week and file filters,
so the final count can differ for **Process pending files**.

For a specific set, tap **Process selected files → Choose files**. Search by
name, folder or status. **Pending** shows work still to do. **All files** also
lets you reprocess a file. **Select all shown** applies to the current search.
Check **Selected**, tap **Done**, then confirm the file count on the start button.
If a file changed, disappeared or became supplementary, the run waits for you
to review the selection. **Remove unavailable selections** keeps your other
picks. Choose a replacement in **All files** to include the new version.

| In Jobs | What you can do |
| --- | --- |
| Waiting, uploading or queued | Check which desktop is needed or cancel the request. |
| Course run | **Pause** below the progress bar lets active calls finish. Resume, change the model or limits for this run, retry a blocked call or ask for one retry of failed files during reading. |
| Upcoming pages | Choose a week to write next, skip or restore it, or change instructions for remaining weeks. In the preview, use **Reject**, **Hold** or **Approve** at the bottom of a checked revision. |
| Chat or AI task | Cancel the job. |
| Helper in a chat or course run | **Stop helper** asks the bridge to stop just that helper. |
| Failed scan or processing request | **Retry** fills in the course, action and desktop. A selected-file request keeps its selection for review. A pending-files request uses the files still pending. |
| Finished | Check the outcome. Open Sources on the submitting desktop for plans or changes that need review. |

Open **Files in this run** to search paths, week assignments, page ranges and
individual results. **Scan results** lists discovered and skipped files.
**Activity** shows active calls, their models and elapsed time, recent steps
and messages from the Mac. Details depend on what the Mac has reported.
Expand **Model, usage & timing** for reported calls, tokens and timestamps.
**Change model** marks the selection with a checkmark when the run identifies
a single model and login. An override applies to upcoming calls.

`PhoneJobs.swift` reads short summaries while Jobs is visible. It groups
socket hints and refreshes after each command. Pull down to refresh manually.
A failed refresh disables commands until the phone reconnects. The phone
never saves commands for offline replay. Cancelling leaves already published
pages in place. See [Courses and the pipeline](#md-courses-and-the-pipeline)
for how the desktop picks up a request.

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
