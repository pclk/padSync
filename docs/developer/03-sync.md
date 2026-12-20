# Sync

Sync is how a stroke drawn on one device appears on another. It is the heart of padSync, and most
of its subtle bugs have lived here, so this chapter goes into detail.

Code: `src/lib/sync.ts` (the web's sync engine), `src/lib/sync-socket.ts` (its connection to the
room), `src/lib/sync-policy.ts` (timings), `worker/src/core.ts` (the server's store),
`worker/src/room.ts` and `worker/src/index.ts` (sockets), and the Swift port in
`ios/Packages/PadData/Sources/PadData/SyncEngine.swift` and `SyncSocket.swift`.

## The big picture

![While the Pencil moves, live frames preview an unfinished line. After lift, sync commits a row that other devices can replay.](figures/ink-sync.svg)

Each signed-in client keeps a local copy of synced entities. The exchange covers
notebook data and events. Files, account preferences and chats have separate requests.

- **Sending**: every local change marks its row [[dirty]]. The sync engine sends dirty rows to the
  server and clears the flag once the server confirms it has them.
- **Receiving**: every row the server accepts gets the next number in a sequence ([[seq]]). Each
  device remembers the highest number it has received, its [[cursor]], and asks for "everything
  after my cursor".
- **Deciding**: when a row arrives that the device already has, the newer [[HLC|hlc]] stamp wins. The
  server applies exactly the same rule, so every copy ends up with the same winner.

Because the rule is applied per entity and entities are small, this is safe in practice: the iPad
and the Mac drawing on the same page create different strokes, and nothing conflicts. A real
conflict needs both devices to change the very same row, such as renaming the same notebook, and
then the later rename wins.

## One exchange: send and receive together

An ordinary exchange sends and receives together. A backlog can take several exchanges.

```
request   { since: <cursor>, changes: [dirty entities…], events: [unsent events…], generation, mark }
reply     { changes: [rows after since…], cursor, more, head, generation, mark, deferred?, rejected?, reset? }
```

Step by step:

1. **The device gathers its changes.** Clients select up to 100 dirty entities and 500
   events. They budget about 2,500,000 bytes including events. The first eligible row can
   exceed that budget so a single large image can still make progress.
2. **The room checks and stores them.** Every row is validated with a [[Zod|zod]] schema
   (`worker/src/core.ts`): a known kind, a well-formed stamp, sizes within limits. For each row the
   room keeps whichever version has the newer stamp. Each accepted write takes the next `seq`.
3. **The room replies with what the device hasn't seen.** Rows whose `seq` is after the device's
   cursor, up to 2,000 rows with a 3 MB target (`PULL_LIMIT`, `PULL_BYTES`). `more` says there are more to
   fetch, and the device immediately asks again. If one of the device's rows lost to a newer
   version already in the room, the winner comes back too, even when its `seq` is behind the
   device's cursor, so the device learns about it.
4. **The device applies the reply.** Each received row replaces the local one only if its stamp is
   newer. The cursor moves forward. Finally the device clears `dirty` on the rows it sent, **but
   only on rows that weren't changed again while the request was in flight**. It checks by
   comparing stamps. Without this check, a stroke edited during a slow request would be marked as
   saved even though its newest version was never sent.

The [[Durable Object|durable-object]] commits a batch and its sequence numbers in a
synchronous SQLite transaction. A receiver must also commit local rows and its cursor
together. Advancing the cursor without the rows could permanently skip a page.

## Getting changes without asking: the room socket

If devices had to ask for changes, they would either ask constantly (wasting battery and server
time) or see changes late. padSync avoids both with a [[WebSocket|websocket]] per device:

- Each device opens one socket to its room at `/ws`. To open it, the device first fetches a
  two-minute [[ticket]] from `POST /api/sync/ticket` using a [[session cookie|session-cookie]] or native session, then offers the
  ticket when connecting.
- Exchanges go over the socket instead of HTTP.
- After any device's changes are stored, the room immediately sends the new rows down **every
  other** device's socket as a `rows` message. The Mac learns about the iPad's stroke within a
  network round trip, without asking.

The messages, as documented at the top of `worker/src/index.ts`:

| Direction | Message | Meaning |
| --- | --- | --- |
| device → room | `{t: "sync", id, body}` | An exchange (the request above). |
| room → device | `{t: "sync", id, ...result}` | Its reply, matched by `id` (or `{error, status}`). |
| room → device | `{t: "rows", from, to, changes}` | Every row with `seq` in `(from, to]`, sent after another device's changes. |
| room → bridge | `{t: "jobs"}` | A job was queued. The Mac bridge has its own socket (`/bridge`) that only ever hears this. |
| room → device | `{t: "chat"}`, `{t: "job"}`, `{t: "config"}` | A thread changed (sometimes including a small delta), a background job changed, or new timing settings arrived. These have their own refresh paths. |
| device → room → peers | `{t: "ink"}`, `{t: "view"}`, `{t: "dialogue"}`, `{t: "cards"}`, `{t: "page_callout"}` | Live [[frame]]s: passed on to the other sockets and never stored. |
| bridge → room | `{t: "page_callout"}` | A card the AI puts over the open page: the only frame the bridge's socket may send; passed to the devices, never stored. |
| device → room | `"ping"` | Answered `"pong"` by Cloudflare itself, without waking the room. |

A `rows` message covers `(from, to]`. With a cursor of 42, a message covering
`(40, 45]` is safe. Apply newer versions and advance to 45. Ignore a repeat ending
at 42 or earlier. For `(44, 48]`, writes 43 and 44 may be missing. Keep the cursor at
42 and request an exchange. A different room generation also requires reconciliation.
See `applyRows` in `src/lib/sync.ts`.

![Two devices start at cursor 42. Rows 41 through 45 overlap, so the first advances to 45. Rows 45 through 48 leave a gap, so the second requests changes after 42.](figures/cursor-gap.svg)

The socket uses Cloudflare's [[hibernation]]: the room can be unloaded from memory between messages
while the sockets stay connected, so idle devices cost almost nothing. That is also why `"ping"`
is answered by the platform rather than the room: keeping a socket alive shouldn't wake the room.

### When there's no socket

If the socket can't connect (no network at first, a network that blocks WebSockets), the same
exchange goes to `POST /api/sync` over HTTP, and the device falls back to polling: asking every 5
seconds while the page is visible, every 60 seconds while it's hidden, and less often again once
nothing has happened for 5 minutes. With the socket connected, polling drops to a safety net every
10 minutes (`SOCKET_POLL_MS`).

## Timing

Sending every stroke the instant it's finished would multiply requests (and wake every other
device each time). Waiting too long makes the Mac feel laggy. The timings that balance this live in
`src/lib/sync-policy.ts` and can be changed in Settings → Performance:

