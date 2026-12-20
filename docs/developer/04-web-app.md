# The web app

The web app includes the library, notebook editor, side panel and chat, flashcards, course pages,
settings and this guide. Older Mac builds can still open `/mac-tools` (`MacReaderTools.tsx`)
for import options, sources and session restore. Current builds handle those tasks in SwiftUI.
The background service shares editor preferences and the revision queue through `mac-tools.ts`.

This chapter covers how it is built and served, how it works offline, and
the screens around the editor. The editor and the handwriting engine have their own chapter,
[Ink and the notebook editor](#md-ink-and-the-notebook-editor).

## Built as static files

The app is a React [[single-page app|single-page-app]] built with [[Vite|vite]] (`vite.config.ts`) and routed with
[[React Router|react-router]]. `npm run build` writes a [[static export|static-export]] to `out/`: plain HTML,
JavaScript and CSS files that any web server could serve. The Worker serves them as static assets.

Notebook screens can draw from local data while the network catches up. The build
also includes this guide, which can open without a session. The Worker supplies
the online APIs for account data, files, courses and AI jobs.

The consequences show up throughout the code:

- **One page, every screen.** `index.html` loads `src/main.tsx`, which lists the routes. Each
  screen's code is loaded the first time it's opened, and moving to a screen waits for its code
  rather than flashing a blank page.
- **The addresses stay plain files.** The build writes a copy of the page for each screen
  (`notebook.html`, `cards.html`, …) and a `404.html`, so the Worker serves them as ordinary files
  (`/notebook` is `notebook.html`), and a missing file still gets a 404 rather than a page. The
  plugins that do this are in `scripts/vite-plugins.ts`.
- **App-wide services start in one place.** `src/components/AppShell.tsx` starts
  sync and the device-settings backup, then schedules course jobs, study records and
  card collectors for idle time. In the Mac app it also starts the artifact producer.
  Guest mode installs local API responses and skips that startup. `/doc` sits outside
  this shell so reading the guide never starts sync or collects a job.
- **Old addresses.** The Worker redirects `/import` and `/prompt` to the library.
  The router also sends unknown paths back to the library.
- **Query strings carry ids.** `/notebook?id=…` is the same page whatever the id; the screen reads
  the id in the browser. The iPad app and old links open these addresses directly, so they don't
  change.

### The screens

| Route | Screen | What it's for |
| --- | --- | --- |
| `/` | `Library.tsx` | Folders, notebooks, the books shelf, courses, importing, search, *Continue*, *Recently deleted*. |
| `/notebook?id=…` | `NotebookEditor.tsx` | Writing, the toolbar, and on the Mac the side panel. |
| `/cards?notebook=…` | `cards/CardsView.tsx` | Reviewing, approving and browsing flashcards, with the cards chat beside them. |
| `/sources?…` | `sources/SourcesView.tsx` | A course: its files, the pipeline that turns them into pages, the orphan tray. |
| `/review?job=…&notebook=…` | `ReviewView.tsx` | Inspect returned files and accept or reject proposed changes. |
| `/mac-tools` | `MacReaderTools.tsx` | Compatibility route for earlier Mac clients. |
| `/settings` | `SettingsView.tsx` | Device and account settings, AI models, device tokens, diagnostics. |
| `/pencil-test`, `/pencil-lab` | `PencilTestView.tsx`, `PencilLab.tsx` | Recording raw Pencil input, and replaying it through the handwriting engine. |
| `/doc` | `src/components/doc/` | This guide, rendered at build time from `docs/developer/`. |

## Working offline: the service worker

To add a screen, update `src/main.tsx`, the static copies in `scripts/vite-plugins.ts`
and the navigation list in `public/sw.js`. Exercise the route with a direct address
and offline. `tests/offline-build.test.ts` checks that these lists agree.

The production app registers a [[service worker|service-worker]] (`public/sw.js`) that keeps
a complete copy of the current build.

The service worker needs to know every file of the build, including the screens loaded on demand
and the pdf.js worker. After each build, a Vite plugin (`offlinePlugin` in `scripts/vite-plugins.ts`)
lists every content-hashed file under `/assets/` into `sw-assets.js`. Without these, the page alone
can't start the app offline. Every screen is the same page, so the service worker keeps one copy of
it and answers each screen's address with it.

Each build gets its own cache, named `padsync-build-<random id>`. When a new build installs, files
that an older build already has (same content hash, same name) are copied across instead of
downloaded again. An incomplete install discards the new cache. The fetch handler
looks up known navigations, metadata and assets in the active build first, then
falls back to the network on a cache miss. It leaves API requests alone.
`UpdatePrompt.tsx` offers a reload when a new build is waiting.

![The service worker caches the application files. The browser keeps notebook rows and downloaded PDF bytes separately in IndexedDB.](figures/offline-stores.svg)

Offline assets let the UI start. IndexedDB holds the user's local rows and cached PDF
bytes. Opening a notebook once does not prove all its original files are available.
Check course readiness before disconnecting.

The guide uses this same cache. `src/components/doc/guide.ts` reads each
diagram’s dimensions so loading it cannot shift chapter links.
`src/components/doc/DocFigures.tsx` resolves the SVGs to hashed asset URLs
and opens the selected diagram in an enlarged view.

## The library

`Library.tsx` (with `LibraryNav.tsx` for the sidebar and `src/lib/library.ts` for the pure logic) is
the home screen:

- **Folders and notebooks** in a tree. Notebooks can be moved, renamed, deleted (to *Recently
  deleted*) and exported. Deleting a folder moves whatever was inside it up to the nearest surviving folder, so nothing is
  lost, and undoing puts everything back where it was (`deleteFolders`, `restoreFolders` in
  `src/lib/store.ts`).
- **Search** is literal and case-insensitive over titles, plus handwriting search inside the iOS app
  (the app's native store recognises handwriting with Apple's Vision framework).
- **Continue** offers recent notebooks.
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
| **Share sheet (iPad app)** | Share a PDF to padSync from any app. | `ios/PadSyncShare`, imported by the native library |

Before converting, a **fidelity preview** (`src/lib/fidelity.ts`, `FidelityPreviewDialog.tsx`) shows
what will survive the conversion and what won't (for example, unsupported maths or pictures), so
you can cancel before anything is written.

### PDFs in detail

PDFs are the most common import and the heaviest, so they get special treatment:

1. **In the browser**, [[pdf.js|pdfjs]] reads the file, counts the pages and extracts any text, and
   the browser computes the file's [[SHA-256|sha256]] fingerprint. Each page becomes a section scaled to
   1,376 units wide; an A4 portrait page is about 1,948 units tall. Limits: 100 MiB and 2,000 pages.
   Encrypted or broken PDFs show pdf.js's error. No OCR happens here: scanned pages stay pictures.
2. **The upload** starts at `/api/pdfs`. The browser sends 8 MiB parts to
   short-lived signed URLs on the **Worker** ([[presigned URLs|presigned-url]]).
   It writes the parts to [[R2|r2]] and records them in the room before completing
   the [[multipart upload|multipart-upload]]. See `worker/src/api/files.ts`.
3. **The notebook and all its sections** are saved in one transaction, so an interrupted import
   leaves nothing half-made.
4. **On other devices**, the PDF is downloaded the first time the notebook is opened, checked
   against its size, signature and fingerprint, and cached in `meta` for offline use.

*Local only* keeps the PDF on the device without uploading it; other devices then see the sections
but not the pages.

Rendering is careful with memory, because the iPad has a hard limit on canvas size. A page is
rasterized only when it comes within 800 px of the screen, at the screen's pixel density (at most
2×, capped at 16 million pixels so a tall page stays under iOS Safari's canvas limit). Rasters are
kept in a bounded [[LRU|lru]] cache. Desktop browsers use the pdf.js worker and can
reuse an `ImageBitmap`. On iOS the web client disables worker rendering and serialises
renders. On a Mac with the native handler available it can use PDFKit. Changing zoom
keeps the old image until the new density settles.

### The share inbox

PDFs shared to the iPad app wait in its inbox (an [[app group|app-group]] folder shared between the share
extension and the app). The library imports them one at a time, reading each from the app only when
its turn comes so only one PDF is in memory, and each file leaves the inbox only **after** its
notebook is saved. A crash mid-import never loses a shared file.

## Getting content out

- **Browser PDF export** (`PrintNotebook.tsx`, `src/lib/pdf-export.ts`): each section is rendered off screen,
  one at a time, with ink painted from the database, and written as a JPEG page. Pages are images,
  not vector text. Available for a notebook (side panel) or several (library).
- **Copy a section** as an image or as text, from the side panel or the lasso.
- **Worksheets and reference sheets** (`src/lib/workbook-export.ts`, `src/lib/reference-sheet.ts`):
  printable practice with an answer key, and formula sheets capped to a page count.
- **Course downloads** (`src/lib/course-offline.ts`): a course's pages, cards and PDFs kept on this
  device for offline study.

## Books and reading mode

padSync can be a reading companion (`src/lib/epub.ts`, `src/lib/reading.ts`, `Bookshelf.tsx`):

- **Import.** The browser reads the EPUB locally. Its converted pages sync like other notebook content. Its chapters are turned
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

In a desktop browser and the Mac writing editor, `src/components/SidePanel.tsx`
uses `notebookTabs` in `src/lib/layout-mode.ts`. Chat and Contents are always in
the desktop list. A study pack adds Material and Lecture. Linked recordings can
also enable Lecture. Study appears when the page has a [[study record|study-record]].
Books keep Chat and Contents with reading controls. Page actions and activity are
available from Contents. Touch layouts have their own tab list.

### Choosing a layout

Drawing hides the panel. Half gives it half of the window. Chat requests three
quarters. `panelWidth` reserves room for the notebook and accounts for the left
toolbar. On a narrow window the editor can pan. The native Mac reader has its
own resizable chat pane.

Following a scroll and switching notebooks are separate decisions.
`shouldFollowNotebook` checks that following is on, the editor is idle and the user
isn't composing. A report for a different notebook must be recent and at least
as new as the time this notebook opened. This keeps a saved iPad position from
immediately undoing a deliberate choice on the desktop. Check the context chip
before sending a question to see which material will accompany it.

## Settings

`SettingsView.tsx` groups settings into sections: *Account and sync*, *Appearance*, *Notebook*,
*Touch gestures*, *Lasso*, *AI models*, *Performance*, *Mac bridge tokens*, *NUS Canvas* and
*Troubleshooting*. Some are per device (stored in `localStorage` and backed up per device kind),
others per account (stored in the room). The colour theme (`src/lib/theme.ts`) is applied by a tiny
script in the page head before anything paints, so a dark-mode user never sees a white flash; the
paper of a page stays light in both themes.

## Where the browser and iOS app meet

The native app owns its screens, store and sign-in. Its isolated course HTML viewer
and one-time recovery reader do not mount the browser app. See [The iOS app](#md-the-ios-app).

## Talking to the Mac app

The Mac web view exposes `window.padsyncMac` and a matching message handler.
`src/lib/mac-app.ts` uses them for notifications, the Dock badge and navigation.
A parked view can keep listening while visual work pauses. Browser tabs use ordinary
visibility and focus, and native PDF operations have browser implementations.
See [The Mac app](#md-the-mac-app) for the native store and window lifecycle.
