# The Mac app

The Mac follows the iPad, manages materials and runs the conversation. Its normal
window uses SwiftUI and AppKit. The separate [Mac bridge](#md-the-mac-bridge-and-ai-jobs)
runs AI jobs. Start with `mac/PadSyncMac/Shell/MacShellView.swift` to find the view
for a route and `mac/PadSyncMac/App/MainMenu.swift` for keyboard commands.

| Surface | What runs there |
| --- | --- |
| Native window | Library, Books, Cards and approvals, Chats, notebook reader and chat, Sources, Settings, imports, result review and this guide |
| Document views | PDFKit, AVKit, native rich text and isolated web views for content such as interactive activities |
| Background web service | Shares course processing, revision requests, forecasts and writing preferences with the web code |
| Write on this Mac | Opens the web notebook editor in a scoped [[WKWebView|wkwebview]] |
| Browser tab | Runs the independent React app. It can sync with the native store through the Worker. |

Full Web Mode remains available for compatibility and testing. The Debug harness
can start it with `-webShell`. For ordinary writing use **Write on this Mac**.

## Why an app at all

The native store maintains its own [[WebSocket|websocket]] and can receive changes
without loading the web editor. Browser tabs close the sync socket when hidden and
can be throttled. A loaded Mac web view also needs protection from throttling.
The original timing measurements are in `docs/mac-app-plan.md`.

The app adds several system integrations.

- **The window stays awake out of sight**: the stroke drawn on the iPad and the reply the AI
  writes reach the Mac at once, however long it was put away.
- **Notifications** when a reply, a course job or another background job finishes, and when new
  cards arrive for approval, only while you aren't looking at padSync.
- **A Dock badge** counting the cards waiting for approval.
- **The bridge in the menu bar**: whether it runs, which AI tools it found, and set-up without
  pasting a token.
- **padsync:// links and [[Handoff|handoff]]** from the iPad's notebook editor.
- **Dialogue audio** that starts without a click.

## How the app is put together

```
┌──────────── padSync.app (mac/) ─────────────────────────────────────────┐
│ AppDelegate: menus (⌘K, ⌘1–⌘4), links, Handoff, MacStore lifecycle     │
│  ├─ MacStore (PadData GRDB SQLite + SyncEngine + SyncSocket + PDFFiles) │
│  │    └─ stays awake natively; drives Dock badge, card notices & live   │
│  │       iPad ink/scroll frames even when WebKit is unloaded            │
│  ├─ MainWindowController: native shell and web views                   │
│  │    ├─ MacShellView (SwiftUI):                                        │
│  │    │    • MacLibraryView (folders, search, Books, native PDF/EPUB)   │
│  │    │    • MacCardsView (FSRS Review + approval keys A/X/E      )     │
│  │    │    • MacNotebookView (AppKit CATiledLayer PDFKit/Artifact +     │
│  │    │      CoreGraphics ink + live iPad follow + Quartz PDF export +  │
│  │    │      resizable SwiftUI Chat panel)                              │
│  │    └─ WebController (lazy WKWebView on PADSYNC_HOST):                │
│  │         • handler "padsyncMac" (notify, badge)                       │
│  │         • handler "padsyncMacArtifact" (ArtifactMaker for iPad)      │
│  │         • handler "padsyncMacNative" (PDFKit extract, Quartz export) │
│  ├─ Notifier: notifications, Dock badge                                 │
│  └─ BridgeMenu: the bridge in the menu bar                              │
└─────────────────────────────────────────────────────────────────────────┘
```

| Path | What's there |
| --- | --- |
| `project.yml` | The [[XcodeGen|xcodegen]] project description, linking `GRDB`, `PadModel` and `PadData`. |
| `Config/Base.xcconfig` | `PADSYNC_HOST`, `PADSYNC_SYNC_HOST` and the bundle id. A team in `Config/Local.xcconfig` is needed only for Handoff. |
| `PadSyncMac/App/` | `AppDelegate` (start-up, links, Handoff, menu actions), `MainMenu`, `Server`, `Links`, `Notifier`. |
| `PadSyncMac/Data/` | `MacAccount` (Keychain PKCE `Session-Token` + WebKit cookie fallback), `MacStore` (GRDB `AppDatabase`, `SyncEngine`, `SyncSocket`, live `ink`/`view` frames, native pending-card badge). |
| `PadSyncMac/Shell/` | `MacAppModel` (routing and history) and `MacShellView` (sidebar and adaptive content). |
| `PadSyncMac/Library/` | `MacLibraryModel` and `MacLibraryView` (Library, Books, Recently Deleted, native PDFKit/EPUB import), drawn to match `src/components/Library.tsx` and `Bookshelf.tsx`: page previews (`MacThumbnails`, Quartz, cached per edit in `~/Library/Caches/padSync/thumbs`), Courses/Folders/Notebooks groups, selection with its action bar, Move/Cut/Paste/Group, drag onto folders, delete with Undo (`MacLibraryActions`), and the dialogs in `LibraryDialogs`. |
| `PadSyncMac/Design/` | `PadTheme`: the web's palette (`src/globals.css`, light and dark) and its cards, buttons, fields, segmented controls and dialogs in SwiftUI. Native screens use these, not system defaults, so they look like their web pages. |
| `PadSyncMac/Render/MacPaper.swift` | Every paper pattern, colour, line weight and size of `src/lib/paper.ts` (as `ios/PadSync/Notebook/Paper.swift`), for the New notebook dialog, previews and `QuartzRenderer.drawPaper`. |
| `PadSyncMac/Today/` | `MacTodayModel`: Today's study session and the "Continue where you were" banner, planned with PadModel `Today` as the iPad does. |
| `PadSyncMac/Cards/` | `MacCardsModel` and `MacCardsView` (FSRS Review, keyboard Approval Queue, Browse/Edit). |
| `PadSyncMac/Render/` | `MacRichText` (native Markdown, `SwiftMath` LaTeX, color spans, callouts, code blocks, tables, and lazy sandboxed `InteractiveWidgetWebView`). |
| `PadSyncMac/Chat/` | `MacChatClient`, `MacChatModel`, `MacChatView`, and `MacDialogueEngine` (audio capture and local speech through `LocalSpeech.swift`). |
| `PadSyncMac/Settings/` | `MacSettingsModel` and `MacSettingsView` (`⌘,`) manage local appearance, library and notebook preferences, synced AI models and sub-agents, Canvas status and bridge tokens. `MacTimingSettings` edits shared sync presets and timings for admins. Native gesture and lasso controls configure this Mac’s web editor. |
| `PadSyncMac/Sources/` | `MacSourcesModel` and `MacSourcesView` (GRDB course sources, direct-from-disk `PDFKit`/`AVKit`/`MacRichText` preview, Pipeline job runner & watcher). `MacSourceInspection` shares the browser’s week assignments, PDF ranges and file checks through the same job service. |
| `PadSyncMac/Notebook/` | `MacNotebookModel`, `MacNotebookCanvas` (windowed `NSScrollView` + `CATiledLayer` + split settled/live CoreGraphics ink) and `MacNotebookView` (with native `MacChatView` split panel and Quartz vector PDF export). |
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

Two changes keep the page working out of sight.

**In the page**, `pageAwake()` (`src/lib/mac-app.ts`) is `pageShown() || keepAwake()`, where
`keepAwake()` is true only in the Mac app. The sync socket (`sync-socket.ts`), the sync engine's
polling (`sync.ts`), the course-job poll and the chat's polls and live updates (`useChat.ts`) go by
`pageAwake()`; drawing work and follow animation still go by `pageShown()`. Telling the iPad that
this chat is on screen (`publishChatFocus`) still needs the page to be really visible, so the iPad
doesn't say "reply on your Mac" to a Mac nobody is looking at. In a browser `keepAwake()` is false,
so nothing changes there.

**In the app**, the window is never really minimised, hidden or closed: those **park** it
(`MainWindowController.park`). A parked window is fully transparent and click-through
(`alphaValue = 0`, `ignoresMouseEvents`), out of Mission Control, the window cycle and the Window
menu, and sent behind other windows; the page is told it's covered (`padsyncCovered` and the
`padsync-native-cover` event, named for the hybrid iPad app that first sent it). WebKit still counts the window as on screen, so the page isn't throttled. The Dock
icon, the menu-bar item, a notification, a link or Handoff brings it back at once.