| Setting | Default | What it does |
| --- | --- | --- |
| `debounceMs` (send delay) | 2,000 ms | How long to gather local changes before sending. The deadline is set by the **first** change, not the last, so continuous writing can't postpone sending forever. |
| `editSyncMs` | 2,000 ms | Delay for erasing, lasso edits, recolouring and typed text. |
| `visiblePollMs` | 5,000 ms | How often to poll while visible, when the socket is down. |
| `hiddenPollMs` | 60,000 ms | How often to poll while hidden. |
| `retryBaseMs` | 2,000 ms | The first wait after a failure. It doubles on each failure up to 60 seconds ([[backoff]]); coming back online or returning to the tab resets it. |
| `liveInkMs` | 0 (off) | How often a stroke *still being drawn* is sent as a live `ink` frame. |
| `followMs` | 0 (off) | How often the iPad's scroll position is sent as a live `view` frame. |
| `bridgeFlushMs` | 250 ms | Interval for sending new reply text from the bridge. |

The table shows fallback values. A saved account configuration wins. Administrators
can change it through `PUT /api/sync-config`. Clients receive a `config` message and
also refresh from `GET /api/sync-config`. Changing the code for a preset leaves saved
values alone until the preset is applied again.

Saver sends finished strokes. Balanced sends ink every 66 ms and scroll positions
every 100 ms. Fast sets both intervals to 33 ms. These presets leave retry and polling
settings alone. `src/lib/usage-forecast.ts` estimates the request cost.

