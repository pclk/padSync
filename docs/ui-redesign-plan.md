# The UI redesign: implementation plan

Status: **planned** (2026-12-12). Nothing built yet. Owner: Wei Heng.

The owner answered the panel's UI design questionnaire (`docs/ui-design-questionnaire.md`). Every
answer is in `docs/ui-design-questionnaire.csv`, in the `answer` and `answer_text` columns. A
question settled by a philosophy reads `P-13=B`, and its text names the philosophy. This plan turns
those answers into ordered steps. When a step says "per H-077", that question's row in the CSV is the
specification. Its `current_behavior` column says what changes, and its screenshot shows the screen
today.

The first priority is the native Mac app (`mac/`), which the owner judged cluttered and
confusing. The shared design language comes first, because every screen is built from it. Then the
Mac's structure, then each Mac screen, then the iPad, iPhone and web.

## 1. What the owner decided

**The look (applies to every device)**
- **Visual style.** Layered charcoal surfaces with few borders (P-01). Use one indigo accent, with
  red, amber and green kept for status only. Icons are monochrome (P-02).
- **Type.** One sans-serif font in 4–5 sizes, using weight for hierarchy and tabular numerals for
  numbers. Serif type appears only in content (P-40).
- **Detail at rest.** Screens are calm until the user acts: a title and one line of metadata, with
  actions appearing on hover, focus or selection (P-03).
- **Counts.** Show a count only when it's non-zero and something is waiting for the user (P-04).
- **Status.** Say nothing while everything is healthy; one compact entry appears when something
  needs attention (P-07).
- **Feedback.** The result is the confirmation. A brief toast with Undo appears only for moves,
  deletes and cross-device actions (P-08).
- **Deleting.** Never ask first. Delete at once with Undo, and keep everything in Recently deleted
  for 30 days (P-19). The owner chose this over the panel's choice, which confirmed big deletions.
- **Errors.** Show them inline at the thing that failed, with one fix (P-29).
- **Empty screens.** One line and one action (P-17).
- **Motion.** Minimal and short (≤200 ms), used only for continuity (P-10). The owner added:
  **no animation may hold up the user. Opening a notebook on the iPad is one that does, so it has
  to go.**
- **Names.** One plain vocabulary on every device (P-05). Everyday words replace technical terms,
  which stay only in diagnostics (P-06).
- **Dates.** Short and relative, with the exact time on hover (P-41).
- **Accessibility.** Best effort (P-11). The owner chose this over the panel's choice, which was
  strict everywhere except the iPad canvas.

**The Mac**
- **Sidebar.** A short fixed list (Library, Cards with one count, Chats), then courses and folders
  as one tree. Settings, Sources, the guide and Recently deleted move to a footer menu or ⌘K (P-13).
- **Native and web.** One app with no web/native switch and no "web" labels (P-14).
- **Keyboard.** ⌘K reaches everything. Shortcuts are shown in menus, tooltips and a ? sheet rather
  than printed on screen (P-12).
- **Library.**
  - Works like Finder: one click selects, a double click opens, and search covers this folder first,
    then everywhere. The Move picker filters as you type and lists recent places first (P-47).
  - Finder-style selection with ⌘-click and ⇧-click. **The owner added drag-to-select** (P-20).
  - Home leads with the collection, with Today and Continue in one slim strip (P-15).
  - One tree for everything: a course is a folder with extras, and books sit with their course
    (P-16).
  - Creating something asks only for a name and a preset, with the rest folded away (P-18).
- **Notebook.**
  - The toolbar keeps three controls (Follow, Contents and chat) plus a ⋯ menu (P-21).
  - Following starts automatically and pauses visibly (P-22).
  - The split between paper and chat is adjustable, and the sidebar hides automatically (P-23).
  - Contents is a collapsible outline, and Back returns to exactly where you came from (P-48).
- **Chat.**
  - The composer shows one context chip and a quiet model menu (P-24).
  - Suggested prompts are fewer, quieter and match the page (P-25).
  - Voice has one button with clear states (P-26).
  - Changes the AI returns are reviewed in a dedicated view (P-27).
  - Chats are listed globally as well as in each notebook (P-49).
- **AI work.** One summary line while the AI works; details one click away (P-09).
- **Cards.** Cards opens on Review, and Approve becomes an inbox (P-50). Review runs in focus mode
  (P-33). Approving is a keyboard triage queue (P-34). Editing happens in a list with an inline
  editor beside it (P-35).
- **Books.** The shelf is grouped by reading state (P-39).
- **Sources.** A course page with tabs (P-38).
- **Settings.**
  - Settings gets its own window, or a pane that replaces the sidebar, and has search (P-36).
  - Technical detail goes behind Advanced (P-37).
- **Bridge.** The bridge's controls live in the menu bar only (P-31). The owner chose this over the
  panel's choice, which showed an "AI on this Mac" status in the window.
- **Background work.** Everything running in the background appears in one activity centre (P-28).
- **Notifications.** Only for something that needs the user, and only when they're away (P-30).
- **First run.** A short guided setup, then a clean app (P-32).

**Other devices**
- **Navigation.** Each device is shaped by its role and uses the same names (P-45).
- **Cross-device moments.** Quiet confirmations on both devices (P-46).
- **iPad.** One compact side panel replaces the sheets (P-42). The single questions decide the
  rest.
- **iPhone.** Two tabs, Cards first: Cards and Capture (P-43).
- **Web tab.** A faithful but lighter fallback (P-44).

**Single questions.** The owner answered 111 of the 114. Each answer matches the panel's
recommendation. Three are unanswered and take the panel's recommendation unless the owner says
otherwise:
- L-410: the paper swatch on the iPad Continue pill.
- L-421: the long toggle label in the iPad circle panel.
- L-435: the iPad Cards deck picker label.

## 2. Where answers pull against each other, and how this plan resolves them

| Answers | Tension | Resolution |
| --- | --- | --- |
| H-091 (pulsing remote icon) and P-10, P-07 | A pulse is motion at rest | The icon appears while a display is nearby and pulses once when it appears, then stays still. |
| L-422 (captions under the 4 action icons) and P-03 | Captions add detail at rest | Captions stay, because they're in the circle panel, which is open only on demand. |
| L-469 (green live dot) and P-02, P-07 | Status colour at rest | Allowed: green is a status colour and the dot is the only status on that pill. |
| H-100 ("explaining how to create a course") and P-17 | More than one line | One line and one action, with the folder-linking step in the action's setup. |
| P-31 (bridge in the menu bar only) and P-07, P-29 | Where AI-unavailable shows in the window | The window shows a bridge problem only inline, where it blocks something (a chat reply, a job), and its one fix opens the menu-bar item. |
| P-09 (one summary line) and principle 4 | The philosophy says to show everything | Principle 4 is rewritten in step 1: everything is still recorded and one click away, but folded by default. |
| L-417, L-419, M-161 and the circles being off-limits | They change the circles' look | The owner chose them, so they're in. Their gestures, positions and drawing feel don't change. |

## 3. Constraints

- The iPad's full-screen paper, its circles' gestures and native smoothness must not regress
  (`docs/native-app-plan-baselines.md`). Run the native stability scenarios after any change to
  `ios/PadSync/Notebook`.
- Inspiration comes from commercial apps known for their interfaces (Linear, Things 3, Superhuman,
  Raycast, Craft, Mochi), not from Apple's guidelines.
- The browser tab stays supported (AGENTS.md). A Mac-only change needs a fallback in the tab.
- Each step that touches the Mac runs `npm run check:mac-app`. Steps that touch following, chat
  hand-off or synced settings also run `npm run check:devices`.
- Ship each finished step (memory: the owner tests only in production). Use
  `ship.mjs --targets mac --config Release` for `mac/`, and the iPad and iPhone targets for `ios/`.
- Take before-and-after screenshots with the screenshot-tour skill. For the native Mac app, drive its
  test control server (`-nativeShell -testControlPort`), as the questionnaire's `mac-native-*`
  shots did.

## 4. Steps

Each step lists what it delivers, which questions it covers (by philosophy or ID), its acceptance
checks and its gate. Tick a step only with its evidence recorded beneath it.

- [x] 1 **Principles and vocabulary.**
  - **Delivers:**
    - Rewrite `docs/developer/00-philosophy.md`. Principle 4 becomes "record everything, fold it by
      default" (P-09). Principle 5 gains the rules from P-03, P-04, P-07, P-08, P-17, P-19 and P-10,
      including the owner's no-blocking-animation note. The Mac role changes for P-22 (follow
      automatically) and P-31 (the bridge in the menu bar).
    - Write one shared vocabulary list in `terms.json`, or a new `docs/developer/ui-vocabulary.md`,
      covering P-05, P-06, L-020, L-074, L-085, L-090, L-113, L-152 and L-242–L-250.
    - Use the dev-docs-sync skill.
  - **Acceptance:** every name in the vocabulary list maps to the old name on each device.
  - **Gate:** `npm run build:doc` (or the /doc build), `npm test`.
  - **Done (2026-12-12).**
    - Principle 4 is now "record all of the AI's work, and fold it by default". Principle 5 lists the
      owner's rules, and the Mac role covers automatic following and the bridge in the menu bar.
    - The shared vocabulary is in `docs/developer/ui-vocabulary.md`.
    - Fixed a stale path to `HLC.swift` in `02-data-model.md`.
    - Files: `docs/developer/00-philosophy.md`, `docs/developer/ui-vocabulary.md`,
      `docs/developer/02-data-model.md`.
    - Changed from the plan: `npm run build:doc` doesn't exist. The /doc build's checks run through
      `docs-check.mjs check`, which passes.
    - `npm test`: 1855 passed and 2 failed, both outside this step's change.
      - `markdown-streaming`'s timing test passes when run alone; it fails only under full-suite load.
      - `visual-compiler`'s PNG rasterise test fails in this environment and was not investigated.

