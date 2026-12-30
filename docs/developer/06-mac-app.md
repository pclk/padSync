# The Mac app

The Mac follows the iPad, manages materials and runs the conversation. Its normal
window uses SwiftUI and AppKit. The separate [Mac bridge](#md-the-mac-bridge-and-ai-jobs)
runs AI jobs. Start with `mac/PadSyncMac/Shell/MacShellView.swift` to find the view
for a route and `mac/PadSyncMac/App/MainMenu.swift` for keyboard commands.

| Surface | What runs there |
| --- | --- |
| Native window | Library, Books, Cards and approvals, Chats, notebook reading and text/image editing, Sources, Settings, imports, result review and this guide |
| Document views | PDFKit, AVKit, native rich text and isolated web views for content such as interactive activities |
| Background web service | Shares course processing, revision requests, forecasts and writing preferences with the web code |
| Write on This Mac… | Opens the web notebook editor in a scoped [[WKWebView|wkwebview]] |
| Browser tab | Runs the independent React app. It can sync with the native store through the Worker. |

Full Web Mode remains available for compatibility and testing. The Debug harness
can start it with `-webShell`. For pen, highlighter and eraser tools use **Write on This Mac…**.

## Native sync and system integrations

The native store keeps its own [[WebSocket|websocket]] even when the web editor
is closed. Hidden browser tabs close their sync socket. The app parks loaded web
views to limit throttling. *Keeping the page awake*, below,
has the timings.

When **Jobs** on iPhone requests work from **Mac app**, `MacAppModel`
starts the background web service if needed. If the cached service predates
file selection, the Mac updates it before checking for requests. The native
window stays on the current screen. The service prepares the course inputs, collects the
result and keeps the desktop’s usual review rules. The shared web view uses
`inactiveSchedulingPolicy = .none` so its job and sync timers can run even
before the view is attached to a window. Document previews keep their own settings.

**Settings → Advanced → AI on this Mac** includes **Course access** for each
bridge token. A `/course` request or external agent can wake the same background
service as the phone. The service waits for sync, claims one request and uses
`src/lib/course-automation.ts` for the course action. Automated jobs keep the
normal collector awake, including follow-up writing jobs.

The Dock badge counts pending card approvals. When the app is out of view,
notifications report completed jobs, replies and cards awaiting approval.
The menu bar shows bridge status, detected AI tools and setup controls.
The app also handles `padsync://` links, [[Handoff|handoff]] from the iPad editor
and dialogue audio without a click.

## How the app is put together

![The Mac window combines SwiftUI navigation and chat with an AppKit notebook canvas. MacStore receives edits independently of WebKit.](figures/mac-shell.svg)

The window controller hosts `MacShellView`. `AppDelegate` provides the store,
notifications, menus and Handoff outside notebooks. Live ink works before
`WebController` starts. Web tools use `padsyncMac` for notices,
`padsyncMacArtifact` for printed layouts and `padsyncMacNative` for PDFs.

| Path | What's there |
| --- | --- |
| `project.yml` | The [[XcodeGen|xcodegen]] project description, linking `GRDB`, `PadModel` and `PadData`. |
| `Config/Base.xcconfig` | `PADSYNC_HOST`, `PADSYNC_SYNC_HOST` and the bundle id. A team in `Config/Local.xcconfig` is needed only for Handoff. |
| `PadSyncMac/App/` | `AppDelegate` (start-up, links, Handoff, menu actions), `MainMenu`, `Server`, `Links`, `Notifier`. |
| `PadSyncMac/Data/` | `MacAccount` (Keychain PKCE `Session-Token` + WebKit cookie fallback), `MacStore` (GRDB `AppDatabase`, `SyncEngine`, `SyncSocket`, live `ink`/`view` frames, native pending-card badge). |
| `PadSyncMac/Shell/` | `MacAppModel` (routing and history), `MacShellView` (sidebar and adaptive content) and `MacHandoffModel` (where another device left off, for the sidebar's iPad row, *Continue* and **Go → Resume iPad session**). |
| `PadSyncMac/Palette/` | ⌘K. `PaletteCatalog` makes the rows, `PaletteMatcher` scores them, `PaletteSearch` and `PaletteLookup` find pages, cards, chats and help, `PaletteActions` changes things, `PalettePlan` asks the AI for steps, `PaletteRoutine` keeps routines and `GlobalPalette` opens it over other apps. |
| `PadSyncMac/Library/` | `MacLibraryModel` and `MacLibraryView` (Library, Books, Recently Deleted, native PDFKit/EPUB import), drawn to match `src/components/Library.tsx` and `Bookshelf.tsx`: page previews (`MacThumbnails`, Quartz, cached per edit in `~/Library/Caches/padSync/thumbs-2`), Courses/Folders/Notebooks groups on one grid of up to three columns (`LibraryLayout`), selection with its action bar, Move/Cut/Paste/Group, drag onto folders, delete with Undo (`MacLibraryActions`), and the dialogs in `LibraryDialogs`. Searching is ⌘K's: ⌘F in the Library opens it. |
| `PadSyncMac/Design/` | `PadTheme`: the web's palette (`src/globals.css`, light and dark) and its cards, buttons, fields, segmented controls and dialogs in SwiftUI. Native screens use these, not system defaults, so they look like their web pages. |
| `PadSyncMac/Render/MacPaper.swift` | Every paper pattern, colour, line weight and size of `src/lib/paper.ts` (as `ios/PadSync/Notebook/Paper.swift`), for the New notebook dialog, previews and `QuartzRenderer.drawPaper`. |
| `PadSyncMac/Cards/` | `MacCardsModel` and `MacCardsView` (FSRS Review, keyboard Approval Queue, Browse/Edit). |
| `PadSyncMac/Render/` | `MacRichText` (native Markdown, `SwiftMath` LaTeX, color spans, callouts, code blocks, tables, and lazy sandboxed `InteractiveWidgetWebView`). |
| `PadSyncMac/Chat/` | `MacChatClient`, `MacChatModel`, `MacChatView`, and `MacDialogueEngine` (audio capture and local speech through `LocalSpeech.swift`). Rich replies use `ios/PadSync/Chat/ChatAnswer.swift`, shared with iOS. `ConversationScroll` lays the whole chat out and is the only thing that moves it; `AnswerPages` measures replies before they show and lends a loaded page to the ones near the view. Interactive widgets keep their own isolated views. |
| `PadSyncMac/Settings/` | `MacSettingsModel` and `MacSettingsView` (`⌘,`) manage local appearance, library and notebook preferences, synced AI models and sub-agents, Canvas status and bridge tokens. `MacTimingSettings` edits shared sync presets and timings for admins. Native gesture and lasso controls configure this Mac’s web editor. |
| `PadSyncMac/Sources/` | `MacSourcesModel` and `MacSourcesView` (GRDB course sources, direct-from-disk `PDFKit`/`AVKit`/`MacRichText` preview, Pipeline job runner & watcher). `MacSourceInspection` shares the browser’s week assignments, PDF ranges and file checks through the same job service. |
| `PadSyncMac/Notebook/` | `MacNotebookModel`, `MacNotebookCanvas` (windowed `NSScrollView`, `CATiledLayer`, saved and live Core Graphics ink), `MacNotebookEditor` (image and text edits) and `MacNotebookView` (chat split and Quartz vector PDF export). |
| `PadSyncMac/Web/` | `WebController` (lazy scoped web view), `ArtifactMaker` (canonical layouts for iPad), `NativeBridge` (`padsyncMacNative` PDFKit/Quartz offloads) and `QuartzRenderer`. |
| `PadSyncMac/Window/MainWindowController.swift` | Window modes, parking, focus and visibility. |
| `PadSyncMac/Bridge/` | Reading the bridge's status and steering it. |
| `PadSyncMac/Debug/TestControlServer.swift` | Debug builds: the control server the end-to-end checks drive. |
| `PadSyncMacTests/` | Unit tests (`BridgeTests`, `LinksTests`, `WebTests`, `NativeBridgeTests`, `HybridShellTests`). |

## The page and the app

`WebController` injects `window.padsyncMac` and the matching message handler.
`src/lib/mac-app.ts` checks for both. Without them the browser uses its own
focus and visibility and skips native notices and badges. The native store
manages its own card count and live changes independently.

For notices and badges the page uses two messages.

- `{type: "notify", kind, id, title, body, path?}` asks for a notification. `notifyMac` sends it
  only when the window isn't the one with the keyboard (the app keeps `window.padsyncMacFocused`
  current and fires `padsync-mac-focus`), so a notification never appears over padSync itself.
  The app accepts only the three kinds, and a `path` only on this site.
- `{type: "badge", count}` sets the Dock badge; it's sent only when the number changes.

Three places in the web app ask for notifications:

| What | Where | Kind |
| --- | --- | --- |
| A reply in the open chat finished or failed (not one someone stopped) | `useChat.ts`, through `finishedReplies` | `reply` |
| Background work finished: course jobs, card drafts, imports | `showNotice` in `course-jobs.ts`, the stream those notices already go through | `notice` |
| More cards are waiting for approval than before | `MacApp.tsx`, mounted by `AppShell` only in the app | `cards` |

Only the chat the Mac has open is watched for replies. That's also the chat the iPad's prompts reply
in ([The iOS app](#md-the-ios-app), "Asking the AI from the iPad"), and clicking the notification
just brings the window back, still on that chat.

## Keeping the page awake: parking

![A parked Mac editor keeps its socket and polling. A hidden tab closes the socket and can still poll. Drawing, following and publishing chat focus require a visible page.](figures/visibility-gates.svg)

In `src/lib/mac-app.ts`, `pageAwake()` evaluates `pageShown() || keepAwake()`.
Only the Mac app enables `keepAwake()`.

- `sync-socket.ts` suspends the socket when `pageAwake()` is false. `sync.ts`
  still schedules HTTP polls at the hidden interval, subject to idle backoff
  and browser throttling. Course and chat updates also consult `pageAwake()`.
- Drawing, follow animation and `publishChatFocus` require `pageShown()`.
  A previously published focus can still route an [iPad prompt](#md-the-ios-app).

`MainWindowController.park` sends the window behind others, transparent and
click-through (`alphaValue = 0`, `ignoresMouseEvents`). Parking excludes it from
Mission Control, window cycling and the Window menu. WebKit still considers it onscreen, avoiding
throttling. The page receives `padsyncCovered` and `padsync-native-cover`,
an event named for the hybrid iPad app. Restore via Dock, menu bar, notification, link or Handoff.

Measured on macOS 27 in December 2026, with a test page that received a socket
message every 500 ms and ran a 250 ms timer:

| Window | Timers | Frames | Socket |
| --- | --- | --- | --- |
| In front | as asked | 60–85 a second | on time |
| Minimised, covered or hidden, first 4 minutes | at most 1 a second | none | on time |
| Minimised, after about 4 minutes | gaps up to 11 s | none | held, then delivered in a burst when shown |
| Covered, with occlusion detection off | as asked | 60 a second | on time |
| **Parked** for 5 minutes | 1 a second after the first minute | about 30 a second | on time |

| You do | The app |
| --- | --- |
| Click the yellow button, ⌘M or Window → Minimize | Parks the window (`ParkingWindow` overrides minimising) |
| ⌘H (padSync → Hide padSync) | Parks the window: hiding the app would put the page to sleep |
| Click the red button or ⌘W | Parks the window; padSync keeps running |
| Any of these in full screen | Leaves full screen first, then parks |
| Click the Dock icon | Brings the window back |
| ⌘Q | Quits; only then does the page stop |

A covered window is handled by WebKit's private `_setWindowOcclusionDetectionEnabled:`, turned off
for the web view (`Occlusion.turnOff`). The app checks that the method exists first: if a macOS
update removes it, a covered window is throttled like a minimised browser tab, and nothing else
breaks. The app also holds a `ProcessInfo` activity so macOS doesn't nap its own timers.

The cost of parking: no minimise animation or Dock thumbnail, and the page runs until you quit.

## The bridge in the menu bar

The bridge stays a Node program run by [[launchd]] ([The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs)):
it has to run with no window open. The app only shows and steers it (`PadSyncMac/Bridge/`):

- **Where it is**: the installed agent's plist (`~/Library/LaunchAgents/sg.padsync.bridge.plist`)
  names Node and the script exactly; before it's installed, you choose the padSync folder once.
- **Status** comes from `node bridge/padsync-bridge.ts status --json`. It checks
  the agent, token and available AI tools. The menu refreshes every minute.
  Reopening it within 30 seconds can reuse the previous result. Choose **Refresh
  Status** to force a check after changing a login.
- **Set Up AI on This Mac…** creates a device token with `POST /api/tokens` using
  the native session or the signed-in web view. Setup receives it through standard
  input and installs the launch agent.
- **Restart AI on This Mac** restarts the agent. Wait for active jobs to finish first.

## Links and Handoff

![Handoff contains a notebook id, page id and web address. The Mac app opens the native destination. Without the app, Safari opens the address.](figures/handoff-route.svg)

`Links.swift` turns external links and Handoff into paths. `MacAppModel` opens native destinations
and passes web destinations to `WebController`. Web Mode uses `padsyncNavigate` to change pages.

| From | Opens |
| --- | --- |
| `padsync://notebook/<id>` | the notebook (the same links as the iPad's widget) |
| `padsync://notebook/<id>?section=<id>` | the notebook at that page |
| `padsync://cards?notebook=<id>&tab=cards&card=<id>` | the selected card in Browse (also accepts `tab=browse`) |
| `padsync://library`, `cards`, `settings`, `sources`, `doc` | that screen |
| `padsync://open?path=/…` | any path on the site |
| Handoff from the iPad's notebook editor | the notebook at the page the iPad shows |

While a notebook is open, `ios/PadSync/Notebook/Handoff.swift` publishes its
id, page id and Safari fallback URL. Native Handoff requires the same signing team.

## Editing images and text on the native canvas

Click a page and press ⌘V, drop an item, or use **Paste onto Page**, **Add Text Box…**
or **Insert Image…**. `MacNotebookEditor.swift` holds the selection, draft and undo
history across recycled page views. `NotebookGeometry.swift` maps edits back to
section coordinates. Move, resize, duplicate or delete an item, edit text and font
size, or crop a picture. Applying a crop replaces `src` and the picture frame.
Select a picture and press Space, or choose **View**, to see it larger.

After a paste, the picture stays selected so you can adjust it. If the Mac is
following the iPad, the next iPad scroll clears the selection and moves the page.
You can skip **Done**. The page stays still while you drag, resize, crop or
preview the picture.

`NotebookObject.swift` limits the encoded image URL to 1,100,000 bytes. The editor
rejects text payloads over 6,000,000 bytes. Each completed edit validates the live
notebook, section and item version in the save transaction, then requests edit sync.
Undoing an insertion writes a tombstone. A stale edit cannot overwrite another
device's work. See `mac/PadSyncMacTests/NotebookEditingTests.swift`.

## Working in the native window

- **Help → Help and Developer Documentation** opens the offline guide in `MacTools.swift`.
  The app loads bundled Markdown off the main thread on first use and caches
  the chapters and sections in memory. Search filters whole chapters.
  `MacGuideFigure.swift` resolves illustrations inside the bundle. Select a figure
  for a larger view and its description. Both work offline.
  Rebuild and install after edits to refresh this copy. The browser's `/doc` updates
  with the site deployment.
- **Navigate** with ⌘K, described in *Finding and doing things with ⌘K* below. ⌃⌘S toggles the sidebar.
  ⌘[ and ⌘] step through history, including folder and deck selections.
  Drag the gap beside the sidebar to resize it on any screen, or double-click the gap for the
  standard width. In a short window Library, Cards, Chats and Books scroll with the collections.
  Settings stays in reach below them. `ShellResizeTests` checks both in a real window.
- **Library** keeps top-level notebooks in the grid. **Continue** shows shortcuts into
  other folders, skipping pinned notebooks. **All recent** includes the whole library.
  Blank notebooks use a title cover until content arrives. A cover you choose stays in place.
  Other cards show the top of the first page. If no device has laid out a printed page yet, the Mac does it for
  the card (`MacThumbnails`), and a preview still missing its page is never kept as finished.
  In a short window the cards show less of the page, so their titles stay in view (`LibraryLayout`).
- **Selecting** follows Finder in Gallery, List and Preview: a click selects, a double-click or
  Return opens, ⌘-click adds or removes one and ⇧-click takes a range. An item's ⋯ and a right-click show
  the same menu. It acts on the whole selection when the item is part of it. The selection's actions, Undo and a
  pending move show in the footer, which covers no items. The grid answers every click on a card or row itself
  (`LibraryDocumentView`), and the actions live in `MacAppModel`, so each way in gives the same Undo.
- **Archive** a folder by right-clicking it in the Library or the sidebar. Select several to archive a
  semester at once. `LibraryArchive.swift` lists them with **Unarchive**.
- **Courses** open on **Overview**, with the course notebooks and the usual Library sidebar.
  Notebooks are grouped by teaching week, the latest first, in Gallery, List and Preview
  (`LibraryWeek`). The week comes from the notebook's `doc`, or from a title that names one week.
  Notebooks without a week follow under **Other notebooks**. **By week** in the sort menu is the
  courses' own setting, so choosing another order there leaves the rest of the Library alone.
  Switch to **Sources**, **AI activity** or **Study** above the course title.
  The path, tabs and title stay in place as you switch: both screens use `LibraryBar` and
  `CourseHeader` (`CourseHeader.swift`). Only the buttons on the right change.
  The gear opens the course settings. **Study** has Topics. The **⋯** in **AI activity** opens the
  inspector and the run log. A proposed change to pages you already have adds a count to **Sources**,
  where **Preview changes** opens it. Without one there is nothing to review and no tab for it.
  Right-click a course in the sidebar to open **Sources** directly. ⌘K → **Sources** returns to
  the last course, and a week's name there scrolls to that week. The amber number beside a course counts
  its new, changed and failed files
  (`MacSourcesModel.pendingFiles`). A spinner replaces it while a job runs.
  With **By week** selected, **Code practice** appears below each week's notebooks when
  a published Lesson has runnable exercises. **Resume** opens the most recent unfinished
  attempt. Otherwise the row offers the next set to **Start**, or **Review** when all are
  complete. Click the set count to see all the week's exercises and their progress.
  The course menu keeps any sets without a matching week and lists all sets in other
  sort orders. Checked Lesson previews also open the player.
  **Sources** lists every file under its teaching week, the latest first, in the rows of the Overview's list
  (`MacSourceList.swift`). There is no week to choose first. Each week's heading opens its **Overview** and
  **Lesson**, and its tick takes all its files. Under **No week yet**, **Sort with AI** checks the
  visible files against the course schedule. Use search to narrow the list. Open a file’s **⋯ → Set week**
  to see the match or change it. Textbooks and the syllabus follow under **Whole course**.
  A course with more than four weeks has a row of week numbers to jump by.
  The list opens at the latest week the next run would read. Only files that are new, revised, failed or
  missing carry a label, and filters for those appear above the list. Drop files on the list to import them.
  **Scan folder** and **Select all files** are beside the course title.
  **Next run** says what is ticked and for which weeks. With nothing ticked it shows only the course
  defaults, or offers the files that wait. Ticking never starts a job.
  When the reader needs topics for a new week, **Next run** says which weeks. Press **Process** once
  to create the missing topics from the selected files and write the pages. Existing topics stay in place.
  **Overview** is separate. **Lesson** selects both **Notebooks** and **Activities**. You can also tick
  either one by itself. With only **Activities** selected, the run works from the saved Lesson of a ticked
  week without rereading files. **Update Activities…** in a week's **⋯** does the same with nothing ticked.
  The AI decides which sections would benefit from practice. Review all the proposed activities together.
  The model, effort and processing preset are course defaults. **Settings** opens the full course settings,
  including source scope and publishing.
  A week's **⋯** also edits, rebuilds or rewrites its lesson with usage estimates, works out its topics again,
  and moves a page and its annotations to **Recently Deleted** after confirmation.
  **Topics** looks for additions across the course and updates page layouts. The run log starts with
  **Last course update**, its results and source notes. File errors stay visible in Sources.
  **Preview changes**, above **Next run**, opens the next proposal waiting and names its week.
  Run previews remain in **AI activity**.
  When signed in, the app also uploads scanned course PDFs under 50 MB each.
  It checks the file against the scan first. This runs on launch, on reconnect
  and after a scan, independently of notebook import options.
- **Import** with ⌘I. PDF imports go to the server, so the iPad can open them while this Mac is
  off. In **Import options**, preview a batch or turn that off to keep the originals on this Mac.
  **Slides** there puts a PDF's pages on the left half with room to write beside them, or at full
  width. ⌘I and dropped files use what you chose last. Change a notebook's slides later on the iPad.
  An import made offline is saved here and sent once the Mac reconnects. `MacPDFUploads.swift`
  also sends PDFs imported before this was the default. A single PDF can become a problem sheet
  with paired solutions. Notebook entries, extracted text, HTML and EPUB content still sync
  when signed in. EPUBs go to Books.
- **Read** with the page and the chat under the notebook's bar, which stays in view. ⌘J
  shows or hides the chat. ⇧⌘F filters Contents by title or page number, over the page. Page previews
  use the canvas cache. **Fit Width** keeps
  the page edges visible as you resize the window or toggle Chat. Manual zoom turns it off.
  Chat remembers its width. Resume restores the page,
  offset, conversation and selected ink. Recordings open at the saved time with playback
  paused. If a recording is unavailable, you can retry it without leaving the page.
- **Follow the iPad** in the reader. `NotebookFollow.swift` interpolates timestamped
  positions received through the server across page boundaries. Click **Local** or **Server**
  beside **Follow iPad** to change the connection. With **Notebook connection** set to
  **Automatic** in **Settings → Performance**, a nearby iPad can send ink and scrolling at
  up to 120 updates per second and fetch shared PDFs from this Mac. The orange outline shows which part is on
  the iPad. The chat starts with that part, wherever this window has scrolled
  (`MacNotebookModel.iPadScreen`). Scroll here to pause following, then use Resume to rejoin it.
- **Type from the page** to ask a question. A letter or digit opens Chat and goes at the end
  of the draft. If the iPad is in this notebook, the Mac resumes following it. Text fields
  and keyboard shortcuts keep their usual behaviour. Check the [model choice](#md-chat-sub-agents-and-voice)
  and press ⌘Return to send.
- **Prompt from the iPad** and read the reply here. The notebook switches to the chat the prompt
  went to and shows the chat if it was hidden. What you were typing stays in the box.
- **Review AI results** in the chat. Inspect proposed card and page changes before applying
  them. If another device edited an item, reload the review before trying again.
- **Adjust writing space** by dragging a handle between a lesson and the pad.
  Double-click to fit the working above the handle. The next block and its
  writing move together here, on the iPad and in the browser.
- **Open a drop-down** by clicking its line. What it holds opens in the page, here and on the iPad
  ([The iOS app](#md-the-ios-app), “Drop-downs open in the page”). Hints and answers
  use the writing space already beside a question. Extra paper stays after you close them.
  While you're inside a book's
  pages, `NotebookBookBar.swift` shows under the top bar: their numbers to jump between, and Close.
- **Export as PDF** with ⌘E. After each page that has drop-downs comes a page with all of them
  opened. A missing PDF or failed page stops export so you can retry without saving an
  incomplete document. `MacPDFPageCache.swift` serialises
  drawing for each PDF document.
- **Account** offers sync recovery and **Manage devices**. Signing out another device stops
  sync there and leaves its local notebooks in place.

### Finding and doing things with ⌘K

⌘K finds anything in padSync and acts on it without leaving the keyboard. It's part of the Mac app.
In a browser tab, ⌘K still switches chats, because the rest needs the native store and screens.

With nothing typed it shows what this screen offers, what you used last, what needs you now (cards
due, the next exam, running jobs), your routines and the places to go. As you type:

- **Every word must match something**, in any order: `linalg w5` finds Week 5 of Linear Algebra.
  Initials, word parts and small typos count. A number is exact, so `w5` never finds Week 15.
- **What you use comes first.** Each pick raises a row, and half of that fades every two weeks.
  The row you picked for the same words last time leads. This is kept on this Mac.
- **What has to be looked up is listed below** what was already there, so the selected row doesn't move
  when pages, cards, chats and help arrive a moment later.

| Key | What it does |
| --- | --- |
| Return | Opens or runs the row |
| Tab | Searches inside a course, folder or notebook |
| → | Lists what else you can do with it: rename, move, export, delete, open on the iPad |
| ⌘Return | Asks the AI what you typed |
| ⌥↑ and ⌥↓ | Move between groups |
| Esc | Goes back one step, then closes |

Archived folders, their notebooks and pages, and those notebooks' chats and cards stay out. Press Tab on
**Archive** to look in there, and → on a folder to archive it or bring it back.

You can also type the whole thing: `page 12`, `new notebook Week 7 in Linear Algebra`,
`new card What is a basis? | An independent spanning set`, `move to Archive`. Changes happen at once
and offer **Undo**. Anything that uses the AI first says what it sends or runs.

**Pages.** `PaletteSearch.swift` keeps the title, printed text, typed notes and handwriting of every page
in `~/Library/Caches/padSync/search.sqlite`. It reads only pages that changed, shortly after launch,
every three hours and whenever ⌘K opens. Apple's Vision framework reads the handwriting on this Mac,
one page at a time, and stops in Low Power Mode or when the Mac is hot. Ink from the last five seconds
waits, because you're probably still writing. The file is a cache: delete it and it's made again.

**Do this with AI.** Type an instruction such as `file all week 3 notebooks in Archive`. The app sends
the names of your folders and notebooks, not their contents, as an `ask` job. The AI answers with a list
of steps from a fixed set: make, move, rename, archive, delete, open, review, or run a listed command.
`PalettePlan.read` drops every step that names something it wasn't given. You choose which steps to keep,
the app carries them out itself, and one Undo takes them all back.

**Routines.** Press → on a row and choose **Add to a routine…** to run several rows one after another.
**Start studying** is built in: it opens the last lesson you were in with its chat beside it, and mentions the
cards due.

**From any app.** ⌥⌘K opens the same list in a small panel over whatever you're using. Choose another
shortcut, or none, in **Settings → Keyboard**. A change that doesn't need the window leaves you where you
were and shows its Undo in the panel.

**On the iPad.** **Open this page on the iPad** saves a request the iPad follows once. A notebook's
⋯ menu in the Library, a book's, and an open notebook's have the same command. See
[Sync](#md-sync), "Presence and following".

`PaletteTests` covers matching, order, keys, the page index, plans and routines.
`scripts/two-device/mac-app.mjs` finds, renames, undoes and opens a notebook with real key events.

`MacFileCodec.swift` runs the shared file parsers from `mac/reader/tools.ts` in JavaScriptCore.
HTML uses an isolated DOM with network access blocked. The Mac writes accepted items to
its native store. The background job service handles revision requests, sync forecasts and
preferences that belong to the optional writing editor.

## The rest of the window

- **Menus**: ⌘1 Library, ⌘2 Cards, ⌘3 Cards to Approve, ⌘4 or ⌘, Settings, ⌘R reload, ⌘[ and ⌘]
  back and forward, ⌘0, ⌘+ and ⌘− page zoom, and the standard Edit menu so typing, undo and copy
  work in the page as in Safari. In native mode, **Reload Page** also activates a waiting
  update for the hidden course service. Its usual update banner is out of sight.
- **Downloads** (PDF exports, worksheets, returned files) go to Downloads without overwriting
  anything, and bounce the Dock's Downloads stack.
- **Links to other sites** open in the default browser.
- **In a web view**, dialogue audio plays without a click (`mediaTypesRequiringUserActionForPlayback = []`), and
  the microphone is granted to padSync's own pages only; macOS asks once, for the app.
- The **window's place** is remembered, at the size and position you left it. A notebook or course
  that no longer exists opens the Library instead (`restoreLastRoute` and `settleCourse` in
  `MacAppModel.swift`). Unit tests and the Mac app check keep their places in a separate preferences
  suite and their window under its own name (`MainWindowController.frameName`), so running them never
  changes where or how large your installed app opens. Safari → Develop → padSync inspects the page.

## PDF rendering and printed layouts

![The reader draws with Quartz, the embedded editor calls NativeBridge, and ArtifactMaker produces reusable vector layouts.](figures/mac-pdf-paths.svg)

- **Native reader.** Quartz draws PDFs and ink. Reuse the cached bitmap
  during zoom and request a sharper one when zoom settles.
- **Embedded editor.** `src/lib/mac-native.ts` calls `mac/PadSyncMac/Web/NativeBridge.swift`
  via `padsyncMacNative`. `extractPdf` returns geometry, text, fingerprint and
  initial preview. `exportVectorPdf` and `exportSheetsPdf` use Quartz or WebKit
  by page type. `renderPdfPage` and `renderSectionPng` return images. Browser
  tabs can use the PDF.js worker and bitmap cache in `src/lib/pdf.ts`.
- **Printed layouts.** `mac/PadSyncMac/Web/ArtifactMaker.swift` runs the bundled
  renderer at canonical width in two dedicated offscreen web views, through the `PageRenderer.swift` it
  shares with the iPad. Native
  callers use the vector PDF bytes and geometry directly. Web callers receive
  base64 via `padsyncMacArtifact`. WebKit splits a page over 14,400 units into
  several, so taller ones are printed in strips and joined into one. See [The iOS app](#md-the-ios-app).

## Building and testing

Install root dependencies with `npm ci` before running XcodeGen. Its pre-generation
step builds the local Markdown reader. Native dialogue uses [[Parakeet|parakeet]]
and [[Kokoro|kokoro]] through the bundled Python helper. On Apple silicon, install
[[uv]] and run `scripts/prepare-mac-speech.sh` from the repository root to prepare
the models. System speech is also available for playback.

Build with Xcode from `mac/` (`mac/README.md`): `xcodegen`, then ⌘R, or use the Release installer from the repository root with
`node .claude/skills/ship/scripts/ship.mjs --targets mac --config Release`. Without a team it's signed to run on this Mac only, and doesn't expire.

- **Unit tests** (`PadSyncMacTests/`): links and Handoff, bridge status, page notices, download
  names, `NativeBridgeTests` (PDFKit extraction, Quartz vector PDF export, PNG render) and
  `HybridShellTests` (routing, GRDB Library/Cards/Notebook models, live iPad frames), and
  `LibraryParityTests` (moves, groups, delete and Undo, courses, papers, previews).
  `LibraryInteractionTests` clicks, types and drags through a real window: each kind of item, in each view,
  with nothing, itself or others selected. Run it when you change how the Library answers a click or a key.
- **The web side** (`tests/mac-app.test.ts`, `tests/mac-native-bridge.test.ts`): telling the apps
  apart, `pageAwake`, notifications, desktop PDF options, and `padsyncMacNative` fallbacks.
- **End to end**: `npm run check:mac-app` (`scripts/two-device/mac-app.mjs`) checks native sync, the live `padsyncMacNative` PDF round-trip and web mode in one launch. See [Testing and operations](#md-testing-and-operations).
