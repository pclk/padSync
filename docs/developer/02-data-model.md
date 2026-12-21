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
  dirty: 0 | 1;        // 1 while this device's change hasn't reached the server yet
}
```

A few things are worth noticing.

**Two parent links.** `notebookId` and `parentId` let the app ask the two questions it asks most
often without reading any payloads: "everything in this notebook" and "everything on this page".
The local database has an [[index]] on each, so opening a page reads only that page's strokes.

**The payload travels as a whole.** Sync checks the envelope and compares stamps.
It does not merge individual fields. A Swift reader can preserve unfamiliar keys in
`JSONValue`. An edit that rebuilds the payload from a subset of its fields can still
lose information. When adding an optional field, read old rows without it and test
that an edit on another device preserves it.

**Ids.** Most entities get a random id from [[nanoid]] when they are created. Some ids are built on
purpose so that two devices creating "the same" thing produce the same row instead of two:
`presence-<device>` for a device's position, `study-<course>-<concept>` for a study record,
`<cardId>:<n>` for the schedule of one prompt of a card, and ids derived from a capture's own id for
photos sent from the phone. This is a common trick in padSync: when an operation might be retried or
done offline on two devices, give its result a predictable id, and the retries collapse into one row.

**Numbers instead of booleans.** `deleted` and `dirty` are `0` or `1` rather than `true`/`false`
because IndexedDB can't index booleans. `dirty` exists only on devices; it never travels over the
wire.

## The kinds of entity

![A page is a section. A stroke, text box and card can each point to that section. A schedule points to the card.](figures/entity-links.svg)

| Kind | Payload (`data`) | Parent | What it's for |
| --- | --- | --- | --- |
| `notebook` | `NotebookData`: title, description, folder, source, `reading`, `layers`, `paper`, and for a generated page its `doc` id | — | A notebook or book. A notebook made from a generated study page remembers that page's identity, so a regenerated page updates it instead of creating a duplicate. |
| `folder` | `FolderData`: name, parent folder, and for a course `CourseData` (concept tree, weeks, assessments, statistics) | — | The library's folders. A folder with a course code *is* a course. |
| `section` | `SectionData`: `order`, `title`, `blocks`, `template`, `minHeight`, and optional `solution`, `pdf`, `html`, `margin`, `sources`, `marks`, `timeLimitMinutes`, … | — | One page. `order` sorts a notebook's pages. |
| `stroke` | `StrokeData`: tool, colour, size, the points, start time, input type, device, pen settings, layer, and for iPad strokes the PencilKit original | section | One line of handwriting. |
| `textbox` | `TextBoxData`: position, width, text, font size, colour, optional voice note | section | Typed notes on a page. |
| `image` | `ImageData`: position, size, and the picture itself as a `data:` URL | section | A picture placed on the page like ink (pasted, or copied from a page with the lasso). |
| `presence` | `PresenceData`: device, `deviceKind`, the page on screen, how far into it, `at` | — | Where each device is, so the Mac can follow the iPad. Some special rows use this kind too (chat hand-off, resume points). |
| `card` | `CardData`: type, front, back, source quote, concept, tags, `status`, `suspended` | section or none | A flashcard. |
| `cardstate` | `CardStateData`: the [[FSRS|fsrs]] scheduling state, when it is due, first and last answered | card | The schedule of one prompt of a card. |
| `source` | `SourceData`: path, size, modification time, [[SHA-256|sha256]] fingerprint, class, state | — | One file in a course folder on the Mac. Its `notebookId` is the course folder. |
| `mathreview` | `ReviewData` with question options, cropped image, readings, checks and a review decision | solution source | One handwritten region in a course. The decision takes effect when the week is rendered. |
| `study` | `StudyData`: questions, gaps, satisfied, summary, links, the conversations it came from | — | What you understand about one concept of a course: the [[study record|study-record]]. |

Editing a card's wording on the Mac and grading it on the phone touch different rows.
That separation matters because [[last writer wins|lww]] resolves conflicts on a whole
entity. The same rule explains why each stroke has its own id.

A `mathreview` also separates a person's decision from a generated page. The client
checks both source fingerprints and the displayed row's stamp before saving a decision.
A fresh decision id distinguishes a pending correction from one already applied.
See `src/lib/handwriting.ts` and `ios/PadSync/Library/HandwritingReview.swift`.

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

A [[section]] is a page of continuous height, not a fixed sheet. Its width is always `PAGE_WIDTH` =
1376 units, which is exactly the 13" iPad Pro's width in landscape, so one unit is one point on the
iPad at 100% zoom. Its height is at least `minHeight` and grows as you write near the bottom.

What's printed on the page comes from one of three places:

- **[[Blocks|block]]** (`blocks`): an ordered list of printed content. Block types include `markdown` (text
  with [[LaTeX|latex]] maths), `code`, `image`, `space`, `divider`, `callout`, `steps`, `glossary`,
  `conceptMap`, and study blocks such as `cloze`, `recall`, `rewrite`, `prompt` and `checkpoint`.
  They are validated by [[Zod|zod]] schemas in `src/lib/schema.ts`.
- **A PDF page** (`pdf`): which page of which local or uploaded PDF this section shows.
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
  pen?: {…};         // pen settings that differ from the defaults when it was drawn
  pk?: string;       // iPad only: the original PencilKit stroke, base64
  pkAt?: number[];   // iPad only: where pk was first drawn, so moves elsewhere can be replayed onto it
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

Every write is stamped with an [[HLC|hlc]] (`src/lib/hlc.ts`, `worker/src/core.ts`,
`ios/Packages/PadModel/Sources/PadModel/HLC.swift`). For example, compare the fields in `1764998400123-0007-k3j9x2ab.q8z1` from left to right.

- **Wall time**: 13 digits of milliseconds since 1970.
- **Counter**: 4 digits that increase when two stamps would otherwise share a millisecond.
- **Writer id**: which device and browser tab made the stamp.

Compare valid stamps as strings. The wall time and counter have fixed widths.
The writer breaks a tie. When the counter reaches 9,999, the next write borrows a
millisecond. `hlcObserve` advances the local clock on receipt of a valid remote stamp.
An edit made after seeing another edit sorts later, even on a slow clock. Two offline
writers cannot see each other, so their order need not match real time.

In the browser the **writer id** is `<device id>.<tab>`. The [[device id|device-id]] is a random id stored in
`localStorage` once per browser (`padsync.device`). The tab part is made fresh on every page load,
so two tabs on the same Mac never produce identical stamps; the server could otherwise mistake one
tab's write for a retry of the other's. `hlcDevice()` (`src/lib/activity.ts`) reads the device back
out of a stamp, which is how the Mac tells its own edits from the iPad's.

Every runtime validates stamps against the same pattern (`HLC_RE`). A malformed stamp is rejected,
except that any valid stamp is allowed to replace a malformed one already stored, so a bad historic
row can't block an entity forever (`hlcSupersedes`).

## Deleting, undo and history

Ordinary notebook deletion writes the entity again with `deleted: 1` and a
fresh stamp ([[soft delete|soft-delete]]). The deleted row is a [[tombstone]]: it travels through sync like any
other change, and because its stamp is newer, it wins on every device, including one that was
offline when the delete happened. Without tombstones, an offline device would never learn that
something was deleted, and might even upload it again.

Several features are built on this:

- **Erasing** is a soft delete of the strokes the eraser touched.
- **Undo** (`src/ink/undo.ts`) keeps a per-session stack of closures that write the previous
  versions back with new stamps. Because undo is itself an ordinary write, it syncs: undoing on the
  iPad removes the stroke on the Mac too.
- **Page history** (`src/lib/history.ts`) reconstructs past states from retained versions of
  sections, strokes, images and text boxes. Changes within five seconds can share a history entry. It combines three sources: the rows as they are now (deleted ones included), the
  versions this device replaced (`db.revisions`, kept by `src/lib/revisions.ts`: the newest 50 per
  row, for 30 days), and, when signed in, the versions the room kept (`entity_revisions`, served by
  `GET /api/notebooks/:id/history`). Restoring writes the old version again under its own id with a
  new stamp, so it wins everywhere and nothing else on the page changes.
- **Recently deleted** in the library lists deleted notebooks and folders.

One optimisation: a device that starts with an empty database doesn't download deleted ink, since
nothing could ever show it there. Deleted notebooks and folders still come down, for *Recently
deleted*.

## The event log

![Drawing, erasing and undoing one stroke produce three successive row versions. The event log retains all three actions.](figures/undo-events.svg)

Alongside entities there is an append-only log of **events** (`PadEvent`): strokes drawn, erases,
undos, tool changes, which page you focused, zoom changes, visibility changes, copies, and card
reviews (`card_review`, `card_review_undo`). Events are never changed. They are uploaded with sync
(up to 500 at a time) into the room's `events` table.

Events serve analytics rather than the app's state: the side panel's per-page activity counts,
"recently changed" in the AI's context options, and, in future, fitting the flashcard scheduler's
parameters to your own review history.

## Where each device keeps its data

### The web app: Dexie

`src/lib/db.ts` defines the database `padsync` (or `padsync-guest` in [[guest mode|guest-mode]]) with four
tables:

| Table | What it holds | Notable indexes |
| --- | --- | --- |
| `entities` | Every entity. | `[parentId+kind+deleted]` reads one page's live strokes without touching erased ones; `[notebookId+hlc]` finds a notebook's newest row for "last edited"; `[kind+deleted+notebookId]` lets the library count pages per notebook from the index alone. |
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