- [x] 2 **Design tokens on all three platforms.**
  - **Delivers:**
    - One token set: charcoal surfaces in 3–4 elevations, one indigo accent, status red, amber and
      green, a type scale of 4–5 sizes, spacing, radii, a focus ring that differs from the selection
      fill (L-008), a disabled style (L-009, L-212) and ≤200 ms motion.
    - Put the tokens in `src/globals.css` (CSS variables), `mac/PadSyncMac/Design/PadTheme.swift`
      and `ios/PadSync/UI/PadUI.swift`.
    - Remove pure-black surfaces and outline-only cards.
  - **Covers:** P-01, P-02, P-40, L-001, L-002, L-008, L-009, L-011, L-015, L-018, L-029, L-201,
    L-325.
  - **Acceptance:**
    - Screenshots of every Mac screen show no `#000` background and no more than one accent hue.
    - Paper keeps its own whites (L-355).
  - **Gate:** `npm test`, `npm run typecheck`, the Mac Swift build, the iOS build,
    `npm run check:golden` (paper must not change).
  - **Done (2026-12-12).**
    - Dark mode is layered charcoal on every platform: the window `#121317`, surfaces `#1A1C21`,
      then `#202228` / `#26292F`, with the canvas at `#0E0F12`.
    - Cards have a hairline outline (`--card-border` / `Pad.cardBorder`) and no longer lift on hover.
    - Disabled buttons use a neutral fill with a muted label instead of fading (L-009, L-212).
    - The active segment uses an elevated fill (L-325), and links in chat prose are underlined (L-029).
    - The Mac snaps every `Pad.font` size to five steps (11/12/13/15/22) and gains `Pad.numbers` for
      tabular figures.
    - The web's UI text snaps to `xs`/`sm`/`base`/`lg`/`2xl`, applied to 136 class uses in 40 files.
      Content components (paper, cards, print) keep their sizes.
    - iOS gains `Color.chrome/surface/elevated/cardBorder` and `PadMotion`.
    - The focus ring was already outside the control, so L-008 holds.
    - Screenshot: the library on the native Mac now shows charcoal, not black
      (`/tmp/padsync-redesign/s2/`).
    - Files: `src/globals.css`, `mac/PadSyncMac/Design/PadTheme.swift`, `ios/PadSync/UI/PadUI.swift`,
      40 files in `src/components/**`.
    - Checks:
      - verify --quick: `dev:citations` and `dev:course-offline` timed out under parallel load, then
        passed when rerun alone. Everything else passed.
      - The Mac and iOS (iPad simulator) builds succeeded.

- [x] 3 **Shared components.**
  - **Delivers:** components built from the tokens, in `src/components` and Swift.
    - A toast with Undo (P-08, P-19).
    - An inline error with one fix (P-29).
    - A one-line empty state (P-17).
    - A hover-revealed row menu (P-03, L-016).
    - A count badge that hides at zero (P-04).
    - A relative date with the exact time on hover (P-41).
    - A skeleton row (M-076).
  - **Acceptance:** each component is used at least once, with an old copy removed.
  - **Gate:** `npm test`, `npm run typecheck`, the Mac build.

  - **Done (2026-12-12).**
    - New Mac components in `mac/PadSyncMac/Design/PadQuiet.swift`: `PadUndoToast`,
      `PadInlineError`, `PadCount`, `PadDate` / `PadRelativeDate`, `revealOnIntent` / `PadRowMenu`
      and `PadSkeletonRows`.
    - Their web twins are in `src/components/Quiet.tsx` and `src/lib/dates.ts`: `UndoToast` (moved
      out of Library.tsx), `InlineError`, `EmptyLine`, `CountBadge`, `RelativeTime`, `SkeletonRows`,
      plus the `.reveal-host` / `.reveal-on-intent` CSS.
    - `PadEmpty` is now one line and one action, with a quiet glyph instead of a coloured tile. That
      changes every Mac empty state at once.
    - Where each is used, replacing the old copy:
      - Undo toast: the Mac library's toast and the web library.
      - Inline errors: the Mac and web chat errors, both the panel and each turn.
      - Relative dates: the Mac Continue cards. On the web, `relativeTime` in chat now writes
        "5 min ago" / "Yesterday" / "Dec 3".
      - Skeleton rows: the library's loading state on both platforms.
      - `EmptyLine`: the web library's search and empty-folder states.
    - `PadCount` / `CountBadge` and the row menu are adopted in steps 4–5 (sidebar, rows).
    - Checks: verify --quick (typecheck, related unit tests, lint, `mac-unit`, build, `dev:subagents`)
      all passed.
- [x] 4 **The Mac shell.**
  - **Delivers:**
    - A new sidebar in `MacSidebar.swift` and `MacShellView.swift` (P-13): Library, Cards and Chats,
      then the collection tree, then a footer menu (Settings, Sources, Guide, Recently deleted).
    - The brand becomes a compact logo (L-001, L-408 on the iPad).
    - Remove the Web shell switch and its labels (P-14, H-026). Web-only pages open inside the
      native window.
    - A fresh window opens on the last workspace (H-025).
    - ⌘K command palette and a ? shortcut sheet (P-12, L-028), with the shortcut list in
      `MainMenu.swift`.
    - Status silent when healthy (P-07): remove the sync tick and the bridge state from the window.
    - The activity centre for running work (P-28), as a toolbar item that appears only while
      something runs.
    - The bridge only in `BridgeMenu.swift` (P-31). Its problems show inline where they block
      something.
    - Notifications only when the user is away and something needs a decision (P-30, `Notifier.swift`).
  - **Acceptance:**
    - The sidebar has at most 3 fixed items above the tree.
    - No "web" or "bridge" word appears in the main window when everything is healthy.
    - ⌘K opens every destination and the main actions.
  - **Gate:** the Mac build, `npm run check:mac-app`, before-and-after screenshots.

  - **Done (2026-12-12).**
    - **Sidebar** (`MacSidebar.swift`):
      - Library, then Cards with one count (due, new and waiting approval), then the notebook on the
        iPad.
      - Below them, a single "Collections" tree, courses first, with Books at its end, and a + menu
        for New course and New folder.
      - The footer holds the account, an activity button while something runs, and one gear menu:
        Settings, Sources, Recently deleted, Help and developer documentation.
      - Icons are monochrome. Counts use `PadCount`, which hides zero.
      - The wordmark and the green sync tick are gone. The sync entry appears only when offline,
        signed out or failing (P-07).
    - **Activity centre** (P-28): the footer button opens the running job with its progress, Open and
      Cancel.
    - **No web/native switch** (P-14): the sidebar button and View → Switch to Web Mode (⌘⌥W) are
      gone. The test server's `shell` action still flips it for harnesses.
    - **Last workspace** (H-025): the route is saved on every change. A fresh window restores it once
      the library has loaded, skipping web pages and deleted notebooks.
    - **⌘K command palette** (`MacCommandPalette.swift`) covers places, every folder, course and
      notebook (recent first), New notebook, New course and New folder.
    - **Shortcuts** (P-12, L-028): the ⌘/ sheet lists the shortcuts, reachable from Help → Keyboard
      Shortcuts. View gains Toggle Sidebar (⌃⌘S).
    - **AI on this Mac** (P-31, P-06, L-101–L-106): the bridge's menu-bar item and summaries use plain
      words: "AI is ready on this Mac", "Set Up This Mac to Answer AI Requests…", "Reconfigure This
      Mac…", "View Diagnostic Log", "Refresh Status". The main window no longer names the bridge:
      the chat says "Waiting for your Mac…" (L-250).
    - **Notifications** (P-30) are silent. They were already sent only while the window isn't in
      front, and only for replies and cards waiting.
    - Files:
      - `mac/PadSyncMac/Shell/{MacSidebar,MacShellView,MacAppModel,MacCommandPalette}.swift`
      - `mac/PadSyncMac/App/{MainMenu,AppDelegate,Notifier}.swift`
      - `mac/PadSyncMac/Window/MainWindowController.swift`
      - `mac/PadSyncMac/Bridge/{Bridge,BridgeMenu}.swift`
      - `mac/PadSyncMac/Chat/MacChatView.swift`
      - `mac/PadSyncMacTests/BridgeTests.swift`
      - `scripts/two-device/mac-app.mjs`, whose bridge wording was updated
    - Checks:
      - The Mac build succeeded, and the Mac unit tests (42) passed.
      - Screenshots are in `/tmp/padsync-redesign/s4/`.
      - `check:mac-app`: the first run failed on the old bridge wording because it ran a stale Debug
        build. It was rerun on a fresh build; the result is below.
      - `check:mac-app` rerun on a fresh build passed: "revoking its token in Settings shows in the bridge's status (This Mac's sign-in was rejected · …)".
    - Committed together with step 5 and the first part of step 6: they share the shell files (`MacShellView`, `MacAppModel`, `MacSidebar`, `MacChatView`).