A few more rules, each added after a real problem:

- **One request at a time.** Requests are serialized. Changes made during a request are sent in a
  follow-up request straight after.
- **Don't send half a stroke.** While a stroke is being drawn, sending waits for it to finish, for
  up to 3 seconds (`INK_HOLD_MAX_MS`), so a stroke isn't uploaded and then immediately replaced by
  its finished version.
- **Give up on slow requests.** HTTP attempts time out after 15 seconds.
- **The receiver's wait matters too.** End-to-end delay is the sender's send delay, plus the upload,
  plus the moment the receiver hears about it. With the socket, the receiver hears at once; without
  it, the receiver's poll interval usually dominates, and lowering the sender's delay doesn't help.

## Catching up: snapshots

A client without a cursor starts a [[snapshot]] immediately. A returning client
starts one if `head - cursor` exceeds 20,000 after an exchange. The first
`GET /api/sync/snapshot` reply sets an upper bound, `upto`. Each chunk targets
16 MB before [[gzip]] compression and records progress in `meta`. A retry can
continue from `after`. A row edited during the download gets a later sequence number
and arrives through ordinary sync after the snapshot.

Two refinements make a new device useful quickly:

- **Priority kinds first.** A fresh device first downloads only `folder`, `notebook`, `card` and
  `cardstate` (`PRIORITY_KINDS`). The library and flashcards work within seconds while years of ink
  continue downloading in the background.
- **No deleted ink.** If the device started with nothing at all, deleted strokes, text boxes and
  images are left out: nothing would ever display them there.

## Recovery: room generations

Each room has a **[[generation]]**, a random id stored in `room_meta`. A cursor only makes sense
within one generation. If the room is ever restored from an earlier backup or recreated, its
generation changes, and the numbers devices remember no longer match.

On a generation mismatch or invalid cursor, the room returns `reset` and a page
starting from zero. Clients replace the cursor, cancel stale snapshot progress and
mark **all local entities except presence** dirty again. A restored room might have
lost rows it previously acknowledged. Replaying them, with their existing stamps,
lets newer versions win on either side. Never clear local storage as a first repair.

A room put back from a copy of its own files keeps its generation, so two more checks catch it:

- A cursor **of this generation** beyond the newest `seq` proves the room went back. The room then
  takes a new generation, so every other device resets on its next exchange too, even one whose
  cursor the head has since passed again.
- Every reply that gives a cursor also gives its **[[mark]]**: the id and stamp of the write at that
  `seq` (sync replies, socket `rows` frames and a finished snapshot). The device keeps it with that
  cursor (meta `cursorMark`) and sends it back with `since`. If that `seq` now holds another write,
  or the same write sits at another `seq`, the room was put back and pushed past the cursor: the
  reply is a reset. A write that was only rewritten (moved to a later `seq` under a newer stamp)
  passes. Old clients send no mark and are treated as before.

Two other reply fields handle edge cases:

- `deferred`: some conflict winners didn't fit in this reply. The device keeps those rows dirty and
  asks again.
- `rejected`: rows the room refused as too large (see below). Nothing else in the upload is refused.

## Rows too large to sync

The room refuses a payload above 6,000,000 UTF-8 bytes (`MAX_ROW_BYTES`), which in practice means a very large pasted
picture. Rather than letting one such row block every later change behind it, the device moves it
to a [[quarantine]] (`meta "quarantine"`: id → stamp) and shows a warning badge. If the row is
edited again (making a new stamp), it gets another try.

