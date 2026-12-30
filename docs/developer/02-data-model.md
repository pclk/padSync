# Data model

A notebook is a set of small records. Each **[[entity]]** has a common outer shape and a
payload specific to its kind. The browser uses [[IndexedDB|indexeddb]] through [[Dexie|dexie]].
Native Mac, iPad and iPhone clients use [[SQLite|sqlite]] through [[GRDB|grdb]]. The account's
[[room]] stores the shared fields and a sequence number in its own SQLite database inside
a [[Durable Object|durable-object]]. The pending upload flag belongs to the client.

Chat turns, job files, account preferences and uploaded PDFs have separate APIs.
For example, syncing a PDF page gives another device a reference. Opening it still
requires a local copy of the original or a successful download.

## The shape of an entity

![Two offline edits start from the same section. The higher stamp wins, including fields unchanged by that writer.](figures/row-conflict.svg)

```ts
// src/lib/types.ts
interface Entity<K extends EntityKind, D> {
  id: string;          // unique id (see below)
  kind: K;             // what it is: "stroke", "section", "card", …
  notebookId: string;  // the notebook it belongs to ('' for things that belong to the account)
  parentId: string;    // the section for strokes, text boxes and pictures; the card for a schedule
  data: D;             // the kind's own fields, as free-form JSON
  hlc: string;         // when it was last written, as a hybrid logical clock stamp
  deleted: 0 | 1;      // 1 once deleted (it stays in the database)
  dirty: 0 | 1;        // 1 until the server acknowledges this version or a newer row wins
}
```

**Parent links.** The browser uses compound [[indexes|index]] starting with `notebookId`
or `parentId` to find rows by kind without scanning payloads.

**Optional fields.** Sync validates the envelope and compares stamps for the
whole row. Swift's `JSONValue` preserves unknown keys unless an edit rebuilds
the payload from known fields alone. Test reading old rows without the new
field and editing newer rows on another device without losing it.

**Ids.** Browser code uses [[nanoid]] for random ids. The native Mac editor
creates image and text rows with UUIDs. Predictable ids let retries
and concurrent offline creation converge on one row. Examples include
`presence-<device>` for position, `study-<course>-<concept>` (first 100 characters) for study records,
`<cardId>:<n>` for prompt schedules, `fold-<section>-<key>` for a page's drop-downs and writing spaces, and capture-derived ids for phone photos.

**Flags.** IndexedDB cannot index booleans, so `deleted` and `dirty` use `0`
or `1` in place of `true`/`false`. Only the client stores `dirty`.

## The kinds of entity

![A page is a section. A stroke, text box and card can each point to that section. A schedule points to the card.](figures/entity-links.svg)

| Kind | Payload (`data`) | Parent | What it's for |
| --- | --- | --- | --- |
| `notebook` | `NotebookData`: title, description, folder, source, `reading`, `layers`, `paper`, generated page `doc` id | — | Notebook or book. Regeneration matches the page id to update it in place. |
| `folder` | `FolderData`: name, parent folder, optional `archivedAt`, optional `CourseData` (concept tree, weeks, assessments, statistics) | — | A course code turns a library folder into a course. |
| `section` | `SectionData`: `order`, `title`, `blocks`, `template`, `minHeight`, and optional `solution`, `pdf`, `html`, `margin`, `sources`, `marks`, `timeLimitMinutes`, `compactRows`, … | — | One page. `order` sorts a notebook's pages. `compactRows` keeps the small drop-down lines a page was written on with, until the iPad moves its ink. |
| `fold` | `FoldData`: `key` (which drop-down or block), `open`, `at`, and optional `keep`, `lead` and `space` | section | A drop-down or extra writing space before a lesson block. `space` records the extra height in page units. Ink, text and pictures on what it holds have this row as their parent, with `y` from the top of it. |
| `stroke` | `StrokeData`: tool, colour, size, the points, start time, input type, device, pen settings, layer, and for iPad strokes the PencilKit original | section or `fold` | One line of handwriting. |
| `textbox` | `TextBoxData`: position, width, text, font size, colour, optional voice note | section or `fold` | Typed notes on a page. |
| `image` | `ImageData` stores section-local `x`, `y`, `w`, `h` and a `src` data URL | section or `fold` | A picture beneath the ink. Cropping on the Mac replaces the image bytes and updates its frame. |
| `presence` | `PresenceData`: device, `deviceKind`, the page on screen, how far into it, `at` | — | Where each device is, so the Mac can follow the iPad. Some special rows use this kind too (chat hand-off, resume points, a page the Mac asks the iPad to open). |
| `card` | `CardData`: type, front, back, source quote, concept, tags, `status`, `suspended` | section or none | A flashcard. |
| `cardstate` | `CardStateData`: the [[FSRS|fsrs]] scheduling state, when it is due, first and last answered | card | The schedule of one prompt of a card. |
| `source` | `SourceData`: path, size, modification time, [[SHA-256|sha256]] fingerprint, class, state | — | One file in a course folder on the Mac. Its `notebookId` is the course folder. |
| `mathreview` | `ReviewData` with question options, cropped image, readings, checks and a review decision | solution source | One handwritten region in a course. The decision takes effect when the week is rendered. |
| `study` | `StudyData`: questions, gaps, satisfied, summary, links, conversations and code practice progress | — | What you understand about one concept of a course: the [[study record|study-record]]. |