What does what:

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

The iPad app publishes the Handoff activity (`ios/PadSync/Notebook/Handoff.swift`) while a notebook
is open, with the notebook and page ids and the page's address on the site, so a Mac without the
app continues in Safari instead. Handoff needs both apps signed by the same team.

## Working in the native window

- **Help → Help and Developer Documentation** opens the offline guide in `MacTools.swift`.
  The app loads bundled Markdown off the main thread on first use and caches
  the chapters and sections in memory. Search filters whole chapters.
  Rebuild and install after edits to refresh this copy. The browser's `/doc` updates
  with the site deployment.
- **Navigate** with ⌘K to find notebooks, conversations and commands. ⌃⌘S toggles the sidebar.
  ⌘[ and ⌘] step through history, including folder and deck selections.
- **Import** with ⌘I. Direct PDF imports keep the original on this Mac. In **Import options**,
  preview a batch and opt in to uploading originals. A single PDF can become a problem sheet
  with paired solutions. Notebook entries, extracted text, HTML and EPUB content still sync
  when signed in. EPUBs go to Books.
- **Read** with ⇧⌘F to filter Contents. Chat remembers its width. Resume restores the page,
  offset, conversation and selected ink. Recordings open at the saved time with playback
  paused. If a recording is unavailable, you can retry it without leaving the page.