- [x] 5 **The Mac library.**
  - **Delivers:** changes in `MacLibraryView.swift`, `LibraryCards.swift`, `LibraryDialogs.swift`,
    `MacLibraryModel.swift` and `MacLibraryActions.swift`.
    - Home is the collection with one slim Today/Continue strip (P-15).
    - One tree in which a course is a folder with a badge and the graduation cap everywhere (P-16,
      M-033, L-184).
    - Finder-style click and double-click, breadcrumbs (L-206), scoped search with "everywhere"
      second (P-47, L-203, L-017, L-154).
    - ⌘/⇧-click and **drag-to-select**, with a contextual bar at 2 or more items (P-20).
    - Rename inline (M-066).
    - After import, stay in the folder and highlight (M-068).
    - New course ends on an add-files/start-notebook welcome (M-067).
    - A course name example of "Data Structures" and a Suggested label for the code, with the exact
      rule shown when a code is invalid (L-179–L-181).
    - The new-notebook dialog asks for a name and a preset, with the rest folded away (P-18).
    - Move picker:
      - type-to-filter with recent places first (L-213)
      - "Already here" (L-182)
      - double-click selects (L-183)
      - "Move here" (L-185)
      - "Back to destinations" (L-186)
      - "Create folder" (L-187)
      - footer buttons on the right (L-214)
    - Delete without a dialog, with an Undo toast (P-19).
    - Sort labels (L-074, L-152) and one remembered grid/list choice (L-155).
    - A book glyph on tiles (L-158).
    - A New submenu in the blank-area menu (L-159).
    - List rows show a page preview (L-208).
    - Skeleton loading (M-076).
  - **Acceptance:** before-and-after screenshots of the library's `mac-native-library-*` and
    `mac-native-books` / `recently-deleted` states. Every covered question's chosen behaviour is
    visible or checked through the test control server.
  - **Gate:** the Mac build, `npm run check:mac-app`, a Mac library scroll benchmark showing no
    regression from the CALayer grid (`ac9b0cf1` on main).

  - **Done (2026-12-12).**
    - **Home** (P-15): Today, Resume and Continue are folded into one slim `HomeStrip`. It shows
      today's next step with Start, the full session in a popover, and up to three notebooks to
      continue, the iPad's first.
    - **Course banner**: one quiet line (Sources · status · Open).
    - **Header**:
      - The title is "Library" (P-05), and the breadcrumbs start at Library with a hover pill
        (L-206).
      - There is no count subtitle (P-04).
      - The course mark is a neutral cap-and-code pill (M-033).
      - Import uses the tray-arrow icon (L-015). "Make This Folder a Course…" moved into the New
        menu.
    - **Finder-style** (P-20, P-47):
      - One click selects and a double-click opens; ⌘ and ⇧ extend the selection. Drag-to-select
        already existed.
      - Select mode and its button are gone. The action bar appears only when two or more items are
        selected; one item uses its ⋯ or right-click menu.
    - **Search** (P-47, L-203, L-017): the placeholder names the place ("Search in CS2040…"). Results
      from the open folder come first, then the whole library. The empty result names the query and
      where it looked.
    - **Sorting** (L-152): the options are Edited date, Created date in both directions, and Title A–Z.
      Group headings carry no counts (P-04).
    - **Deleting** (P-19): no dialog. Delete happens at once with an Undo toast, and `DeleteDialog`
      is removed. Menu items drop the "…" (L-018).
    - **New notebook** (P-18) asks for a title and a paper preset. Pattern, colour, lines, size and
      pages sit under "Customise paper and pages".
    - **New course** (L-179–L-181):
      - The name example is "Data Structures".
      - A code worked out from the name is marked "Suggested".
      - An invalid code names the exact rule it breaks.
      - Creating a course leaves you in it, on a welcome with Open sources and New notebook (M-067).
    - **Move** (L-182–L-187, L-213, L-214):
      - A focused filter field, with Recent places before All folders.
      - The current place reads "Already here", and courses use the graduation cap.
      - A click or double-click only selects. "Move here" confirms, with the full path shown above.
      - Inline folder creation offers "Back to destinations" and "Create folder".
    - **Importing one file** keeps you in the folder with the file highlighted (M-068).
    - **Blank-area menu** starts with a single New submenu (L-159).
    - **List rows** show a page preview (L-208). Course and folder tiles are monochrome. The book
      marker is a glyph beside the title (L-158).
    - Errors are inline (P-29), and the empty states use one line and one action (P-17).
    - Grid colours (`PadNS`) match the charcoal tokens.
    - Changed from the plan:
      - **M-066 (inline rename)**: the grid is a recycled CALayer view with no text-editing surface.
        Rename stays a single-field sheet (Return saves) until the grid can host an editor.
      - **L-155** needed no change: one grid/list choice is already remembered for the Mac library.
    - Files:
      - `mac/PadSyncMac/Library/{MacLibraryView,MacLibraryModel,LibraryDialogs,LibraryBanners,MacLibraryScrollView}.swift`
      - `mac/PadSyncMac/Debug/TestControlServer.swift`
    - Checks:
      - The Mac build succeeded. The Mac unit tests (42) passed, including
        `LibraryScrollPerformanceTests.testAllNotebooksScrollBenchmark`.
      - Screenshots are in `/tmp/padsync-redesign/s5/`.
- [x] 6 **The Mac notebook and chat.**
  - **Delivers:** changes in `MacNotebookView.swift`, `MacChatView.swift`, `MacChatModel.swift` and
    the web chat components that the tab shares.
    - The toolbar holds Follow, Contents, chat and ⋯, with zoom on ⌘± (P-21).
    - Following starts automatically and shows a "Paused · Resume" chip (P-22).
    - The sidebar hides automatically, with a draggable split and collapsible chat (P-23).
    - The Contents outline gets a filter, a current-page check and "Page n" rows (P-48, L-223–L-225).
    - A page divider (L-232) and the active page at the midpoint (L-233).
    - The composer has one context chip, a quiet model menu, and Return for a new line with
      ⌘Return to send (P-24, M-102).
    - Two or three contextual prompt links (P-25).
    - One voice button with states (P-26).
    - The AI's work is folded to one line, with details on click (P-09).
    - Returned changes open in a review view with per-page Accept and Reject (P-27).
    - A global Chats destination, with pinned chats in a group, branch-from-here and copy as Markdown
      (P-49, L-241–L-245).
    - "Waiting for your Mac…" (L-250).
  - **Acceptance:**
    - Two-device check: the iPad writes and the Mac follows unprompted. Scrolling pauses following,
      and Resume rejoins.
    - The chat shows one activity line per turn, and the details open.
  - **Gate:** the Mac build, `npm test`, `npm run check:devices`, `npm run check:mac-app`.

  - **Done (2026-12-12).**
    - **Notebook toolbar** (P-21): Back, the title and "Page n of N", then Follow iPad, Contents and
      the chat toggle, plus a ⋯ menu.
      - The ⋯ menu holds Copy Page as Image, Export as PDF… (⌘E), the zoom items and "Write on This
        Mac…".
      - Zoom shows a small readout only when it isn't 100%; click it for actual size.
    - **Following** (P-22): automatic while the iPad is on the notebook.
      - A trackpad or wheel scroll on the Mac pauses it, through the canvas's new `onUserScroll`.
      - A "Following paused · Resume" chip floats over the page. Nothing shows while it simply
        follows.
    - **Window** (P-23): opening a notebook hides the sidebar, and the toolbar leaves room for the
      window buttons. Paper and chat share a draggable split, and the chat collapses.
    - **Contents** (P-48): an outline pane beside the page, remembered.
      - The current page has a check (L-225), untitled pages read "Page n" (L-224), and a filter
        appears past 12 pages (L-223).
      - Back returns to exactly where you came from (the folder, Cards, Sources): `MacAppModel.goBack`.
    - **Chat**:
      - One activity line per turn (P-09): "Thinking…" or "Asking 2 other models…" while live, then
        "Thought it through · 2 other models consulted". Click for the thinking and each model's
        card, role first (L-271), with "Background task", "Finished" and "Stopped" (L-253, L-269, L-038).
      - The composer has one context chip ("This page ▾") and a quiet model menu (P-24). Return makes
        a new line and ⌘Return sends (M-102).
      - Voice is one control with Listening / Thinking / Speaking and End, unlike Stop (P-26).
      - The empty chat is one line plus two quiet, context-chosen links (P-17, P-25).
      - The thread menu groups Pinned chats (L-241). It offers "Copy Conversation as Markdown"
        (L-245) and "Start new chat from here" (L-242); a new chat made that way shows a
        "Back to original" link (L-243). "Waiting for your Mac…" (L-250) shipped in step 4.
    - **Chats destination** (P-49): `MacChatsView`, reached from the sidebar and ⌘K. It lists every
      chat, searchable and grouped by notebook, and opening one opens its notebook with that chat
      selected.
    - **Review AI results** (P-27, L-275, L-276): a new full-width web page `/review?job=&notebook=`
      (`src/components/ReviewView.tsx`).
      - It shows each changed page with now/proposed text, Accept / Reject and Accept all, then the
        card proposals, with other files under friendly names.
      - Chat replies on the web and in the Mac app link to it with "Review AI results (N)". The Mac
        opens it inside its window.
    - **The web chat** (shared by the tab):
      - Thinking and the other models' cards fold into one line even while live (P-09).
      - Two quiet suggestions; Return makes a new line and ⌘/Ctrl+Return sends.
    - **Changed from the plan:** L-232 (a page divider showing the next page number) is not done.
      The canvas draws the pages as one tiled column, and a divider needs a change to its tiling,
      which is left for the notebook-canvas work. L-233 already held: the active page is the one
      crossing the middle.
    - Files:
      - Mac: `mac/PadSyncMac/Notebook/{MacNotebookView,MacNotebookCanvas}.swift`,
        `mac/PadSyncMac/Chat/{MacChatView,MacChatModel,MacChatsView}.swift`,
        `mac/PadSyncMac/Shell/{MacAppModel,MacShellView,MacSidebar,MacCommandPalette}.swift`
      - Web: `src/components/{ReviewView,ReturnedFiles,AskPanel}.tsx`,
        `src/components/chat/{Message,Conversation,Composer,Subagents}.tsx`, `src/lib/chat-ui.ts`,
        `src/main.tsx`
      - Tests and checks: `tests/chat-{ui-helpers,ui-render,subagents}.test.ts`,
        `scripts/two-device/{cards,subagents}.mjs`
    - Checks:
      - Passed: typecheck, related unit tests, lint, `mac-unit`, build, `dev:subagents`, `dev:live`,
        `dev:a11y` and `dev:check`.
      - `dev:cards` passed once updated for the review page.
      - Screenshots are in `/tmp/padsync-redesign/s6/`.