## Direct iPad connection

On a Mac, **Settings → Performance → Direct iPad connection** shows whether the
native apps are connected. It starts on. Open both apps on the same network,
sign in to the same account and allow Local Network access on both devices.

When one native Mac and one native iPad are present, the authenticated room
sends both a fresh random [[Bonjour|bonjour]] service name and a temporary TLS
key. The Mac advertises only the name. The iPad connects and checks that the
Mac answers over the encrypted connection before using it. The key stays in
memory. A session change clears it. A brief loss of the room connection allows
up to a minute of continued operation unless the other device gets a reset.

- The iPad sends new Pencil points and scroll positions directly at up to 120
  updates per second. Actual rates depend on input, network and display.
  The Mac uses the latest local position on the next display tick.
- The saved timing preset controls the cloud relay independently. A browser
  or another device in the room still gets previews at those settings. If the
  direct connection drops, the iPad uses the relay while it reconnects. A
  zero cloud interval leaves that preview off during fallback.
- For a shared PDF, the iPad still gets the size, digest and download URL
  from the Worker. A matching copy on the Mac can supply the bytes locally.
  The iPad verifies them before saving and uses the URL on a miss or transfer
  failure. Originals imported as local only stay on the Mac.
- Saved strokes, deletes, settings, chat and jobs keep their usual routes.
  A preview cannot acknowledge an edit or advance a cursor.

See `NearbyLink.swift` and `NearbyPDF.swift` in PadData, `worker/src/nearby.ts`
and `ios/PadSync/Notebook/PreviewThrottle.swift`.

## Live frames

Saved rows are the truth, but they arrive only after a stroke is finished and the send delay has
passed. To make the Mac feel live, devices also send [[frame]]s: short messages sent directly or relayed by the room without storage.

**Live ink** (`src/lib/live-ink.ts`, iOS `LiveInk.swift`). On the cloud route, the iPad sends only the new points
every `liveInkMs`. The browser draws the stroke as it grows, at the pace it was written (each point carries its
time), slightly behind the frames to smooth out network jitter (`src/lib/follow-smooth.ts`). When
the real stroke is saved, it reuses the live stroke's id (the iPad names it in `strokeId`), so the
browser removes the live copy at exactly the moment the saved stroke paints
(`InkController.ackPainted`). A live stroke nobody adds to for a while is treated as abandoned and
removed, in case the drawing device lost its connection mid-stroke.
The native Mac joins the points using their offsets, so overlapping packets from
the two routes add each point once. The saved stroke replaces the preview when
its page data is ready.

**Scroll follow** (`src/lib/live-view.ts`). While the iPad scrolls, its position goes to the room every
`followMs`, and a following Mac scrolls with it, again smoothed by playing positions back about two
frames behind. With live frames on, the saved [[presence]] row is written once scrolling stops
instead of every 800 ms.

**Dialogue** (`src/lib/dialogue.ts`) carries speech state and subtitle timing.
**Cards** (`src/components/cards/remote.ts`) connects a phone remote and a review
display. **Page callouts** (`src/lib/page-callout.ts`) let the bridge point at material
on an open page. None of these frames advances the entity cursor. The room limits
the message length to 64 × 1,024 characters for this relay.

## Presence and following

A position row (`presence-<device>`) stores the notebook, `sectionId`, `offsetY`,
device kind and time. Follow targets an iPad. A phone has its own kind and cannot
take over that role. A saved position can outlive a socket. Check its timestamp before
treating it as evidence of current activity.

The native reader follows while the iPad is on that notebook. Scrolling the Mac
pauses it. Resume returns to the iPad immediately, or the idle setting can resume it
automatically. See `mac/PadSyncMac/Notebook/MacNotebookView.swift`. The browser
uses `src/lib/follow-settings.ts`. Chat focus and hand-off use separate presence ids.

