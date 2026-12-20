# History and decisions

Use this chapter to understand decisions that still shape the code. Dates
describe what shipped at the time. The [overview](#md-overview) shows what
runs today. Earlier design notes and the original implementation sequence
remain in Git history.

## Timeline

![In 2026 the web notebook launched on 16 November, the native iPad work began on 21 November, sync moved to Cloudflare on 1 December and the first Mac app arrived on 7 December.](figures/timeline.svg)

| When | What happened |
| --- | --- |
| 16 Nov 2026 | First version: an offline-first Pencil notebook as a [[PWA|pwa]], syncing to a Mac through Next.js API routes on Vercel and a Neon Postgres database. GitHub sign-in restricted to one account. |
| 17 Nov | A redesign: the adaptive layout and the chat panel on the Mac, context controls for Ask AI, direct PDF notebooks (stored in Neon's object storage), library polish. Neon Realtime added so devices heard about changes without polling. |
| 18 Nov | A night of Pencil work: the freeze where the Pencil stopped taking input, smoother lines, stray dots, every pen parameter made adjustable. Pencil recording and replay built in three stages. The chat revamp: logins and models read from the Mac. |
| 19 Nov | An overnight run: Safari's placeholder pressure and lift-off point, pinch zoom fixes, lasso *Duplicate*, a clearer Settings page, a lighter notebook start-up. Zoom extended to 25–300%, the Mac tool sidebar. |
| 21–22 Nov | The native iPad app: the shell and store on the 21st, then an overnight queue on the 22nd (page content via the bundled renderer, text boxes, pages, rotation, Pencil Pro, realtime, undo across remote changes, lasso to Ask AI, the store bridge). |
| 1 Dec | **The move to Cloudflare.** Sync moved to a Durable Object; the API (sign-in, prefs, sync timing, jobs, chat, bridge, PDFs) was ported to the Worker; the web app became a static export served from the Worker; PDFs moved to R2; Neon and Vercel were retired with one-off migration scripts. |
| 2 Dec | Books and the reading companion. |
| 7 Dec | **Next.js retired.** The web app moved to Vite and React Router, with the same addresses and offline behaviour. Next.js was only building static files and routing between them, and its export needed workarounds for offline use. |
| 7 Dec | The original Mac app put the web editor in a Swift window. Parking the window kept WebKit receiving ink and replies while it was out of sight. |
| 8 Dec | The iPad and iPhone moved the remaining app screens to Swift. Older installations could still have unsynced edits in web storage, so recovery code stayed. |
| 12 Dec onwards | The interface redesign clarified the roles of Library, Sources, Cards and Chats on each device. The Mac gained native navigation, notebooks, chat, course controls, settings and an offline guide. |
| 19–20 Dec | Handwriting review and direct study-page generation separated two tasks. A writer can use the scoped originals to teach a topic. Source-faithful processing preserves detailed working and uncertain readings for inspection. |

## Why it is built this way

**Why one Durable Object instead of a database server?** The Postgres version needed a database lock
around every write, so that sequence numbers were committed in order and a device's cursor never
skipped a row that committed late. It also needed Neon Realtime for push notifications, Vercel for
the API, and a separate object store, each with its own limits (Vercel's 4.5 MB request body limit
shaped the AI bundle's size cap). Each room now orders writes and assigns
sequence numbers in one Durable Object. Its SQLite store, connected sockets
and change history share that boundary. Large files live in R2.

**Why a static export?** Every screen reads the device's own database, so server rendering had
nothing to do. A static export can be served as cheap static assets and cached completely for
offline use. That is also why Next.js was dropped for Vite: with no server, Next.js only bundled and
routed, and its export needed extra build steps (listing its chunks and its router's page data for
the service worker) that a single-page app doesn't.

**Why does the Worker never call an AI model?** Running the CLIs on the Mac uses existing
subscriptions instead of API credits, keeps keys off the server, gives the AI the Mac's files
(course folders, recordings), and gets session resumption, web search and sandboxes from the tools
themselves.

**Why keep raw Pencil samples?** The web editor can replay recorded input
and improve smoothing without rewriting every stored point. Keeping each
stroke's pen settings separate from the current tool prevents a new pen
choice from restyling old work. Native drawings go through PencilKit's
stroke codec.

**Why share the model and keep separate interfaces?** Early iOS builds
embedded the library, cards and settings in a web view. That left two
local stores to keep in step. The native clients now use PadData and
PadModel. Shared examples test the Swift and TypeScript implementations
against the same inputs. The [iOS migration](#md-the-ios-app)
still matters when a device upgrades after months offline.

**Why preserve a page layout?** A reflowed line can put an annotation
beside the wrong equation. The Mac can render a vector page with the same
components as the web editor. Native clients can then display that layout
and its tap regions at any zoom. An iPad that needs to accept ink before
the Mac finishes can preserve its own layout for that revision.

**Why park the Mac window?** WebKit can throttle timers and delay socket
delivery after a page is hidden. A transparent, click-through window
keeps the embedded editor responsive. Native sync runs independently of
WebKit. See [The Mac app](#md-the-mac-app) for the boundary between the
two and the fallback in a browser tab.

**Why send several formats to the AI?** Markdown preserves editable text,
JSON identifies which page a proposed edit belongs to and an image shows
handwriting and diagrams. See [The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs).

**Why keep source checks separate from teaching?** A useful worked example
can be the writer's own invention. Grading against it as an official
solution would be a mistake. The [course pipeline](#md-courses-and-the-pipeline)
keeps generated practice distinct from source keys and exposes disputed
readings for review. The checks depend on the writing mode.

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
- The old bundled renderer moved to the Mac. Its path under `ios/` remains
  for the build. Check `mac/project.yml` and `ios/project.yml` when deciding
  which app contains an asset.

## Finding the evidence

- The native transition is recorded in `docs/native-app-plan.md`,
  `docs/native-app-compat.md` and `docs/mac-native-plan.md`. The original
  window design is in `docs/mac-app-plan.md`.
- See `docs/ui-redesign-plan.md` and `docs/developer/ui-vocabulary.md`
  for screen names and design decisions. Manual accessibility checks live
  in `docs/accessibility-review-checklist.md`.
- `docs/course-generation-plan.md` records experiments and acceptance
  checks. For current defaults start with the course chapter and the
  code it names. Use `docs/performance-plan.md` and `PERF_LEDGER.md` for
  measured workloads. Check the date, build and device before comparing
  results.

## Keeping this guide current

Update the chapter that owns a behaviour in the same commit that changes
it. Trace a concrete action from the screen through its local store to
the Worker or bridge. Say which clients implement it, what happens offline
and what another device can observe. Check defaults in code and commands
in the scripts that run them.

1. Name a chapter `NN-name.md` under `docs/developer/`. Put one `#` heading
   on the first line. Use `##` headings for the web contents list. Both
   readers sort by filename. Keep chapter titles unique.
2. Link to a chapter by its generated fragment, for example `#md-sync`.
   Use chapter links for navigation shared by both readers. The web guide
   can also jump to a section. Recheck incoming links after a rename.
3. Explain a new term in one or two plain sentences in
   `docs/developer/terms.json`. Mark the first use with `[[key]]` or
   `[[shown text|key]]`. Spell out the displayed form for names and
   acronyms. The Mac reader keeps the words before the vertical bar.
4. Check both readers. `src/components/doc/guide.ts` builds numbered
   chapters, tooltips and a generated glossary for `/doc`. The Mac
   bundles every Markdown file, including the interface vocabulary.
   `mac/PadSyncMac/Shell/MacTools.swift` presents the chapters offline
   and searches their text. Rebuild the app to update that copy.
5. For a diagram, save a self-contained SVG in `docs/developer/figures/`
   with a lowercase, hyphenated filename, numeric width and height and a
   matching viewBox. Put a Markdown image on its own line between paragraphs.
   Use a relative path from the chapter and describe the conclusion in the
   alt text. See the first image in `docs/developer/03-sync.md`. Check the
   labels in both readers, including the enlarged view.

```bash
node .claude/skills/dev-docs-sync/scripts/docs-check.mjs map
node .claude/skills/dev-docs-sync/scripts/docs-check.mjs check
npm test -- tests/developer-guide.test.ts
npm run build
```

The map suggests affected chapters from changed code paths. The checker
spots missing terms, unused definitions and stale paths. The rendered
guide test checks the chapter list, internal links and image references. A successful build
alone cannot tell whether the text still describes the feature.
