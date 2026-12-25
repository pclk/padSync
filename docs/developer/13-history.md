# History and decisions

For the current architecture, see the [overview](#md-overview).
Git history contains the original design notes and implementation sequence.

## Timeline

![In 2026 the web notebook launched on 16 November, the native iPad work began on 21 November, sync moved to Cloudflare on 1 December and the first Mac app arrived on 7 December.](figures/timeline.svg)

| When | What happened |
| --- | --- |
| 16 Nov 2026 | The offline [[PWA|pwa]] used Next.js routes on Vercel, Neon Postgres and single-account GitHub sign-in. |
| 17 Nov | Neon Realtime delivered change notifications. The Mac gained the chat panel, context controls and PDF notebooks. |
| 18–19 Nov | Pencil recording and replay helped diagnose lost input, stray dots and Safari pressure and lift-off samples. Zoom expanded to 25–300%. |
| 21–22 Nov | The native iPad editor added a local store, bundled renderer, Pencil Pro support, undo across remote changes and lasso prompts. |
| 1 Dec | The Worker replaced Vercel for the API and static site. Sync moved to a Durable Object and PDFs to R2, retiring Neon. |
| 2 Dec | Books and the reading companion shipped. |
| 7 Dec | Vite and React Router replaced Next.js. The first Mac app hosted the web editor in a Swift window. |
| 8 Dec | iOS screens moved to Swift. Recovery code remained for unsynced web edits. |
| From 11 Dec | The Mac gained a native shell with lazy WebKit startup, then native navigation, notebooks, chat, course controls, settings and an offline guide. |
| 19–20 Dec | Direct page generation and handwriting review became separate workflows. |
| 21 Dec | The native Mac canvas added paste and drop for text and images, with resizing and image cropping. |
| 23 Dec | Study pages became complete by themselves: their pictures travel apart from the 2 MB result that used to drop them, each sentence opens its source in place, and the textbook joins each week in blocks of its own. |
| 23 Dec | The iPhone gained Jobs. It can start scans and processing and control work on the Mac while the desktop continues to publish results. |
| 25 Dec | Today, the planned daily session, left every device. Continuing where another device stopped stayed, in the Library. Books gained eight classic novels to start with. |

## Why it is built this way

**Write ordering.** Postgres needed a lock to keep sequence numbers in commit
order. Otherwise a client could advance its cursor past a late commit. Each
Durable Object now assigns sequence numbers and orders writes alongside its
SQLite history and sockets. R2 stores large files. The original AI bundle cap
reflected Vercel's 4.5 MB request limit.

**Static export.** Screens read local data. Vite packages the app for offline
use without the extra Next.js steps to list chunks and router data for caching.

**AI execution.** Mac command-line tools use existing subscriptions, local files,
session resumption, search and sandboxes. Provider credentials stay off the Worker.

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

![A fresh pen-down finishes the previous gesture even when its pointerup was lost. The normal stroke filters still apply.](figures/lost-pointer.svg)

- **Pencil freeze.** A lost `pointerup` left the controller listening only
  to the stale pointer, blocking later strokes and pinch zoom. Triggers
  included lost capture, Scribble, edge swipes and mid-stroke unmounts.
  A new pen-down finishes the old gesture before starting another. Lost
  capture, a move with no buttons pressed, blur, page hide and unmount can
  also end a gesture. Only strokes that pass the filters are saved.
- **Scrolling.** A non-passive `touchstart` cancels browser scrolling for
  Pencil input while preserving finger scrolling. If WebKit cancels a pen
  touch during momentum scrolling, commit and release the pen.
- **Main thread.** Pen and eraser saves defer logging and activity notifications
  until idle. Non-manual sync can wait up to three seconds for an ink, lasso,
  move or resize gesture to finish. Erasing does not hold sync.
- **Safari's quirks** (measured from real recordings): a placeholder pressure of 0.08 at the start of
  every stroke, a lift-off point that often hooks backwards, positions on a half-unit grid, and
  coalesced samples at 240 Hz. Each has a render-time fix; see
  [Ink and the notebook editor](#md-ink-and-the-notebook-editor).
- **Stroke preview.** The live and saved paths use perfect-freehand's `last: true`.
  Only the preview adds predicted points with the last measured pressure.
  `maxPredicted` defaults to two and is adjustable from zero to eight.

## Lessons from the native app

- `StrokeCodec` estimates visible width from PencilKit point size with
  `max(0.25, 2 × (size − 2))` for a pen and `0.485 × size` for a marker.
- PencilKit's undo steps refer to a drawing by an internal id, so remote strokes must be appended,
  not applied by rebuilding the drawing.
- PencilKit's lasso has no public API, and reading its selection would trigger iOS's paste prompt,
  so the app draws its own lasso.
- The old bundled renderer moved to the Mac. Its path under `ios/` remains
  for the build. Check `mac/project.yml` and `ios/project.yml` when deciding
  which app contains an asset.

## Finding the evidence

- Finished plans are removed from the repository. Git history keeps the
  native app, native Mac, Mac app, UI redesign, performance, course
  generation and tutoring plans. Commit `0695d4b6` has them all.
- Comments in the code still cite their steps, as in "plan 4.3" or "native
  app plan §6.2", and feature ids such as `FT-014`. To look one up:

  ```bash
  git ls-tree --name-only 0695d4b6 docs/          # the plans
  git show 0695d4b6:IMPLEMENTATION_PLAN.md        # the tutoring plan
  git show 0695d4b6:docs/native-app-plan.md
  git show 0695d4b6:features.csv | grep FT-014
  ```

- Issue ids such as `PS-051` are in `project-issues.csv`. The work
  on them finished on 7 December, so its Status column is out of date.
- Checks that the plans left for a person are in `docs/owner-checks.md`.
  Manual accessibility checks live in `docs/accessibility-review-checklist.md`.
- See `docs/developer/ui-vocabulary.md` for screen names and
  `docs/ui-design-questionnaire.csv` for the decisions behind them.
- Use `PERF_LEDGER.md` for measured workloads and
  `docs/native-app-plan-baselines.md` for the iPad and iPhone. Check the
  date, build and device before comparing results.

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