The [[last writer wins|lww]] rule applies per entity. Separate rows let a phone grade
a card during a Mac wording edit and let devices draw independent strokes.

A `mathreview` also separates a person's decision from a generated page. The client
checks both source fingerprints and the displayed row's stamp before saving a decision.
A fresh decision id distinguishes a pending correction from one already applied.
See `src/lib/handwriting.ts` and `mac/PadSyncMac/Sources/HandwritingReview.swift`.

### Adding a kind

1. Define the payload and `EntityKind` in `src/lib/types.ts`. Check the writer,
   queries, exports, deletion and recovery paths. Decide which parent ids queries need.
2. Update **both** kind lists in `worker/src/core.ts` (upload and filtered snapshot).
   An unknown kind fails validation of the request before any rows are accepted.
3. Update `ios/Packages/PadModel/Sources/PadModel/Records.swift` and the readers in
   PadData and both apps. Check older clients before enabling writes. A Swift decoder
   that does not recognise a kind can fail to read the row.
4. Test a first download, a later edit, a delete and an offline retry. Check whether
   initial snapshot priorities or database indexes need changing. Deploy Worker support
   before clients start sending the new kind.

### A page (section) in more detail

![A section keeps its 1,376-unit width. New writing extends its height below the old bottom without rescaling earlier ink.](figures/section-space.svg)

A [[section]] has continuous height and spans `PAGE_WIDTH` (1376 units). At 100% zoom on a landscape
13″ iPad Pro, one unit equals one point. Writing near the bottom extends
the page beyond `minHeight`.

Printed content has three forms.

- **[[Blocks|block]]** (`blocks`): an ordered list of printed content. Block types include `markdown` (text
  with [[LaTeX|latex]] maths), `code`, `image`, `space`, `divider`, `callout`, `steps`, `glossary`,
  `conceptMap`, and study blocks such as `cloze`, `recall`, `rewrite`, `prompt` and `checkpoint`.
  They are validated by [[Zod|zod]] schemas in `src/lib/schema.ts`.
