# The web app

The web app is every screen of padSync except the native notebook editor: the library, the notebook
editor on the Mac (and in the iPad's browser), the side panel and chat, flashcards, course pages,
settings and this guide. This chapter covers how it is built and served, how it works offline, and
the screens around the editor. The editor and the handwriting engine have their own chapter,
[Ink and the notebook editor](#md-ink-and-the-notebook-editor).

## Built as static files

The app is a React [[single-page-app]] built with [[vite]] (`vite.config.ts`) and routed with
[[React Router|react-router]]. `npm run build` writes a [[static-export]] to `out/`: plain HTML,
JavaScript and CSS files that any web server could serve. The Worker serves them as static assets.

Why static? Because every screen reads the device's own database, which only exists in the
browser. There is nothing useful a server could render ahead of time, and a static app can be
cached in full for offline use.

The consequences show up throughout the code:

- **One page, every screen.** `index.html` loads `src/main.tsx`, which lists the routes. Each
  screen's code is loaded the first time it's opened, and moving to a screen waits for its code
  rather than flashing a blank page.
- **The addresses stay plain files.** The build writes a copy of the page for each screen
  (`notebook.html`, `cards.html`, …) and a `404.html`, so the Worker serves them as ordinary files
  (`/notebook` is `notebook.html`), and a missing file still gets a 404 rather than a page. The
  plugins that do this are in `scripts/vite-plugins.ts`.
- **App-wide services start in one place.** `src/components/AppShell.tsx` stays mounted while you
  move between screens and starts the things that run whatever screen you are on: sync, the
  device-settings backup, guest mode, the course job tracker (`src/lib/course-jobs.ts`), and the
  collectors that turn finished chat turns into study records and card drafts. They start once per
  page load.
- **No server redirects.** The Worker redirects the retired `/import` and `/prompt` addresses to `/`
  itself; any other unknown address shows `404.html`, which sends you to the library.
- **Query strings carry ids.** `/notebook?id=…` is the same page whatever the id; the screen reads
  the id in the browser. The iPad app and old links open these addresses directly, so they don't
  change.

### The screens

| Route | Screen | What it's for |
| --- | --- | --- |
| `/` | `Library.tsx` | Folders, notebooks, the books shelf, courses, importing, search, *Continue*, *Recently deleted*. |
| `/notebook?id=…` | `NotebookEditor.tsx` | Writing, the toolbar, and on the Mac the side panel. In the iOS app, the native editor opens instead. |
| `/cards?notebook=…` | `cards/CardsView.tsx` | Reviewing, approving and browsing flashcards, with the cards chat beside them. |
| `/sources?…` | `sources/SourcesView.tsx` | A course: its files, the pipeline that turns them into pages, the orphan tray. |
| `/settings` | `SettingsView.tsx` | Device and account settings, AI models, device tokens, diagnostics. |
| `/pencil-test`, `/pencil-lab` | `PencilTestView.tsx`, `PencilLab.tsx` | Recording raw Pencil input, and replaying it through the handwriting engine. |
| `/doc` | `src/components/doc/` | This guide, rendered at build time from `docs/developer/`. |

## Working offline: the service worker

The iPad must work on a plane, so the app installs a [[service-worker]] (`public/sw.js`) that keeps
a complete copy of the current build.

The service worker needs to know every file of the build, including the screens loaded on demand
and the pdf.js worker. After each build, a Vite plugin (`offlinePlugin` in `scripts/vite-plugins.ts`)
lists every content-hashed file under `/assets/` into `sw-assets.js`. Without these, the page alone
can't start the app offline. Every screen is the same page, so the service worker keeps one copy of
it and answers each screen's address with it.

Each build gets its own cache, named `padsync-build-<random id>`. When a new build installs, files
that an older build already has (same content hash, same name) are copied across instead of
downloaded again. Pages and their data always come from the installed build, never from the
network, so a page and its JavaScript can never come from two different deploys. When a new
deploy is waiting, the app shows an update prompt (`UpdatePrompt.tsx`).

## The library

`Library.tsx` (with `LibraryNav.tsx` for the sidebar and `src/lib/library.ts` for the pure logic) is
the home screen:

- **Folders and notebooks** in a tree. Notebooks can be moved, renamed, deleted (to *Recently
  deleted*) and exported. Deleting a folder moves whatever was inside it up to the nearest surviving folder, so nothing is
  lost, and undoing puts everything back where it was (`deleteFolders`, `restoreFolders` in
  `src/lib/store.ts`).
- **Search** is literal and case-insensitive over titles, plus handwriting search inside the iOS app
  (the app's native store recognises handwriting with Apple's Vision framework).
- **Continue** shows the three or four notebooks opened or edited last.
- **Thumbnails** (`src/lib/thumbnail.ts`) are drawn from local rows when a card scrolls into view,
  never stored.
- **Courses** are folders with a course code. The library marks a course whose Mac job is running.
- **Books** live on their own shelf (`Bookshelf.tsx`), apart from notebooks.

"Last edited" and page counts are computed from database indexes alone
(`lastEditedTimes`, `sectionCountsByNotebook` in `src/lib/store.ts`) rather than by reading rows:
a library with tens of thousands of strokes would otherwise be slow to open.

## Getting content in

| What | How | Where |
| --- | --- | --- |
| **PDF** | *Import PDF* on the library, or drop a file. Each page becomes a section. | `PdfImport.tsx`, `src/lib/pdf.ts`, `src/lib/pdf-meta.ts` |
| **HTML study page** | Drop a padSync HTML file. Each `<section data-concept>` becomes a section. | `src/lib/html-page.ts` |
| **Markdown, notebook JSON** | Drop the file; parsed into blocks. AI output is normalised and validated section by section, so one bad section doesn't sink the rest. | `src/lib/schema.ts`, `src/lib/roundtrip.ts` |
| **EPUB** | Drop the file; it goes to the books shelf. | `src/lib/epub.ts`, `src/lib/zip.ts` |
| **Problem sheet** | Imported as questions to write on, each matched to its worked solution. | `ProblemSheetImport.tsx`, `src/lib/problem-sheet.ts` |
| **Share sheet (iPad app)** | Share a PDF to padSync from any app. | `src/lib/inbox.ts`, `ios/PadSyncShare` |

Before converting, a **fidelity preview** (`src/lib/fidelity.ts`, `FidelityPreviewDialog.tsx`) shows
what will survive the conversion and what won't (for example, unsupported maths or pictures), so
you can cancel before anything is written.

### PDFs in detail

PDFs are the most common import and the heaviest, so they get special treatment:

1. **In the browser**, [[pdf.js|pdfjs]] reads the file, counts the pages and extracts any text, and
   the browser computes the file's [[sha256]] fingerprint. Each page becomes a section scaled to
   1,376 units wide; an A4 portrait page is about 1,948 units tall. Limits: 100 MiB and 2,000 pages.
   Encrypted or broken PDFs show pdf.js's error. No OCR happens here: scanned pages stay pictures.
2. **The upload** goes straight to [[r2]], not through the Worker: the Worker signs short-lived
   upload addresses ([[presigned-url]]s) and the browser sends the file in 8 MiB parts
   ([[multipart-upload]]), one part at a time. This sidesteps any request-size limit.
3. **The notebook and all its sections** are saved in one transaction, so an interrupted import
   leaves nothing half-made.
4. **On other devices**, the PDF is downloaded the first time the notebook is opened, checked
   against its size, signature and fingerprint, and cached in `meta` for offline use.

*Local only* keeps the PDF on the device without uploading it; other devices then see the sections
but not the pages.

Rendering is careful with memory, because the iPad has a hard limit on canvas size. A page is
rasterized only when it comes within 800 px of the screen, at the screen's pixel density (at most
2×, capped at 16 million pixels so a tall page stays under iOS Safari's canvas limit). Rasters are
kept in an [[lru]] cache with a byte budget and released when they scroll away. pdf.js's own worker
is turned off in favour of the browser's canvas, and a PDF's embedded scripts and actions never run.

### The share inbox

PDFs shared to the iPad app wait in its inbox (an [[app-group]] folder shared between the share
extension and the app). The library imports them one at a time, reading each from the app only when
its turn comes so only one PDF is in memory, and each file leaves the inbox only **after** its
notebook is saved. A crash mid-import never loses a shared file.

## Getting content out

- **PDF export** (`PrintNotebook.tsx`, `src/lib/pdf-export.ts`): each section is rendered off screen,
  one at a time, with ink painted from the database, and written as a JPEG page. Pages are images,
  not vector text. Available for a notebook (side panel) or several (library).
- **Copy a section** as an image or as text, from the side panel or the lasso.
- **Worksheets and reference sheets** (`src/lib/workbook-export.ts`, `src/lib/reference-sheet.ts`):
  printable practice with an answer key, and formula sheets capped to a page count.
- **Course downloads** (`src/lib/course-offline.ts`): a course's pages, cards and PDFs kept on this
  device for offline study.

## Books and reading mode

padSync can be a reading companion (`src/lib/epub.ts`, `src/lib/reading.ts`, `Bookshelf.tsx`):

- **Import.** An EPUB is read entirely in the browser; nothing is uploaded. Its chapters are turned
  into Markdown (paragraphs, headings, emphasis, quotes, lists, pictures), with the book's own CSS
  and scripts dropped. Books with DRM are refused with a message. Each chapter is split at paragraph
  breaks into screen-sized sections with a ruled notes margin on the right. The split is fixed at
  import, so your notes stay beside the line they were written next to. A PDF can also be read as a
  book, narrowed to 68% of the width with the margin beside it.
- **The shelf.** Books are kept apart from notebooks: they don't appear in folders, search, the
  cards picker or courses. The shelf tracks progress (not started, reading, finished), covers (the
  EPUB's cover, else its first picture or the first PDF page) and sorting.
- **Reading mode.** The prompt menu switches to reading prompts (Explain, Why it works, Words,
  Retell, Discuss, Recap so far). A **spoiler line** (`reached`) records the furthest page you have
  actually read: a page counts once it has been on screen for a while, so scrolling past doesn't.
  Every AI request from a book leaves out everything past the line, and includes `reading.md`
  telling the AI where you are and not to give away what's ahead.

## The Mac's side panel

On the Mac the editor shares the screen with `SidePanel.tsx`, which has these tabs:

- **Chat**: the full chat client (`src/components/chat/`); see
  [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice).
- **Section**: follow the iPad, the page's details and activity, copy it as an image or text, reveal
  its hidden solution, reorder pages.
- **Study**: the [[study-record]] for the concept on screen; see [Studying](#md-studying).
- **Lecture**: plays lecture recordings served by the Mac (`src/components/lecture/`).
- **Contents**: the notebook's pages.

### The adaptive layout

The panel changes width on its own, depending on what's happening on the iPad
(`src/lib/layout-mode.ts`):

```
mode:      "auto" | "drawing" | "chat"        (your choice, saved per device)
effective: "drawing" | "chat"                 (what's shown)

auto:
  ink, text or page edits arrive from another device → drawing (notebook and panel 50/50)
  15 seconds without any                              → chat    (panel takes 75%)
drawing / chat: fixed until you pick Auto again
```

The logic is a pure function that takes the current time as an input instead of reading a clock,
so tests can run it with plain numbers; a small hook (`useLayoutMode`) owns the timer. It has
[[hysteresis]]: once in drawing mode it stays at least 4 seconds, so one stray sync batch doesn't
make the layout flicker, and it never switches to chat while you're drawing on the Mac. The panel
never leaves less than 376 px for the notebook (a whole page at 25% zoom), and the notebook's zoom is
recalculated once the width animation ends, keeping the line at the top of the screen in place.

**"This section"** in the chat means the page the iPad is on while the iPad is in this notebook,
and otherwise the Mac's own current page. That way, asking about "this" from the Mac refers to what
you are writing on the iPad.

## Settings

`SettingsView.tsx` groups settings into sections: *Account and sync*, *Appearance*, *Notebook*,
*Touch gestures*, *Lasso*, *AI models*, *Performance*, *Mac bridge tokens*, *NUS Canvas* and
*Troubleshooting*. Some are per device (stored in `localStorage` and backed up per device kind),
others per account (stored in the room). The colour theme (`src/lib/theme.ts`) is applied by a tiny
script in the page head before anything paints, so a dark-mode user never sees a white flash; the
paper of a page stays light in both themes.

## Talking to the native iOS app

The current iOS app has no web screens. Builds from before the native screens (the hybrid app)
showed these pages in a web view, and the pages still cooperate with such a build until every
supported one has retired (docs/native-app-plan.md, step 12.3) (`src/lib/native.ts`). The app injects `window.padsyncNative` and listens on a message handler named
`padsync`:

- **Opening a notebook** posts `{ type: "openNotebook", id }` to the app instead of navigating, and
  the native editor opens over the web view.
- **Moving between web screens** without a reload: the app calls the function
  `exposeNativeNavigate` registers. A full reload would restart the whole web app, its database and
  sync, and flash a blank screen.
- **Being covered.** The app fires an event when a native notebook covers the web screens. The web
  page still reports itself as visible, so the app tells it, and the page syncs as if hidden.
- **Sharing the app's database.** `src/lib/native-store.ts` reads and writes the app's own SQLite
  store through a second handler, `padsyncStore`: flashcards, notebooks made in the web library,
  handwriting search and the share inbox. This avoids waiting for the server to carry native ink
  into the web view's own copy of the data.
- **Telling the app things**: the daily new-card limit, for its reminders and badge.

## Talking to the Mac app

Inside the Mac app ([The Mac app](#md-the-mac-app)) the page sees `window.padsyncMac` and posts to a
message handler of its own, `padsyncMac` (`src/lib/mac-app.ts`), never the iPad app's `padsync`, so
nothing the iPad app does natively switches on. The page keeps its socket and keeps listening while
the window is out of sight (`pageAwake()` in `src/lib/native.ts`), asks for notifications while
nobody looks at it (`notifyMac`), and sets the Dock badge to the cards waiting for approval
(`src/components/MacApp.tsx`). In a browser all of this does nothing.