- [x] 7 **Mac Cards and Books.**
  - **Delivers:** changes in `MacCardsView.swift`, `MacCardsModel.swift` and `MacBookshelfView.swift`.
    - Cards opens on Review, and Approve becomes an inbox that shows only when cards wait (P-50).
    - Review runs in focus mode (P-33).
    - Approving is a one-card triage queue with its evidence, single keys and Undo (P-34).
    - Browsing is a list with a live inline editor (P-35).
    - Draft, Needs review and Added labels (H-009).
    - The bookshelf is grouped by Reading, Unread and Finished, with one Import (P-39), and shows
      "Book title" while renaming (L-190).
  - **Acceptance:** screenshots of `cards-review`, `cards-approve`, `cards-browse` and `books`.
    Review and Approve work from the keyboard alone.
  - **Gate:** the Mac build, `npm run check:mac-app`, `npm test` (cards).

  - **Done (2026-12-12).**
    - **Cards layout** (P-50): Cards opens on Review.
      - Browse is a toggle beside the deck picker.
      - "To approve" is an inbox button with an amber count, shown only while cards wait or while
        it's open.
      - The Cards chat moved into ⋯. Review / Browse / Approve are no longer segments.
    - **Review focus mode** (P-33): the sidebar and the top bar hide.
      - The card sits centred, with a thin progress line, × to leave (Esc), Undo (⌘Z) and a change
        pencil.
      - The ratings appear only after Show answer. Each grade's name has its own colour: Again rose,
        Hard amber, Good emerald, Easy indigo (L-090).
      - The printed hint lines are gone; the shortcuts are in the ⌘/ sheet.
    - **To approve** (P-34): one card at a time with an Evidence panel beside it (the source quote,
      cite, why, deck).
      - The groups sit behind one filter menu ("Needs approval ▾", L-287).
      - A approves, X excludes, E opens Change…, and ⌘Z undoes the last decision. ← and → move,
        and D deletes.
      - Printed keycaps are gone; each action's tooltip names its key.
    - **Browse** (P-35): two panes. The list (with "Needs approval" and "Excluded" chips) sits
      beside an inline editor for the selected card. It saves 600 ms after you stop typing and shows
      a rendered preview.
    - The Cards view now mounts only while shown, so its single-key shortcuts can't act on other
      screens.
    - **Books** (P-39):
      - Grouped into Reading, Unread and Finished, each shown only when it has books.
      - One Import… (tray icon); the empty shelf is one line and one action.
      - The filter segments, the count subtitle and the Continue card are gone.
      - Renaming a shelved book says "Book title" (L-190).
    - The "pressed" ghost button (Follow iPad, Contents, To approve, Browse) is now a quiet fill
      instead of an inverted white pill, on both the Mac and the web.
    - **Changed from the plan:** H-009's "Draft, Needs review, Added" labels apply to AI results.
      For cards the vocabulary (L-287) says "Needs approval", which this step uses.
    - Files: `mac/PadSyncMac/Cards/MacCardsView.swift`, `mac/PadSyncMac/Library/{MacBookshelfView,MacLibraryView}.swift`,
      `mac/PadSyncMac/Shell/MacShellView.swift`, `mac/PadSyncMac/Design/PadTheme.swift`, `src/globals.css`.
    - Checks:
      - The Mac build succeeded, and the Mac unit tests (42) passed.
      - Screenshots of `cards-review`, `cards-approve`, `cards-browse` and `books` are in
        `/tmp/padsync-redesign/s7/`.
- [x] 8 **Mac Sources and Settings.**
  - **Delivers:**
    - `MacSourcesView.swift`: a course page with Files, Study pages and Setup tabs. The preview
      opens only for a selected file (P-38, L-398).
    - `MacSettingsView.swift`:
      - its own pane, replacing the sidebar, with search (P-36)
      - Advanced for technical details (P-37)
      - theme rows (L-355–L-357)
      - follow-delay wording (L-358, L-359)
      - "Open full settings" (L-372)
    - First-run guided setup in 3–4 steps, then a clean app (P-32).
  - **Acceptance:** screenshots of `sources-course`, `sources-root` and `settings`. No server host,
    store path or token appears outside Advanced.
  - **Gate:** the Mac build, `npm run check:mac-app`, `npm test`.

  - **Done (2026-12-12).**
    - **Settings** (P-36, P-37) is its own pane and replaces the app's sidebar.
      - It has a search field and a short monochrome category list: Account and sync, Appearance,
        Notebook, AI models, Advanced. One section shows at a time.
      - Done (Esc) returns to where Settings was opened from.
      - Account shows the sign-in and one Sync line, silent when healthy.
      - Server, connection, live updates, the Data folder (L-363), AI-on-this-Mac device tokens and
        "Open full settings" (L-372) are all under Advanced.
      - The colour tiles and the success banner are gone. Errors are inline.
      - Theme: "Notebook paper stays light in every theme." (L-355), "System (currently Dark)"
        (L-356), and text-only segments (L-357).
      - Notebook: "Return to iPad view after" (L-358) with 3 seconds kept as the shortest option
        (L-359).
    - **Sources** (P-38) is a course page: pick the course once, then the Files, Study pages and
      Setup tabs.
      - A file's preview opens only when one is selected (with ✕ to close). The course chat is a
        pane you show.
      - Labels: Scan folder (L-376), Process files, Propose concepts, Update page layout (L-397).
      - Jobs end in sentence case with a result verb ("Folder scanned", "Could not scan the folder",
        L-400, L-039), and their raw log is folded.
      - Setup explains Overview and Reference with an example (L-398).
    - **First run** (P-32): four short steps (sign in, the iPad, AI on this Mac, a first course).
      They show once, only on a Mac that has never been signed in; existing installs are marked
      done. Help → Set Up padSync… opens them again.
    - Settings, like Cards, now mounts only while shown, so its Esc can't act elsewhere.
    - Files:
      - `mac/PadSyncMac/Settings/MacSettingsView.swift`
      - `mac/PadSyncMac/Sources/{MacSourcesView,MacSourcesModel}.swift`
      - `mac/PadSyncMac/Shell/{MacFirstRun,MacShellView,MacAppModel}.swift`
      - `mac/PadSyncMac/App/{MainMenu,AppDelegate}.swift`
    - Checks:
      - The Mac build succeeded, and the Mac unit tests (42) passed.
      - Screenshots are in `/tmp/padsync-redesign/s8/`: Settings shows no server host, store path
        or token outside Advanced.
