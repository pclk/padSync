# History and decisions

padSync was built quickly, in bursts, often by AI agents working overnight through queued tasks. This
chapter records how it got to its current shape and the decisions behind things that might otherwise
look strange. The design notes, overnight logs and handoffs it summarises were folded into this guide
and removed from the repository; they remain in the git history (look in `docs/` before December
2026).

## Timeline

| When | What happened |
| --- | --- |
| 16 Nov 2026 | First version: an offline-first Pencil notebook as a [[pwa]], syncing to a Mac through Next.js API routes on Vercel and a Neon Postgres database. GitHub sign-in restricted to one account. |
| 17 Nov | A redesign: the adaptive layout and the chat panel on the Mac, context controls for Ask AI, direct PDF notebooks (stored in Neon's object storage), library polish. Neon Realtime added so devices heard about changes without polling. |
| 18 Nov | A night of Pencil work: the freeze where the Pencil stopped taking input, smoother lines, stray dots, every pen parameter made adjustable. Pencil recording and replay built in three stages. The chat revamp: logins and models read from the Mac. |
| 19 Nov | An overnight run: Safari's placeholder pressure and lift-off point, pinch zoom fixes, lasso *Duplicate*, a clearer Settings page, a lighter notebook start-up. Zoom extended to 25–300%, the Mac tool sidebar. |
| 21–22 Nov | The native iPad app: the shell and store on the 21st, then an overnight queue on the 22nd (page content via the bundled renderer, text boxes, pages, rotation, Pencil Pro, realtime, undo across remote changes, lasso to Ask AI, the store bridge). |
| 1 Dec | **The move to Cloudflare.** Sync moved to a Durable Object; the API (sign-in, prefs, sync timing, jobs, chat, bridge, PDFs) was ported to the Worker; the web app became a static export served from the Worker; PDFs moved to R2; Neon and Vercel were retired with one-off migration scripts. |
| 2 Dec | Books and the reading companion. |
| 7 Dec | **Next.js retired.** The web app moved to Vite and React Router, with the same addresses and offline behaviour. Next.js was only building static files and routing between them, and its export needed workarounds for offline use. |
| 7 Dec | **The Mac app.** A Swift window around the web app becomes the main way to use the Mac, with the browser tab still supported. A measurement showed why a tab can't be the hub: WebKit throttles a hidden page hard after about four minutes, holding back the iPad's ink and the AI's replies, so the app parks its window instead of minimising it. |
| Late Nov to Dec | The course pipeline, flashcards, the study record, dialogue mode, sub-agents, and the **implementation sequence**: 29 steps clearing 112 issues, then 15 steps of features (see [Testing and operations](#md-testing-and-operations)). |

## Why it is built this way

**Why one Durable Object instead of a database server?** The Postgres version needed a database lock
around every write, so that sequence numbers were committed in order and a device's cursor never
skipped a row that committed late. It also needed Neon Realtime for push notifications, Vercel for
the API, and a separate object store, each with its own limits (Vercel's 4.5 MB request body limit
shaped the AI bundle's size cap). A Durable Object handles one request at a time, holds every
device's socket, and has its own SQLite database: ordering, push and storage in one place, with the
wire format unchanged, so the clients barely changed.

**Why a static export?** Every screen reads the device's own database, so server rendering had
nothing to do. A static export can be served as cheap static assets and cached completely for
offline use. That is also why Next.js was dropped for Vite: with no server, Next.js only bundled and
routed, and its export needed extra build steps (listing its chunks and its router's page data for
the service worker) that a single-page app doesn't.

**Why does the Worker never call an AI model?** Running the CLIs on the Mac uses existing
subscriptions instead of API credits, keeps keys off the server, gives the AI the Mac's files
(course folders, recordings), and gets session resumption, web search and sandboxes from the tools
themselves.

**Why keep raw Pencil samples?** So that all clean-up happens at render time. Each improvement to
smoothing, pressure handling or stroke ends has applied to every stroke ever written, on every
device, without migrating stored data. Pen settings are stored per stroke only where they differ
from the defaults, so changing your settings never restyles old ink.

**Why a hybrid native app rather than a fully native one?** Only the editor needed native speed and
Pencil Pro features. Rewriting the library, chat, cards and settings in Swift would have meant two
implementations of everything. The bundled renderer extends the same idea to printed content: the
iPad draws pages with the web's own code, so layouts and heights match exactly and ink lines up.

**Why a Mac app that parks its window?** The Mac is the hub, and a hub has to keep listening while
nobody looks at it. A browser tab can't: the web app closed its socket when hidden, and even with it
open, WebKit throttles a minimised page's timers to seconds and holds its socket messages after a few
minutes. A transparent, click-through window still counts as on screen, so the app parks instead of
minimising, hiding or closing, and the page keeps up. The screens stay the web app's: the Mac's
features change weekly and its content (study pages, maths, chat widgets) is web content. See
[The Mac app](#md-the-mac-app) and `docs/mac-app-plan.md`.

**Why Markdown, JSON and PNG for the AI?** See
[The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs): text stays exact and editable, the
JSON can be reviewed and applied page by page, and handwriting has no form but a picture.

**Why check every quote with code?** Generated study pages are only useful if you can trust them.
The AI chooses and arranges; code confirms that every quote, page number, figure and solution is
really in the source, and a second pass rejects any sentence of the AI's own that the sources don't
support.

## Lessons from the Pencil work

These findings shaped the ink engine and are easy to break by accident:

- **The Pencil freeze.** The controller ignored a new pen-down while a gesture was open, and only
  listened to that gesture's pointer. One lost `pointerup` (lost capture, Scribble, an edge swipe, a
  page unmounting mid-stroke) left the gesture open forever, so every later Pencil touch was ignored
  and pinch-zoom was disabled too. Now a new pen-down commits the stale gesture and starts fresh, and
  lost capture, blur, page hide and unmounting all end a gesture.
- **Pen versus scrolling.** Pencil touches on the writing surface cancel the browser's scrolling
  with a non-passive `touchstart` handler, while fingers still scroll. A pen touch during momentum
  scrolling can still be cancelled by WebKit; it now commits and frees the pen instead of wedging.
- **Main-thread work during writing.** Event logging and activity notifications for strokes run when
  the browser is idle, and background sync waits while a gesture is open, so nothing competes with
  drawing.
- **Safari's quirks** (measured from real recordings): a placeholder pressure of 0.08 at the start of
  every stroke, a lift-off point that often hooks backwards, positions on a half-unit grid, and
  coalesced samples at 240 Hz. Each has a render-time fix; see
  [Ink and the notebook editor](#md-ink-and-the-notebook-editor).
- **The live stroke matches the saved one.** The stroke in progress is outlined exactly as the saved
  stroke will be (perfect-freehand's `last: true`), so nothing jumps when the pen lifts. Predicted
  points are capped at two and carry the last real pressure.

## Lessons from the native app

- PencilKit widths aren't point sizes (pen `2 × (size − 2)`, marker `0.485 × size`).
- PencilKit's undo steps refer to a drawing by an internal id, so remote strokes must be appended,
  not applied by rebuilding the drawing.
- PencilKit's lasso has no public API, and reading its selection would trigger iOS's paste prompt,
  so the app draws its own lasso.
- Decisions taken during the overnight build: the app bundles its own renderer rather than depending
  on undeployed web routes; the interface says "page" rather than "section"; text boxes can be resized
  natively (only their width changes); all four orientations are allowed; the app's own saved copy is
  the source of truth for tool state; undo across remote deletes was left out because the only way to
  do it (a private PencilKit method) crashed a test.

## Ideas recorded but not built

From the November roadmap and the "not done yet" notes of each design document (all carried into the
relevant chapters): shape recognition (hold at the end of a stroke to snap to a line or circle); a
read-only share link for a notebook; coordinating duplicate browser tabs so only one syncs; bounding
sync batches by bytes as well as count, or a separate store for large images; a faster model just for
spoken turns; Codex streaming through `codex app-server`; Anki export; and real file-system isolation
for the AI agents.

## What remains in `docs/`

- `docs/developer/`: this guide's source (one Markdown file per chapter, plus `terms.json` for the
  underlined terms).
- `docs/course-generation-plan.md`: the plan for improving the pipeline's study pages. (The first
  plan, `docs/implementation-sequence/`, is complete and lives on in git history.)
- `docs/accessibility-review-checklist.md`: the manual accessibility review.
- `scripts/two-device/README.md` and `ios/README.md` stay next to the code they describe, with the
  practical steps; this guide explains the why.

## Keeping this guide current

The guide is rendered into `/doc` at build time (`src/components/doc/`, through the guide plugin in `scripts/vite-plugins.ts`). Chapters are the files named
`NN-*.md` in `docs/developer/`, read in file-name order, each starting with one `#` heading. Link
between chapters with the heading's id: `#md-` followed by the heading in lower case with dashes, for
example `#md-sync`.

To underline a term, write `[[key]]`, or `[[shown text|key]]` to show different words, where `key` is
an entry in `docs/developer/terms.json` (`{ "term": "…", "tip": "…" }`). The build fails on an unknown
key, so every underlined term has an explanation. The Glossary chapter is generated from the same
file.

When a change alters how something works, update the chapter that describes it in the same commit.