`src/lib/activity.ts` is a small event bus that other features listen to. Sync announces
`source: "remote"` whenever it applies ink, text or page rows written by another device, and the
local editors announce `source: "local"`. Presence is excluded so scrolling alone doesn't count as
an edit. See `src/lib/sync.ts` for the filters.

## Guest mode

Adding `?guest=1` to any address switches on [[guest mode|guest-mode]] (`src/lib/guest.ts`). It opens a
separate local database (`padsync-guest`), syncs nothing, and answers padSync's own `/api/` calls
inside the browser: preferences are kept locally, lists come back empty, and anything that needs
the server or the Mac says it needs an account. Nothing made as a guest can ever sync into an
account. Guest mode is useful for looking around, but useless for testing anything that crosses
devices.

## Watching sync: the debug overlay

In the browser, Settings → Troubleshooting → **Show sync debug menu** (`src/components/SyncDebugOverlay.tsx`,
`src/lib/sync-debug.ts`) puts a panel on every screen of that device. It records in memory only,
and nothing it records contains notebook content. It shows:

- the page's visibility and focus, whether it runs as an installed app, the socket state, the next
  scheduled request, and the effective polling and backoff;
- the last 40 requests with what triggered each (a local edit, a notification, a poll, a retry) and
  how long each phase took (reading the queue, encoding, the network, applying the reply), and the
  last 300 requests that actually moved edits, averaged as *Received*, *Sent* and *All*;
- a 150-entry event log (visibility changes, socket events, local saves, ink paints) with entity
  ids and stamps, so the same change can be matched between the two devices' exports;
- **Copy stats** and **Download trace**, to paste into a chat or compare across devices;
- on the iPad, warnings when the page stops accepting input (`src/lib/input-watch.ts`) and resource
  use (`src/lib/perf-watch.ts`).

To diagnose a slow update: turn the overlay on on both devices, make one edit, then find the
receiving request that applied rows and look at the visibility and socket events before it. A
common finding is that the receiving device was considered hidden and was on its slow poll.

"Received edit age" uses the sender's clock, so clock differences can make it wrong or even
negative. It is a hint, not a measurement of end-to-end delay.

## The Swift port

Both native apps use PadData. In `AppDatabase.swift`, batch reads can copy the JSON
bytes directly into the request. The acknowledgement only needs each id and stamp.
The app supplies its own session, transport and lifecycle events.

`SyncEngine.swift` implements the same contract: batches of 100 entities and 500 events, `more`
paging, acknowledging only rows not changed during the request, newest stamp wins, backoff settings
from `/api/sync-config`, the 3-second wait for an open stroke, and the same snapshot threshold.
`SyncSocket.swift` keeps the room socket. On iOS the engine wakes when the app comes to the foreground, when
the network returns and when you sign in, and sends once more when the app goes to the background.
The app signs in natively (see [The Worker](#md-the-worker)): the engine sends the native session
from the Keychain as `Authorization: Session-Token …`, and stops sending anything, and stops
syncing, the moment it is signed out or revoked.

## The rules sync must never break

These four invariants are the checklist every sync change is reviewed against (they come from the
implementation sequence):

1. **No silent data loss.** Never show something as saved, or remove a shared PDF from the inbox,
   or acknowledge an upload, before the durable store (Dexie, GRDB or the room) has committed it.
2. **Tombstones and clocks only move forward.** Deletes travel as `deleted = 1` with fresh stamps.
   Never bring a deleted row back by accident, and never drop a conflict winner while paging.
3. **Offline work survives.** Local edits on the web and the iPad survive the app being killed and
   relaunched, and merge cleanly when the network returns.
4. **Cost grows with what changed, not with what exists.** No query in the room that reads every
   row, no live query on the device that scans a whole table on every stroke, no mounting hundreds of
   pages at once.
