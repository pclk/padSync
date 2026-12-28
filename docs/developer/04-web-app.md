# The web app

The browser runs a React [[single-page app|single-page-app]]. For drawing and
gestures, see [Ink and the notebook editor](#md-ink-and-the-notebook-editor).

The Mac app uses SwiftUI for imports, sources and session restore. It shares editor
preferences and the revision queue with this code through `src/lib/mac-tools.ts`.

## Built as static files

`npm run build` uses [[Vite|vite]] (`vite.config.ts`) to write a [[static export|static-export]]
to `out/`. The Worker serves these files and the APIs for accounts, files,
courses and AI jobs. Notebooks read local data during sync. The guide opens
without a session.

- **Routing.** `index.html` loads `src/main.tsx`, which defines the [[React Router|react-router]]
  routes. Navigation waits for each screen's code on first use.
- **The addresses stay plain files.** The build writes a copy of the page for each screen
  (`notebook.html`, `cards.html`, …) and a `404.html`, so the Worker serves them as ordinary files
  (`/notebook` is `notebook.html`), and a missing file still gets a 404 rather than a page. The
  plugins that do this are in `scripts/vite-plugins.ts`.
- **App-wide services start in one place.** `src/components/AppShell.tsx` starts
  sync and the device-settings backup, then schedules course jobs, study records and
  card collectors for idle time. In the Mac app it also starts the artifact producer.
  Guest mode installs local API responses and skips that startup. `/doc` sits outside
  this shell so reading the guide never starts sync or collects a job.
- **Phone requests.** A signed-in desktop tab can prepare scans and processing
  when the iPhone selects **Desktop browser**. The first tab to supply the
  inputs uses that profile’s settings and collects the result. Keep that
  profile open or reopen it to finish publishing.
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
| `/sources?course=…` | `sources/SourcesView.tsx` | Course files, processing and the orphan tray. Without a course it opens the library. |
| `/review?job=…&notebook=…` | `ReviewView.tsx` | Inspect returned files and accept or reject proposed changes. |
| `/settings` | `SettingsView.tsx` | Device and account settings, AI models, device tokens, diagnostics. |
| `/pencil-test`, `/pencil-lab` | `PencilTestView.tsx`, `PencilLab.tsx` | Recording raw Pencil input, and replaying it through the handwriting engine. |
| `/doc` | `src/components/doc/` | This guide, rendered at build time from `docs/developer/`. |

**Settings → AI on your Mac** includes **Course access** per device token in
`src/components/DeviceTokens.tsx`. With `/course @browser` or the external
server's `--browser` option, a signed-in desktop tab handles course requests
through `src/lib/course-jobs.ts` even when the Sources screen is closed.
Keep the intended profile visible so it receives wake-ups and collects results.

## Working offline: the service worker

To add a screen, update `src/main.tsx`, the static copies in `scripts/vite-plugins.ts`
and the navigation list in `public/sw.js`. Exercise the route with a direct address
and offline. `tests/offline-build.test.ts` checks that these lists agree.

In production the app registers a [[service worker|service-worker]] (`public/sw.js`)
that caches one HTML page for all routes. For offline startup, `offlinePlugin` in
`scripts/vite-plugins.ts` lists every hashed `/assets/` file in `sw-assets.js`
after each build, including lazy screens and the pdf.js worker.

Each install creates `padsync-build-<random id>`, reusing files with matching
names and hashes from older caches. Incomplete installs discard the new cache.
`UpdatePrompt.tsx` offers a reload when a build is waiting. Known navigations,
metadata and assets use the active cache first, then the network. API calls
bypass the cache.

![The service worker caches the application files. The browser keeps notebook rows and downloaded PDF bytes separately in IndexedDB.](figures/offline-stores.svg)

Check course readiness before disconnecting. Opening a notebook doesn't
guarantee that IndexedDB holds all its PDF bytes.

The build cache includes this guide. `src/components/doc/guide.ts` reserves
each diagram's dimensions to keep links stable. `src/components/doc/DocFigures.tsx`
resolves SVGs to hashed URLs and opens enlarged figures.

## The library

`Library.tsx` (with `LibraryNav.tsx` for the sidebar and `src/lib/library.ts` for the pure logic) is
the home screen:

- **Folders and notebooks** in a tree. Notebooks can be moved, renamed, deleted (to *Recently
  deleted*) and exported. Deleting a folder moves whatever was inside it up to the nearest surviving folder, so nothing is
  lost, and undoing puts everything back where it was (`deleteFolders`, `restoreFolders` in
  `src/lib/store.ts`).
- **Selecting**: a click opens. Once something is selected, a click adds or removes instead, with a mouse, a
  finger or the Pencil alike. A right-click and ⋯ show the same menu and leave the selection as it is.
  `tests/library-interaction.test.ts` covers each combination.
- **Archive** puts a finished semester away: choose **Archive** from a folder's menu. The folder and
  everything inside it leave the library, search, *Continue*, pickers and the Mac's ⌘K. The
  sidebar shows **Archive** once it holds something. Open a folder there to read or search inside it,
  or choose **Unarchive**. Books stay on their shelf and cards stay in review (`setArchived` in
  `src/lib/store.ts`, `isHidden` in `src/lib/library.ts`, `ArchiveList.tsx`).
- **Search** is literal and case-insensitive over titles, plus handwriting search inside the iOS app
  (the app's native store recognises handwriting with Apple's Vision framework).
- **Continue** offers recent notebooks.
- **Thumbnails** (`src/lib/thumbnail.ts`) are drawn from local rows when a card scrolls into view,
  never stored.
- **Courses** are folders with a course code. Open a course's Sources from its card or from the line
  at the top of its page. In the sidebar, a course shows how many of its files are new, changed or
  failed (`pendingFiles` in `src/lib/sources.ts`), or a spinner while its Mac job runs.
- **Books** live on their own shelf (`Bookshelf.tsx`), apart from notebooks. Under yours, **Classic
  novels** offers eight to start with.

`lastEditedTimes` reads live notebooks and looks up the newest child stamp per
edit kind. `sectionCountsByNotebook` counts index keys. Neither loads the ink
payloads (`src/lib/store.ts`).

## Getting content in

| What | How | Where |
| --- | --- | --- |
| **PDF** | *Import PDF* on the library, or drop a file. Each page becomes a section. | `PdfImport.tsx`, `src/lib/pdf.ts`, `src/lib/pdf-meta.ts` |
| **HTML study page** | Drop a padSync HTML file. Each `<section data-concept>` becomes a section. | `src/lib/html-page.ts` |
| **AI notebook edits** | Review returned `notebook.json` against live sections. Markdown is a block type. The library picker accepts PDF, HTML and EPUB. | `src/lib/schema.ts`, `src/lib/roundtrip.ts` |
| **EPUB** | Drop the file; it goes to the books shelf. | `src/lib/epub.ts`, `src/lib/zip.ts` |
| **Problem sheet** | Imported as questions to write on, each matched to its worked solution. | `ProblemSheetImport.tsx`, `src/lib/problem-sheet.ts` |
| **Share sheet (iPad app)** | Share a PDF to padSync from any app. | `ios/PadSyncShare`, imported by the native library |

Select **Preview first** to inspect a conversion before saving. The importer
also prompts when the report lists issues, such as omitted images or unsupported
maths (`src/lib/fidelity.ts`, `FidelityPreviewDialog.tsx`).

### PDFs in detail

![Both import modes sync page references. Only uploaded PDFs can be downloaded, verified and cached by another device.](figures/pdf-cache.svg)

1. **Read.** [[pdf.js|pdfjs]] counts pages, extracts text and reports encrypted
   or broken files. The browser computes a [[SHA-256|sha256]] fingerprint.
   Limits are 100 MiB and 2,000 pages. `pdfSections` rejects nonpositive or
   nonfinite dimensions and pages taller than eight times their width. A standard
   section is 1,376 units wide. Scans stay images without OCR.
2. **Upload.** `/api/pdfs` issues short-lived Worker [[presigned URLs|presigned-url]]
   for 8 MiB parts. `worker/src/api/files.ts` writes parts to [[R2|r2]] and
   records them in the room before completing the [[multipart upload|multipart-upload]].
   *Local only* skips upload, so peers receive sections without PDF bytes.
3. **Commit.** Save the notebook and sections in one transaction.
4. **First open on another device.** Download the original, verify size,
   signature and fingerprint, then cache in `meta` for offline use.

Rasterise within 800 px of the viewport at screen density, capped at 2× and
16 million pixels for iOS Safari's canvas limit. Keep rasters in a bounded
[[LRU|lru]] cache and retain the old image until zoom settles. Desktop browsers
use the pdf.js worker and can reuse an `ImageBitmap`. iOS serialises rendering
without a worker. A Mac with the native handler can use PDFKit.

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

![With page 4 focused and progress saved through page 3, pages 1–4 are eligible. Pages 5–7 are excluded.](figures/reading-boundary.svg)

- **Import** (`src/lib/epub.ts`). The browser rejects DRM with a message and
  converts EPUBs locally to synced Markdown. It keeps paragraphs, headings,
  emphasis, quotes, lists and pictures, dropping CSS and scripts. Splitting chapters
  at paragraph breaks into fixed screen-sized sections keeps notes aligned in the ruled
  right margin. PDF books reserve 68% of the width for the page.
- **Shelf** (`Bookshelf.tsx`). Books stay out of folders, search, the cards
  picker and courses. The shelf manages sorting, progress (not started,
  reading, finished) and covers (EPUB cover or first picture, or first PDF page).
- **Classic novels** (`src/lib/classics.ts`, `Classics.tsx`). Eight public-domain novels from Standard
  Ebooks wait under your own books. Choosing one imports its EPUB like a file of yours and opens it, and
  one already on the shelf isn't offered. The files are in `public/books`, which the Mac and iPad apps
  bundle, so there they need no connection. `scripts/build-classics.mjs` makes the folder.
- **Reading** (`src/lib/reading.ts`). The menu offers Explain, Why it works,
  Words, Retell, Discuss and Recap so far. After 8 seconds on a later page,
  the web editor advances saved `reached`. Marking a book finished also advances it.
  `readingContext` takes the farther of saved progress and the focused page, even
  before the timer fires. `src/lib/context.ts` excludes later pages and adds
  `reading.md` with the reader's position and spoiler instructions.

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

The bar above the page and the panel has page navigation, zoom, following and the button that hides
the panel. It shows **Server** when the live connection is open.
Click it for timing settings. Only the native iPad and Mac apps can connect
directly on the local network.

Following a scroll and switching notebooks are separate decisions.
`shouldFollowNotebook` checks that following is on, the editor is idle and the user
isn't composing. A report for a different notebook must be recent and at least
as new as the time this notebook opened. This keeps a saved iPad position from
immediately undoing a deliberate choice on the desktop. The chat starts with exactly
what the iPad shows, even while this window has scrolled elsewhere. With no iPad in the
notebook it sends this window's view. The context chip names what will go, and another
choice lasts until you leave the notebook.

## Settings

`SettingsView.tsx` groups settings into sections: *Account and sync*, *Appearance*, *Notebook*,
*Touch gestures*, *Lasso*, *AI models*, *Performance*, *AI on your Mac*, *NUS Canvas* and
*Troubleshooting*, which also shows this browser's device id. Some are per device (stored in `localStorage` and backed up per device kind),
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