- **Follow the iPad** in the reader. `NotebookFollow.swift` interpolates timestamped
  positions across page boundaries. The viewport outline shows which part is on
  the iPad. Scroll here to pause following, then use Resume to rejoin it.
- **Review AI results** in the chat. Inspect proposed card and page changes before applying
  them. If another device edited an item, reload the review before trying again.
- **Export as PDF** with ⌘E. A missing PDF or failed page stops export so you can
  retry without saving an incomplete document. `MacPDFPageCache.swift` serialises
  drawing for each PDF document.
- **Account** offers sync recovery and **Manage devices**. Signing out another device stops
  sync there and leaves its local notebooks in place.

`MacFileCodec.swift` runs the shared file parsers from `mac/reader/tools.ts` in JavaScriptCore.
HTML uses an isolated DOM with network access blocked. The Mac writes accepted items to
its native store. The background job service handles revision requests, sync forecasts and
preferences that belong to the optional writing editor.

## The rest of the window

- **Menus**: ⌘1 Library, ⌘2 Cards, ⌘3 Cards to Approve, ⌘4 or ⌘, Settings, ⌘R reload, ⌘[ and ⌘]
  back and forward, ⌘0, ⌘+ and ⌘− page zoom, and the standard Edit menu so typing, undo and copy
  work in the page as in Safari.
- **Downloads** (PDF exports, worksheets, returned files) go to Downloads without overwriting
  anything, and bounce the Dock's Downloads stack.
- **Links to other sites** open in the default browser.
- **In a web view**, dialogue audio plays without a click (`mediaTypesRequiringUserActionForPlayback = []`), and
  the microphone is granted to padSync's own pages only; macOS asks once, for the app.
- The **window's place** is remembered, and Safari → Develop → padSync inspects the page.

## PDF rendering and printed layouts

The Mac has three paths for pages. Identify the one in use before profiling
a slow notebook or debugging a missing image.

- **Native reader.** The notebook canvas uses the page cache and Quartz
  for PDF pages and ink. It can reuse a bitmap while zooming and request
  a sharper one when the view settles.
- **Embedded editor.** `src/lib/mac-native.ts` talks to
  `mac/PadSyncMac/Web/NativeBridge.swift` through `padsyncMacNative`.
  `extractPdf` reads geometry and text, calculates the fingerprint and
  prepares the first preview. `exportVectorPdf` and `exportSheetsPdf` use
  Quartz and WebKit for different page types. `renderPdfPage` and
  `renderSectionPng` return page images. A browser tab can use the web
  implementations, including the PDF.js worker and bitmap cache in
  `src/lib/pdf.ts`.
- **Printed study pages.** `mac/PadSyncMac/Web/ArtifactMaker.swift` uses a
  separate pool of two offscreen web views. Each loads the bundled renderer,
  lays out a section at the canonical width and produces a vector PDF and
  geometry. Native callers can use the PDF bytes directly. Web callers
  receive base64 through `padsyncMacArtifact`. See [The iOS app](#md-the-ios-app)
  for how that shared layout keeps ink on the right line.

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
- **The web side** (`tests/mac-app.test.ts`, `tests/mac-native-bridge.test.ts`): telling the apps
  apart, `pageAwake`, notifications, desktop PDF options, and `padsyncMacNative` fallbacks.
- **End to end**: `npm run check:mac-app` (`scripts/two-device/mac-app.mjs`) checks native sync, the live `padsyncMacNative` PDF round-trip and web mode in one launch. See [Testing and operations](#md-testing-and-operations).