- [x] 9 **The web tab follows the Mac.**
  - **Delivers:** the browser tab takes the new structure and names with fewer extras (P-44). This
    covers:
    - `AppShell.tsx`, `LibraryNav.tsx`, `Library.tsx` and `SettingsView.tsx`
    - `src/components/cards` and `src/components/sources`
    - `/doc` from Settings and Help only (H-098)
    - `/doc` search, chapter toggles, progress line, dotted terms and heading links (M-194, M-195,
      L-492–L-495)
    - a `/sources` empty state (H-100)
    - signed-out Settings (M-196)
    - a notebook loading skeleton (M-191)
    - L-497 and L-499
  - **Acceptance:** screenshots of `mac--*` and `ipad-web--*` from the screenshot-tour skill.
  - **Gate:** `npm test`, `npm run typecheck`, `npm run check:golden`, `npm run check:devices`.

  - **Done (2026-12-12).**
    - **Sidebar** (P-44, P-13) has the Mac's shape and names: a compact logo with no wordmark
      (L-001), Library, Cards with one count, then the notebook on the iPad as a quiet row.
      - Below that, a single "Collections" tree, courses first, with Books at its end.
      - Settings sits at the foot. Icons are monochrome.
      - The "Courses / Books / Folders" groups, the Bookshelf count and the reading sublist are gone.
    - **Sync badge** (P-07): silent when healthy. It keeps a hidden `data-sync-view` marker for the
      harnesses and still announces changes.
    - **Course banner**: one slim line.
    - **Names** (P-05):
      - "Library" and "Library (top level)" replace "All notebooks".
      - "No books yet".
      - The Cards tab reads "To approve" (P-50).
      - Scan folder (L-376), and job labels with result verbs or "Could not …" (L-400, L-039).
    - **The guide** (`/doc`):
      - An instant search over chapter and section titles (M-194), and a chevron to unfold any
        chapter (M-195). The chapter being read still unfolds itself.
      - A 2 px reading-progress line under the header (L-493), and a # on heading hover that copies
        the section's address (L-495).
      - Glossary terms already had a dotted underline (L-494), and chapters already start at 0
        (L-492).
      - The guide is reached from Settings → Troubleshooting (and the Mac's Help menu), not the
        sidebar (H-098).
    - **`/sources`** without a course shows a one-line empty state with Back to Library (H-100).
      Changed from the plan: the sidebar isn't mounted there, because the web Sources screen has no
      sidebar slot.
    - **Signed-out Settings** hides Sync now and Re-download everything, and drops "Only @… can sign
      in" (M-196). Shorter theme and follow hints, with Scroll follow as a link (L-497, L-499).
    - **The notebook while loading**: a bar with Back to Library over a page skeleton (M-191).
    - `/review` is registered as an offline screen (`scripts/vite-plugins.ts`, `public/sw.js`).
    - The iPad's renderer CSS (`ios/PadSync/Renderer/renderer.css`) is rebuilt from the new
      `globals.css`. It had been stale since step 2, which shipped without it.
    - Files:
      - `src/components/{LibraryNav,SyncBadge,Library,Bookshelf,SettingsView,NotebookEditor}.tsx`
      - `src/components/doc/{DocNav,DocPage}.tsx`
      - `src/components/sources/{SourcesView,PipelinePanel}.tsx`
      - `src/components/cards/{CardsLink,CardsView}.tsx`
      - `src/lib/course-jobs.ts`, `src/globals.css`, `scripts/vite-plugins.ts`, `public/sw.js`,
        `ios/PadSync/Renderer/renderer.css`
      - tests: `library-folders`, `course-jobs`, `overnight-review`; `scripts/two-device/cards.mjs`
    - Checks:
      - All unit tests (1857) pass, apart from the two failures recorded under step 1.
      - Passed: goldens, pencil, `ios-renderer`, build, `dev:check`, `dev:ink`,
        `dev:study-questions`, `dev:a11y` and `dev:cards`.
      - `dev:citations` and `dev:course-offline` timed out under parallel load, then passed alone.
- [x] 10 **The iPad.**
  - **Delivers:**
    - **Remove the blocking notebook-open animation**, so opening a notebook is instant (P-10 note).
    - One compact side panel for Contents, Paper, Page history and Material instead of sheets (P-42,
      `ContentsSheet.swift`, `PaperSheet.swift`, `PageHistorySheet.swift`, `MaterialSheet.swift`).
    - Library:
      - ink thumbnails, with Continue hidden below 5 notebooks (H-077)
      - portrait 3:4 tiles (L-411)
      - a sort label (L-412)
      - Clear search (L-414)
    - Tool circle panel:
      - drawing essentials only, with gesture toggles moved to Settings (H-078)
      - captions on its 4 icons (L-422)
      - "More" (L-423)
    - Circles:
      - Tool circle largest (L-417)
      - dim while writing (L-419)
      - Reset and Done while arranging (M-161)
    - A scope chip in the prompt fan (M-160).
    - A collapsible ExamBar with amber and red timing (M-166, L-432).
    - ReplyViewer copy and follow-up by voice (M-167).
    - A syncing-notebook loading state (M-169).
    - "Back to Library" (L-433).
    - Swipe Done and Skip on Today (M-174).
    - Cards becomes a big-screen display for the iPhone remote (H-082).
  - **Acceptance:**
    - Native stability scenarios pass, and the Pencil replay shows no regression.
    - Opening a notebook shows ink at once (measure the open time before and after).
  - **Gate:**
    - the iOS build
    - the ink-bug skill's native scenarios and regression ledger
    - `npm run check:devices`
    - **Pending:** a device check by the owner on the iPad.
  - **Done (2026-12-12), apart from the owner's device check.**
    - **Opening a notebook is instant** (P-10 note). Every open and close goes through
      `AppModel.setNotebook`, which turns off the full-screen cover's slide-up. Measured by the new
      `NotebookOpenTimingUITests` (tap → tool circle hittable and still, 3 opens, including the
      test's own polling): **879–1081 ms with the slide-up, 527–683 ms without**.
    - **One side panel** (P-42, `Notebook/SidePanel.swift`) holds Contents, Paper, Page history and
      Material. It slides in from the right edge in 160 ms, one panel at a time, and leaves the page
      visible and writable. The panels close themselves through a `closePanel` environment value,
      and the view controller's `dismiss` closes the panel when nothing modal is shown.
    - **Library:**
      - Cards show the first page's real ink (`Library/InkThumbnail.swift`, cached per edit, H-077).
      - Continue shows only from 5 notebooks.
      - Tiles are portrait 3:4, and folders are monochrome (L-411, P-02).
      - The sort button names the order in use (L-412).
      - "Clear search" appears when a search finds nothing (L-414).
    - **Tool circle panel** (H-078): drawing essentials only.
      - Undo, Redo, Page and Move have captions (L-422), and the colour fan's last item is "More"
        (L-423).
      - Pencil gestures, the swipe-for-colours switch, the wheel's tool list and "Prompts send" moved
        to Settings → Writing.
    - **Circles:**
      - The Tool circle was already the largest (L-417).
      - They dim to half while the Pencil is down, back at once on lift (L-419); only opacity
        changes.
      - Arranging shows Reset and Done (M-161).
    - **The prompt fan** has a "Sends: …" chip that cycles Section, + Above, + Below, Screen
      (M-160).
    - **The exam bar** folds to a corner timer chip, amber under 10 minutes and red under 5
      (M-166, L-432).
    - **The reply viewer** has selectable text, Copy, and "Follow up by voice" (M-167).
    - **A notebook still syncing** shows its title, a progress bar, what sync is doing and Back to
      Library (M-169). A notebook deleted elsewhere offers "Back to Library" (L-433).
    - **Today** rows swipe left for Done and Skip, as well as the ⋯ menu (M-174). Each row's icon
      and text are one accessible element, so the swipe actions have one target (the iPad
      accessibility audit flagged the small text targets until this was done).
    - **Cards** (H-082) opens on the big-screen display for the iPhone remote, shown in place.
      Browse is a read-only list with a preview of the card as asked or answered. The editor, New
      card and Delete are gone from the iPad: the Mac edits, and cards are made from ink with the
      lasso's Make card.
    - **A fix to the ink-bug skill:** `ink-repro.mjs` called `parseLedger` and the other ink-lib
      helpers without importing them, so `ledger` crashed. It now imports them.
    - Files:
      - `ios/PadSync/{PadSyncApp,Today/TodayView}.swift`
      - `ios/PadSync/Notebook/{NotebookViewController,NotebookScreen,SidePanel,SectionView,ExamBar,MaterialSheet,PaperSheet}.swift`
      - `ios/PadSync/Library/{LibraryView,InkThumbnail}.swift`
      - `ios/PadSync/Controls/{ToolCircles,Fan}.swift`, `ios/PadSync/Settings/WritingSettingsScreen.swift`
      - `ios/PadSync/Chat/ReplyViewer.swift`, `ios/PadSync/Cards/{CardsBrowser,Remote}.swift`
      - `ios/PadSyncUITests/ShellUITests.swift` (`PadCardsUITests` rewritten for the display and
        read-only browse, `NotebookOpenTimingUITests` added)
      - `.claude/skills/ink-bug/scripts/ink-repro.mjs`
    - Checks:
      - The iOS build passes.
      - `ink-repro.mjs ledger --native`: all 57 Pencil baseline tests pass. The native write,
        section-grow, lasso-move and erase scenarios show 0 violations, and the Mac converged in
        13–30 ms.
      - iPad UI tests pass, including `PadCardsUITests`, `ShellUITests`,
        `AccessibilityUITests/testPadScreens` and `NotebookOpenTimingUITests`.
      - Full verify (`--run`): native near-miss, the whole iOS test suite and the native harness
        pass.
      - Two-device checks on a private Worker: check, live, ink, subagents, cards, capture and
        study-questions pass. course-offline, citations, resume and problem-sheet failed while iOS
        builds and UI tests ran beside them. Run again on a quiet machine with a fresh build, all
        four pass.
    - Pending: the owner's check on the iPad (instant open, the side panel, circles dimming while
      writing, Cards as the remote's display).

- [x] 11 **The iPhone.**
  - **Delivers:**
    - Two tabs, Cards and Capture, with the reader and Settings behind a profile button (P-43,
      `ios/PadSync/Shell/AppShell.swift`, `PhoneCards.swift`, `CaptureScreen.swift`).
    - The remote icon in the top left while a display is nearby (H-091; one pulse on appearance,
      see §2).
    - The camera opens at once (H-092).
    - Saving goes to a Quick captures inbox, with Move (H-093).
    - A bottom toast with Undo (M-180).
    - A document-scan toggle (M-183).
    - A recording waveform (M-185).
    - Card stamps in the corner (L-464).
    - Remote status text after 3 seconds (L-466).
    - Capture pill: a live dot, a Change chevron, glass side buttons, recents first and Latest page
      (L-469–L-474).
    - Notification recovery (L-476).
  - **Acceptance:** simulator screenshots from the screenshot-tour skill.
  - **Gate:**
    - the iOS build
    - `npm run check:devices` (the remote)
    - **Pending:** a device check by the owner on the iPhone.
  - **Done (2026-12-12), apart from the owner's device check.**
    - **Two tabs** (P-43): Cards and Capture. Library and Settings are behind the Account button
      on Cards and open over it, so a notebook opened from the library still covers everything.
      Shortcuts to `/` push the library.
    - **The remote icon** (H-091) sits in the top left while a Mac or iPad shows Cards. It pulses
      once when it appears, then stays still (§2). The bottom offer is gone.
    - **The camera** (H-092) starts the moment Capture is tapped, without waiting for the page to
      be found. It starts only then: the tab view builds both tabs at launch, so before this the
      permission prompt could come up over Cards. Checked on a simulator with permissions reset:
      launching shows Cards with no prompt.
    - **Quick captures** (H-093): with no page open on the iPad or Mac and none picked, a photo or
      voice note goes straight to the last page of a "Quick captures" notebook, made on first use.
      The status line then offers Move, which copies it to a picked page and deletes the original,
      so sync carries both.
    - **Undo** (M-180) is a bottom toast saying what it takes back ("Marked Good", "Approved",
      "Excluded", "Change requested").
    - **Capture controls:**
      - Flash and a document-scan toggle at the top right (M-183). The scan uses VisionKit's
        document camera and is hidden where it isn't supported, such as the simulator.
      - A live level meter in the recording pill (M-185).
      - Glass circles behind the photo and microphone buttons (L-471).
      - "Open Settings" under the camera-denied message (L-472, P-29).
    - **Card stamps** sit in the top corner the card swings away from (L-464).
    - **The remote** says "Connecting to your Mac or iPad…" and shows the troubleshooting line
      only after 3 s without a screen (L-466).
    - **The capture pill** has a green live dot when the page is open on the iPad or Mac now, and
      a chevron after Change (L-469, L-470).
    - **The page picker** lists recently edited notebooks first and has a Latest page row
      (L-473, L-474).
    - **Blocked notifications** show a warning icon and an amber line above the fix (L-476).
    - Files:
      - `ios/PadSync/Shell/AppShell.swift`, `ios/PadSync/Cards/{PhoneCards,Remote}.swift`
      - `ios/PadSync/Capture/{CaptureScreen,CaptureModel,DocumentScanner}.swift`
      - `ios/PadSync/Controls/Prompts.swift` (the recorder's level),
        `ios/PadSync/Settings/SettingsScreen.swift`
      - `ios/PadSyncUITests/{ShellUITests,AccessibilityUITests}.swift`: the library through
        Account, Undo by its toast, and `PhoneCaptureUITests` rewritten for Quick captures then
        Move.
    - Checks:
      - The iOS build passes for iPhone and iPad.
      - iPhone UI tests (iPhone Air simulator) pass: `PhoneCardsUITests`,
        `PhoneCaptureUITests/testQuickCaptureThenMove`, `ShellUITests` (browse, read, search) and
        `AccessibilityUITests/testPhoneScreens`. The first audit run failed only because a fresh
        simulator showed the system camera prompt; once answered, it passes.
      - Full verify: the whole iOS test suite, the native harness, the web build and `dev:capture`
        pass.
      - Screenshot tour (`iphone-sim`: library, cards, capture). The capture shot shows the live
        dot, Change with its chevron and the glass side buttons. All three shots are covered by a
        system camera prompt left on that shared simulator by the first tour run, from before the
        camera-start fix. It stays after reinstalling and granting access, and only goes when the
        prompt is answered on screen.
    - Pending: the owner's check on the iPhone (the remote icon beside a display, the document
      scan, the level meter, Quick captures on a real camera).

- [x] 12 **Cross-device moments and the end-to-end pass.**
  - **Delivers:**
    - Paired quiet confirmations (P-46, L-044, L-048): the sender names where it went, and the
      receiver marks where it landed.
    - Same names, icons and order on every device (P-45).
    - Rerun the questionnaire's screenshot tour and set each screen beside its "before" shot in one
      HTML sheet.
  - **Acceptance:** the full `/verify --run`. Every High question's chosen behaviour is checked
    against the new screenshots, and any that aren't met are listed.
  - **Gate:** `/verify --run`, `npm run check:devices`, `npm run check:mac-app`.
  - **Done (2026-12-12), apart from the owner's device checks and the gaps listed below.**
    - **Paired confirmations** (P-46, L-044, L-048):
      - After an iPad prompt, the note says "Sent to your Mac · <chat name>", or "Sent to “<chat>” ·
        no Mac has it open". The name is cut to one 28-character line, and the reply viewer shows it
        whole ("In …").
      - On the Mac, the web chat marks each turn the iPad asked "From your iPad", where it lands.
      - `SentReceiptTests` covers the wording and the shortening.
      - No two-device check drives an iPad prompt into the Mac's chat, so the mark itself is checked
        only by typecheck, lint and the chat tests.
    - **Same names, icons and order** (P-45):
      - The iPad sidebar now matches the Mac: Library, Today (the iPad's own), Cards, then
        "Collections" (was "Folders") with courses first and Books at its end, then Recently
        deleted and Settings.
      - Every native Cards icon is `rectangle.on.rectangle.angled`: the Mac's sidebar, ⌘K and
        empty Browse, and the iPhone reader's Cards button.
    - **Before and after:** [docs/ui-redesign-shots/index.html](ui-redesign-shots/index.html)
      sets each questionnaire screenshot beside its new one.
      - 20 tour shots: iPad and iPhone native, the Mac-size web, the iPad web.
      - 13 native Mac shots, from the Debug app's in-process snapshot against a private Worker.
      - Not retaken: the course folder and course list (no seeded course) and the web-mode-in-app
        shot (that switch was removed in step 4).
    - **Fixed during the review:**
      - The web library's Resume banner and Today card became one compact home strip, as on the
        Mac (P-15, H-038). Today shows its next step with Start, with the full list behind a
        chevron. Resume is a chip, and Not now is an ×.
      - The iPad library's sort button shows the order's name, "Recent" (L-412). A toolbar `Label`
        showed only its icon.
      - The Mac's empty Sources page has New Course… as its one action (P-17).
    - **High questions against the new screenshots.** Met: H-001–H-007, H-014–H-020, H-022,
      H-023, H-026, H-029, H-032–H-039, H-041, H-047–H-052, H-054, H-059–H-061, H-063–H-068,
      H-070, H-071, H-074, H-076–H-078, H-080–H-083, H-086, H-091–H-093 and H-098. Not shown by a
      screenshot, so checked in each step's evidence instead: H-009–H-013, H-021, H-025, H-027,
      H-028, H-030, H-031, H-040, H-042–H-046, H-053, H-055–H-058, H-062, H-069, H-072, H-073,
      H-075, H-079, H-084, H-085, H-087–H-090, H-094 and H-099. **Not met, or only in part:**
      - **H-024** (a capture's arrival on the iPad): the phone names where a capture went, but the
        iPad doesn't yet mark where it landed.
      - **H-053, H-058 on the web:** the native Mac chat has one context chip and a quiet model
        menu. The web composer still shows four scope chips (Section, + Above, + Below, iPad) and
        the Search and Code toggles.
      - **H-095:** the web, and the Mac, show the iPad's notebook both in the sidebar ("On your
        iPad") and in the home strip's Resume chip.
      - **H-097:** the web notebook in a desktop browser still shows the full vertical drawing
        toolbar.
      - **H-100:** `/sources` without a course shows its empty state without the sidebar (recorded
        under step 9).
      - On the native Mac at 72%, the notebook's page is wider than the space beside the chat and
        runs under it.
    - Files:
      - `ios/PadSync/Chat/{MacChat,ReplyViewer}.swift`, `ios/PadSync/Controls/Prompts.swift`,
        `ios/PadSync/Notebook/{NotebookViewController,ReaderBar}.swift`,
        `ios/PadSync/Shell/AppShell.swift`, `ios/PadSync/Library/LibraryView.swift`,
        `ios/PadSyncTests/MacChatTests.swift`
      - `mac/PadSyncMac/Shell/{MacSidebar,MacCommandPalette,MacShellView}.swift`,
        `mac/PadSyncMac/Cards/MacCardsView.swift`, `mac/PadSyncMac/Sources/MacSourcesView.swift`
      - `src/components/chat/useChat.ts`, `src/components/chat/{ChatPanel,Conversation,Message}.tsx`,
        `src/components/{Library,DailySession,ResumeBanner}.tsx`
      - `docs/ui-redesign-shots/` (33 shots and `index.html`)
      - `scripts/two-device/artifacts.mjs`: it now expects the native layout by default (WebKit
        left the app in `fb61c509`, Dec 8); `WEBKIT=1` checks the old renderer.
    - **The final gate**, `verify --run --keep-going --base ec65bd0b` with every two-device check and
      `mac-app`:
      - Passed: typecheck, lint, pencil, goldens, `ios-renderer`, build, Mac unit tests, the whole
        iOS suite, native near-miss, native harness, `native-web`, `mac-app` (618 s), and the
        two-device check, live, resume, ink, subagents, study-questions, capture, a11y and cards.
      - Failed in the shared run, then passed alone: the markdown-streaming timing unit test,
        citations, course-offline and problem-sheet. Problem-sheet picked up another check's
        "Board" notebook in the shared Worker room.
      - `native-artifacts`: `artifacts.mjs` failed only because it still expected the WebKit
        producer. With the default fixed, its 19 steps pass. **`sheet-links.mjs` fails, and the
        cause predates the redesign:** since Dec 8 the native layout (`NativePageLayout.swift`)
        draws an HTML page as plain text and records no problem regions, so "Work on it on its
        sheet" can't appear on a Reference page. Recorded here, not fixed: it's layout work outside
        this plan.
      - The "new entity kind" warning is the pattern matching `kind: "…"` text in the diff. No new
        kind was added: Quick captures uses existing notebook, image and text rows.
    - Pending: the owner's checks on the devices for steps 10 and 11, and the iPad → Mac "From
      your iPad" mark with the real bridge.
  - **Follow-up (2026-12-12): the High answers left open above, resolved.**
    - **H-024:** an iPhone capture that lands on an open iPad page gets a quiet outline for 4 s,
      only its opacity changing, and a note: "Photo from your iPhone · Page 2" (`SectionView`,
      `EditorContext.onCaptureLanded`).
    - **H-053, H-058 on the web:** the composer has one context chip ("Page 1", "Page 1 + above",
      "Screen", or the scope chosen). Section, + Above, + Below and Screen moved into its menu and
      keep ⌥1–⌥4. The Search and Code chips are gone; both stay in the + menu with On/Off.
    - **H-095:** when a session to resume is on the notebook the sidebar already shows as "On your
      iPad", Resume goes on that row and the home strip leaves it out. This is on the web
      (`useResumeSession`, `LibrarySidebar`'s `resume`) and on the Mac, where the row resumes at the
      session's page and `HomeStrip` drops the chip. A session on another notebook keeps its chip.
    - **H-097:** in a desktop browser (a fine pointer and no touch), the web notebook's collapsed
      tool sidebar shows only the tool in use. Expanding it, or the keys, reach the rest. Touch and
      pen keep every tool one tap away.
    - **H-100:** `/sources` without a course shows the Library's sidebar beside its empty state; a
      folder there opens in the Library. Superseded on 2026-12-22: the sidebar has no Sources row on
      either platform, so this address opens the Library. A course's row counts its files that need
      attention, and on the Mac right-click opens its Sources.
    - **The native Mac notebook** fits the page to its pane, refitting as the chat or outline opens,
      until you zoom yourself. "Fit Width" in the ⋯ menu goes back to fitting.
    - The new shots are in `docs/ui-redesign-shots/` (the Mac-size web library, notebook and
      Sources, and the native Mac screens).
    - Checks:
      - Full verify (`--base 7cfe518c`, every two-device check and `mac-app`): typecheck, lint, Mac
        unit, native near-miss, native harness, build, `mac-app`, and the two-device check, live,
        ink, subagents, cards, resume, capture, study-questions and a11y pass.
      - `library-polish.test.ts` mocked `ResumeBanner` without the new `useResumeSession`; the mock
        now has it. All unit tests pass: 1857, 1 skipped.
      - `ios-unit` hit xcodebuild's empty "exit code 0" error; run again, 212 tests pass.
      - Citations, course-offline and problem-sheet failed in the shared Worker room, as before, and
        pass alone.

## 5. Progress log

(Record each step's outcome, changed files, commands and results here, as `docs/mac-native-plan.md`
does.)

## Evidence log

Appended by `.claude/skills/plan-loop/scripts/plan.mjs gate`: the exact commands and their results.

- **1 gate, 2026-12-12** (passed;  2 files changed, 51 insertions(+), 24 deletions(-)):
  - `node .claude/skills/dev-docs-sync/scripts/docs-check.mjs check` → exit 0 in 0 s: ✓ terms used in chapters exist in terms.json: 110 terms / ✓ terms.json entries complete / ✓ code paths named in chapters exist
  - Files: `docs/developer/00-philosophy.md`, `docs/developer/02-data-model.md`

- **2 gate, 2026-12-12** (FAILED;  43 files changed, 255 insertions(+), 182 deletions(-)):
  - `npm run typecheck` → exit 1 in 1 s: bridge/visual-compiler.ts(291,20): error TS2307: Cannot find module '@resvg/resvg-js' or its corresponding type declarations.
  - `npm run lint` → exit 0 in 9 s: ✖ 5 problems (0 errors, 5 warnings)
  - `npm run check:golden` → exit 0 in 1 s: > padsync@0.1.0 check:golden /  Test Files  13 passed (13) /       Tests  13 passed (13)
  - `npx vitest run tests/mac-app.test.ts tests/agent-skills.test.ts` → exit 0 in 0 s:  Test Files  2 passed (2) /       Tests  52 passed (52)
  - Files: `ios/PadSync/UI/PadUI.swift`, `mac/PadSyncMac/Design/PadTheme.swift`, `src/components/Bookshelf.tsx`, `src/components/ContextControls.tsx`, `src/components/LassoSettingsPanel.tsx`, `src/components/Library.tsx`, `src/components/LibraryNav.tsx`, `src/components/MaterialPanel.tsx`, `src/components/ModelSettings.tsx`, `src/components/PaperPicker.tsx`, `src/components/PdfImport.tsx`, `src/components/PenSettings.tsx`, `src/components/RadialFan.tsx`, `src/components/RailSettings.tsx`, `src/components/SettingsView.tsx`, `src/components/SidePanel.tsx`, `src/components/StudyPanel.tsx`, `src/components/SyncBadge.tsx`, `src/components/SyncTimingSettings.tsx`, `src/components/Toolbar.tsx` and 23 more

- **2 gate, 2026-12-12** (passed;  44 files changed, 282 insertions(+), 182 deletions(-)):
  - `npm run typecheck` → exit 0 in 4 s: > padsync@0.1.0 typecheck / > tsc --noEmit && tsc --noEmit -p bridge && tsc --noEmit -p worker && tsc --noEmit -p tests/tsconfig.worker.json
  - `npm run check:golden` → exit 0 in 2 s: > padsync@0.1.0 check:golden /  Test Files  13 passed (13) /       Tests  13 passed (13)
  - Files: `docs/ui-redesign-plan.md`, `ios/PadSync/UI/PadUI.swift`, `mac/PadSyncMac/Design/PadTheme.swift`, `src/components/Bookshelf.tsx`, `src/components/ContextControls.tsx`, `src/components/LassoSettingsPanel.tsx`, `src/components/Library.tsx`, `src/components/LibraryNav.tsx`, `src/components/MaterialPanel.tsx`, `src/components/ModelSettings.tsx`, `src/components/PaperPicker.tsx`, `src/components/PdfImport.tsx`, `src/components/PenSettings.tsx`, `src/components/RadialFan.tsx`, `src/components/RailSettings.tsx`, `src/components/SettingsView.tsx`, `src/components/SidePanel.tsx`, `src/components/StudyPanel.tsx`, `src/components/SyncBadge.tsx`, `src/components/SyncTimingSettings.tsx` and 24 more

- **3 gate, 2026-12-12** (passed;  13 files changed, 70 insertions(+), 67 deletions(-)):
  - `npm run typecheck` → exit 0 in 3 s: > padsync@0.1.0 typecheck / > tsc --noEmit && tsc --noEmit -p bridge && tsc --noEmit -p worker && tsc --noEmit -p tests/tsconfig.worker.json
  - `npx vitest run tests/library-dialogs.test.ts tests/chat-ui-client.test.ts` → exit 0 in 0 s:  Test Files  2 passed (2) /       Tests  17 passed (17)
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/Chat/MacChatModel.swift`, `mac/PadSyncMac/Chat/MacChatView.swift`, `mac/PadSyncMac/Design/PadTheme.swift`, `mac/PadSyncMac/Library/LibraryCards.swift`, `mac/PadSyncMac/Library/MacLibraryView.swift`, `src/components/Library.tsx`, `src/components/chat/ChatPanel.tsx`, `src/components/chat/Message.tsx`, `src/globals.css`, `src/lib/chat-ui.ts`, `tests/chat-ui-client.test.ts`, `tests/library-dialogs.test.ts`

- **4 gate, 2026-12-12** (passed;  22 files changed, 1107 insertions(+), 781 deletions(-)):
  - `xcodebuild -project mac/PadSyncMac.xcodeproj -scheme PadSyncMac -configuration Debug -derivedDataPath mac/build -destination platform=macOS build -quiet` → exit 0 in 2 s: { platform:macOS, arch:arm64, id:00006050-001E40693A89401C, name:My Mac } / { platform:macOS, arch:x86_64, id:00006050-001E40693A89401C, name:My Mac }
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/App/AppDelegate.swift`, `mac/PadSyncMac/App/MainMenu.swift`, `mac/PadSyncMac/App/Notifier.swift`, `mac/PadSyncMac/Bridge/Bridge.swift`, `mac/PadSyncMac/Bridge/BridgeMenu.swift`, `mac/PadSyncMac/Chat/MacChatModel.swift`, `mac/PadSyncMac/Chat/MacChatView.swift`, `mac/PadSyncMac/Debug/TestControlServer.swift`, `mac/PadSyncMac/Library/LibraryBanners.swift`, `mac/PadSyncMac/Library/LibraryDialogs.swift`, `mac/PadSyncMac/Library/MacLibraryModel.swift`, `mac/PadSyncMac/Library/MacLibraryScrollView.swift`, `mac/PadSyncMac/Library/MacLibraryView.swift`, `mac/PadSyncMac/Notebook/MacNotebookCanvas.swift`, `mac/PadSyncMac/Notebook/MacNotebookView.swift`, `mac/PadSyncMac/Shell/MacAppModel.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `mac/PadSyncMac/Shell/MacSidebar.swift`, `mac/PadSyncMac/Window/MainWindowController.swift` and 2 more

- **5 gate, 2026-12-12** (passed;  22 files changed, 1112 insertions(+), 782 deletions(-)):
  - `xcodebuild test -project mac/PadSyncMac.xcodeproj -scheme PadSyncMac -destination platform=macOS -quiet -only-testing:PadSyncMacTests/LibraryScrollPerformanceTests -only-testing:PadSyncMacTests/LibraryParityTests` → exit 0 in 7 s: 2026-12-12 11:26:03.523 xcodebuild[8076:37293706] [MT] IDETestOperationsObserverDebug: 0.000 sec, +0.000 sec -- start / 2026-12-12 11:26:03.523 xcodebuild[8076:37293706] [MT] IDETestOperationsObserverDebug: 4.829 sec, +4.829 sec -- end
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/App/AppDelegate.swift`, `mac/PadSyncMac/App/MainMenu.swift`, `mac/PadSyncMac/App/Notifier.swift`, `mac/PadSyncMac/Bridge/Bridge.swift`, `mac/PadSyncMac/Bridge/BridgeMenu.swift`, `mac/PadSyncMac/Chat/MacChatModel.swift`, `mac/PadSyncMac/Chat/MacChatView.swift`, `mac/PadSyncMac/Debug/TestControlServer.swift`, `mac/PadSyncMac/Library/LibraryBanners.swift`, `mac/PadSyncMac/Library/LibraryDialogs.swift`, `mac/PadSyncMac/Library/MacLibraryModel.swift`, `mac/PadSyncMac/Library/MacLibraryScrollView.swift`, `mac/PadSyncMac/Library/MacLibraryView.swift`, `mac/PadSyncMac/Notebook/MacNotebookCanvas.swift`, `mac/PadSyncMac/Notebook/MacNotebookView.swift`, `mac/PadSyncMac/Shell/MacAppModel.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `mac/PadSyncMac/Shell/MacSidebar.swift`, `mac/PadSyncMac/Window/MainWindowController.swift` and 2 more

- **6 gate, 2026-12-12** (passed;  17 files changed, 134 insertions(+), 179 deletions(-)):
  - `npm run typecheck` → exit 0 in 4 s: > padsync@0.1.0 typecheck / > tsc --noEmit && tsc --noEmit -p bridge && tsc --noEmit -p worker && tsc --noEmit -p tests/tsconfig.worker.json
  - `npx vitest run tests/chat-ui-helpers.test.ts tests/chat-ui-render.test.ts tests/chat-subagents.test.ts` → exit 0 in 1 s:  Test Files  3 passed (3) /       Tests  18 passed (18)
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/Chat/MacChatView.swift`, `mac/PadSyncMac/Notebook/MacNotebookView.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `scripts/two-device/cards.mjs`, `scripts/two-device/subagents.mjs`, `src/components/AskPanel.tsx`, `src/components/ReturnedFiles.tsx`, `src/components/chat/Composer.tsx`, `src/components/chat/Conversation.tsx`, `src/components/chat/Message.tsx`, `src/components/chat/Subagents.tsx`, `src/lib/chat-ui.ts`, `src/main.tsx`, `tests/chat-subagents.test.ts`, `tests/chat-ui-helpers.test.ts`, `tests/chat-ui-render.test.ts`

- **7 gate, 2026-12-12** (passed;  7 files changed, 369 insertions(+), 196 deletions(-)):
  - `npx vitest run tests/cards` → exit 0 in 3 s:  Test Files  3 passed (3) /       Tests  17 passed (17)
  - `npm run check:golden` → exit 0 in 1 s: > padsync@0.1.0 check:golden /  Test Files  13 passed (13) /       Tests  13 passed (13)
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/Cards/MacCardsView.swift`, `mac/PadSyncMac/Design/PadTheme.swift`, `mac/PadSyncMac/Library/MacBookshelfView.swift`, `mac/PadSyncMac/Library/MacLibraryView.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `src/globals.css`

- **8 gate, 2026-12-12** (passed;  8 files changed, 341 insertions(+), 312 deletions(-)):
  - `xcodebuild test -project mac/PadSyncMac.xcodeproj -scheme PadSyncMac -destination platform=macOS -quiet -only-testing:PadSyncMacTests/HybridShellTests -only-testing:PadSyncMacTests/FullNativeTests` → exit 0 in 3 s: 2026-12-12 11:45:55.243 xcodebuild[29604:37400447] [MT] IDETestOperationsObserverDebug: 0.000 sec, +0.000 sec -- start / 2026-12-12 11:45:55.243 xcodebuild[29604:37400447] [MT] IDETestOperationsObserverDebug: 1.240 sec, +1.240 sec -- end
  - Files: `docs/ui-redesign-plan.md`, `mac/PadSyncMac/App/AppDelegate.swift`, `mac/PadSyncMac/App/MainMenu.swift`, `mac/PadSyncMac/Settings/MacSettingsView.swift`, `mac/PadSyncMac/Shell/MacAppModel.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `mac/PadSyncMac/Sources/MacSourcesModel.swift`, `mac/PadSyncMac/Sources/MacSourcesView.swift`

- **9 gate, 2026-12-12** (passed;  22 files changed, 261 insertions(+), 124 deletions(-)):
  - `npm run typecheck` → exit 0 in 3 s: > padsync@0.1.0 typecheck / > tsc --noEmit && tsc --noEmit -p bridge && tsc --noEmit -p worker && tsc --noEmit -p tests/tsconfig.worker.json
  - `npm run check:golden` → exit 0 in 1 s: > padsync@0.1.0 check:golden /  Test Files  13 passed (13) /       Tests  13 passed (13)
  - `npm run check:ios-renderer` → exit 0 in 0 s: > padsync@0.1.0 check:ios-renderer
  - Files: `docs/ui-redesign-plan.md`, `ios/PadSync/Renderer/renderer.css`, `public/sw.js`, `scripts/two-device/cards.mjs`, `scripts/vite-plugins.ts`, `src/components/Bookshelf.tsx`, `src/components/Library.tsx`, `src/components/LibraryNav.tsx`, `src/components/NotebookEditor.tsx`, `src/components/SettingsView.tsx`, `src/components/SyncBadge.tsx`, `src/components/cards/CardsLink.tsx`, `src/components/cards/CardsView.tsx`, `src/components/doc/DocNav.tsx`, `src/components/doc/DocPage.tsx`, `src/components/sources/PipelinePanel.tsx`, `src/components/sources/SourcesView.tsx`, `src/globals.css`, `src/lib/course-jobs.ts`, `tests/course-jobs.test.ts` and 2 more

- **10 gate, 2026-12-12** (passed;  18 files changed, 480 insertions(+), 397 deletions(-)):
  - `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M5)' -derivedDataPath ios/build CODE_SIGNING_ALLOWED=NO build -quiet` → exit 0 in 3 s
  - `npm run test:pencil` → exit 0 in 1 s: > padsync@0.1.0 test:pencil /  Test Files  4 passed (4) /       Tests  57 passed (57)
  - Files: `.claude/skills/ink-bug/scripts/ink-repro.mjs`, `docs/ui-redesign-plan.md`, `ios/PadSync/Cards/CardsBrowser.swift`, `ios/PadSync/Cards/Remote.swift`, `ios/PadSync/Chat/ReplyViewer.swift`, `ios/PadSync/Controls/Fan.swift`, `ios/PadSync/Controls/ToolCircles.swift`, `ios/PadSync/Library/LibraryView.swift`, `ios/PadSync/Notebook/ExamBar.swift`, `ios/PadSync/Notebook/MaterialSheet.swift`, `ios/PadSync/Notebook/NotebookScreen.swift`, `ios/PadSync/Notebook/NotebookViewController.swift`, `ios/PadSync/Notebook/PaperSheet.swift`, `ios/PadSync/Notebook/SectionView.swift`, `ios/PadSync/PadSyncApp.swift`, `ios/PadSync/Settings/WritingSettingsScreen.swift`, `ios/PadSync/Today/TodayView.swift`, `ios/PadSyncUITests/ShellUITests.swift`

- **11 gate, 2026-12-12** (passed;  10 files changed, 356 insertions(+), 98 deletions(-)):
  - `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPhone Air' -derivedDataPath ios/build CODE_SIGNING_ALLOWED=NO build -quiet` → exit 0 in 7 s: error: the following command failed with exit code 0 but produced no further output / error: the following command failed with exit code 0 but produced no further output
  - Files: `docs/ui-redesign-plan.md`, `ios/PadSync/Capture/CaptureModel.swift`, `ios/PadSync/Capture/CaptureScreen.swift`, `ios/PadSync/Cards/PhoneCards.swift`, `ios/PadSync/Cards/Remote.swift`, `ios/PadSync/Controls/Prompts.swift`, `ios/PadSync/Settings/SettingsScreen.swift`, `ios/PadSync/Shell/AppShell.swift`, `ios/PadSyncUITests/AccessibilityUITests.swift`, `ios/PadSyncUITests/ShellUITests.swift`

- **12 gate, 2026-12-12** (passed;  22 files changed, 202 insertions(+), 47 deletions(-)):
  - `npm run typecheck` → exit 0 in 4 s: > padsync@0.1.0 typecheck / > tsc --noEmit && tsc --noEmit -p bridge && tsc --noEmit -p worker && tsc --noEmit -p tests/tsconfig.worker.json
  - `npx vitest run tests/daily-session.test.ts tests/chat-ui-render.test.ts tests/chat-ui-helpers.test.ts` → exit 0 in 1 s:  Test Files  3 passed (3) /       Tests  19 passed (19)
  - Files: `docs/ui-redesign-plan.md`, `ios/PadSync/Chat/MacChat.swift`, `ios/PadSync/Chat/ReplyViewer.swift`, `ios/PadSync/Controls/Prompts.swift`, `ios/PadSync/Library/LibraryView.swift`, `ios/PadSync/Notebook/NotebookViewController.swift`, `ios/PadSync/Notebook/ReaderBar.swift`, `ios/PadSync/Shell/AppShell.swift`, `ios/PadSyncTests/MacChatTests.swift`, `mac/PadSyncMac/Cards/MacCardsView.swift`, `mac/PadSyncMac/Shell/MacCommandPalette.swift`, `mac/PadSyncMac/Shell/MacShellView.swift`, `mac/PadSyncMac/Shell/MacSidebar.swift`, `mac/PadSyncMac/Sources/MacSourcesView.swift`, `scripts/two-device/artifacts.mjs`, `src/components/DailySession.tsx`, `src/components/Library.tsx`, `src/components/ResumeBanner.tsx`, `src/components/chat/ChatPanel.tsx`, `src/components/chat/Conversation.tsx` and 2 more