- **A PDF page** (`pdf`): which page of which local or uploaded PDF this section shows, and its size.
  A `width` of 688 puts the slide on the left half of the 1,376-unit page; without one it fills the
  width. `src/lib/slide-layout.ts` changes between the two (see [The iOS app](#md-the-ios-app)).
- **An HTML page** (`html`): a generated study page shown on the left with the writing pad on the
  right (see [Courses and the pipeline](#md-courses-and-the-pipeline)).

The rest of `SectionData` is for studying: a hidden `solution` the AI can grade with, `marks`,
`timeLimitMinutes`, tags, a `margin` (a ruled column for annotations, used by books), `sources`
(which course files it came from), and flags that hide a page while it waits for something
(`orphaned`, `migrationPending`). The paper itself is `template`: one of twenty patterns such as
`plain`, `lines`, `dots`, `grid`, `graph`, `isometric`, `cornell` or `music`, with an optional
`paperColor` and `lineWeight`.

### A stroke in more detail

A web stroke keeps captured samples. The native iPad samples its PencilKit path and also stores the original when available.

```ts
interface StrokeData {
  tool: "pen" | "highlighter";
  color: string;
  size: number;
  pts: number[];     // flat list, 6 numbers per sample: x, y, pressure, altitude, azimuth, t
  t0: number;        // when the stroke started (ms since 1970); t is ms since t0
  input: string;     // "pen" or "mouse"
  device: string;    // which device drew it
  layerId?: string;  // which handwriting layer it is on
  smoothing?: number;    // legacy pen feel
  sensitivity?: number;  // legacy pressure response
  pen?: Partial<Record<string, number | boolean | string>>;
  pk?: string;       // iPad only: the original PencilKit stroke, base64
  pkAt?: number[];   // iPad only: where pk was first drawn, so moves elsewhere can be replayed onto it
  pkScale?: number;  // how much larger the stroke is now than in pk, after its slide changed size
}
```

`pts` is a flat array rather than an array of objects because it is far smaller and faster: a
stroke of 200 samples is 1,200 numbers in one array instead of 200 objects. The constant
`STROKE_STRIDE` = 6 says how many numbers make one sample. Coordinates are in page units relative
to the top-left of the section, so a stroke doesn't move when the page is zoomed or scrolled.

Web rendering can improve smoothing without rewriting stored samples. PencilKit can
reuse the native original, and the Mac reader draws with Core Graphics. The shared
coordinates preserve placement even when the outlines differ slightly. See
[Ink and the notebook editor](#md-ink-and-the-notebook-editor).

## Timestamps: the hybrid logical clock

![With equal wall time, counter 0008 beats 0007. If both counters match, writer b sorts after writer a.](figures/clock-order.svg)

Every write carries an [[HLC|hlc]] such as `1764998400123-0007-k3j9x2ab.q8z1`.
Compare valid stamps as strings. The 13-digit time in milliseconds since 1970
and 4-digit counter sort before the writer id. Increment the counter for
writes in the same millisecond. After 9,999,
the next write borrows a millisecond.

`hlcObserve` advances the local clock on valid remote stamps. A subsequent edit
sorts later even on a slow clock. Offline edits may sort out of real-time order.
See `src/lib/hlc.ts`, `worker/src/core.ts` and `ios/Packages/PadModel/Sources/PadModel/HLC.swift`.

The writer id breaks ties. Browsers use `<device id>.<tab>`. Each browser keeps a random [[device id|device-id]]
in `localStorage` (`padsync.device`). A fresh tab suffix on each page load prevents
the server mistaking simultaneous writes for retries. `hlcDevice()` in
`src/lib/activity.ts` extracts the device so the Mac can identify its own edits.

All runtimes reject stamps that fail `HLC_RE`. In `hlcSupersedes`, any valid
stamp can replace a malformed stored one.

## Deleting, undo and history

A [[soft delete|soft-delete]] writes `deleted: 1` with a fresh stamp. This
[[tombstone]] syncs like an edit, preventing stale offline copies from
restoring the deleted row.

- **Erasing** soft-deletes touched strokes.
- **Undo** (`src/ink/undo.ts`) runs closures from a per-session stack to rewrite
  previous versions with fresh stamps. These writes sync across devices.
- **Page history** (`src/lib/history.ts`) covers sections, strokes, images and
  text boxes. Changes within five seconds can share an entry. It combines
  current rows (including deletions), local `db.revisions` (newest 50 per row
  for 30 days, via `src/lib/revisions.ts`) and, when signed in, the room's
  `entity_revisions` via `GET /api/notebooks/:id/history`. Restore rewrites
  only the selected row under its original id with a fresh stamp.
- **Recently deleted** in the library lists deleted notebooks and folders.
- **Archiving** isn't deleting. It stamps `archivedAt` on one folder row. Clients work out
  what's inside it with `archivedFolders` in `src/lib/library.ts` and `Library.archivedFolders`
  in PadModel, so notebooks aren't rewritten and unarchiving restores the folder as it was.

An empty database skips deleted ink but downloads deleted notebooks and
folders for *Recently deleted*.

## The event log

![Drawing, erasing and undoing one stroke produce three successive row versions. The event log retains all three actions.](figures/undo-events.svg)

The append-only `PadEvent` log tracks strokes, erases, undos, tool changes,
page focus, zoom, visibility, copies and reviews (`card_review`,
`card_review_undo`). Sync uploads up to 500 events per batch to the room's
`events` table.

Events feed the side panel's page counts and “recently changed” AI context.
Future uses include tuning the scheduler from review history. Entities hold
the current state.

## Where each device keeps its data

### The web app: Dexie

`src/lib/db.ts` defines the database `padsync` (or `padsync-guest` in [[guest mode|guest-mode]]) with four
tables:

| Table | What it holds | Notable indexes |
| --- | --- | --- |
| `entities` | Every entity. | `[parentId+kind+deleted]` finds live page objects. `lastEditedTimes` uses `[notebookId+kind+hlc]` to include edits and erasures while skipping presence and reviews. `[kind+deleted+notebookId]` supports page counts. |
| `events` | The event log, with a `synced` flag. | by notebook, section and time |
| `meta` | Device-local values: the sync [[cursor]], layer views, cached PDF bytes, the [[quarantine]]. | by key |
| `revisions` | Old versions replaced by local writes, for page history. | by entity and stamp |

Dexie version 6 added the revisions table. A [[compound index|compound-index]] such as `[parentId+kind+deleted]` matters because erased strokes are
kept forever: without `deleted` in the index, every page would read every stroke ever erased on it,
each time it redraws.

All writes go through `src/lib/store.ts`. `putEntities` stamps the rows, marks them dirty, saves
their previous versions for history, and asks sync to send them soon (`requestEditSync`). Helpers
such as `createNotebook`, `insertSectionAfter`, `moveStrokes` and `applyNotebookChanges` wrap
multi-row edits in a single database [[transaction]], so a failure can't leave half a notebook
behind. Screens read with live queries (`useLiveQuery` from `dexie-react-hooks`), which re-run
whenever the rows they depend on change, whether the change came from this device or from sync.

### The native apps and GRDB

`ios/Packages/PadData/Sources/PadData/AppDatabase.swift` defines the `entity`, `event`,
`meta` and `revision` tables. Migration v7 indexes the clock and the notebook/parent
pair. PadModel owns the values and clock. PadData's `Records.swift` maps them to rows,
`Queries.swift` supplies observations and `History.swift` handles past versions.
`AppDatabase.save` stamps and marks edits dirty in one transaction. Each install has
its own database. `PDFFiles.swift` and `LayoutArtifacts.swift` manage files separately.

### The server: the room's SQLite

`worker/src/core.ts` holds `entities` (each accepted write also gets a server [[seq]] number),
`events`, `meta`, `entity_revisions` and `room_meta`. Each area of the API adds its own tables
(jobs, chats, tokens, preferences, PDFs). See [The Worker](#md-the-worker).

## Settings and preferences

Not everything is an entity. Settings live in three different places, on purpose:

| What | Where | How it's kept in step |
| --- | --- | --- |
| **Device settings**: toolbar layout, prompts, gestures, lasso, pen | Browser `localStorage` and native preferences | Each device kind keeps its own: the iPad's toolbar is not the Mac's. `src/lib/device-settings.ts` backs them up on the server per device kind (`device.ipad`, `device.desktop` and `device.phone` in `/api/prefs`) and restores them when the browser's copy is missing or older, which happens after Safari clears storage or the app moves to a new address. Merged key by key, newest wins. |
| **Account settings**: AI models, sub-agents, sync timing | Server tables `user_prefs` and `sync_config` | Read with `/api/prefs` and `/api/sync-config`, cached locally. |
| **Notebook state**: layers, course data, reading progress | Inside entities | Ordinary sync. |

Some state is deliberately kept on one device only. Which handwriting layer this device writes on,
and which layers it hides, lives in `meta` (`layers:<notebookId>`), so hiding an attempt on the iPad
doesn't hide it on the Mac. Where you were in each notebook (`src/lib/position.ts`) is local too, so
each device reopens a notebook where *it* left off.
