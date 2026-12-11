# Sync

Sync is how a stroke drawn on one device appears on another. It is the heart of padSync, and most
of its subtle bugs have lived here, so this chapter goes into detail.

Code: `src/lib/sync.ts` (the web's sync engine), `src/lib/sync-socket.ts` (its connection to the
room), `src/lib/sync-policy.ts` (timings), `worker/src/core.ts` (the server's store),
`worker/src/room.ts` and `worker/src/index.ts` (sockets), and the Swift port in
`ios/Packages/PadData/Sources/PadData/SyncEngine.swift` and `SyncSocket.swift`.

## The big picture

Each device has a full copy of the user's data in its own database. Sync keeps those copies in step
by exchanging only what changed:

- **Sending**: every local change marks its row [[dirty]]. The sync engine sends dirty rows to the
  server and clears the flag once the server confirms it has them.
- **Receiving**: every row the server accepts gets the next number in a sequence ([[seq]]). Each
  device remembers the highest number it has received, its [[cursor]], and asks for "everything
  after my cursor".
- **Deciding**: when a row arrives that the device already has, the newer [[hlc]] stamp wins. The
  server applies exactly the same rule, so every copy ends up with the same winner.

Because the rule is applied per entity and entities are small, this is safe in practice: the iPad
and the Mac drawing on the same page create different strokes, and nothing conflicts. A real
conflict needs both devices to change the very same row, such as renaming the same notebook, and
then the later rename wins.

## One exchange: send and receive together

Every sync is a single request that both sends and receives, so one round trip does everything:

```
request   { since: <cursor>, changes: [dirty entities…], events: [unsent events…], generation, mark }
reply     { changes: [rows after since…], cursor, more, head, generation, mark, deferred?, rejected?, reset? }
```

Step by step:

1. **The device gathers its changes.** Up to 100 dirty entities (`ENTITY_BATCH`), stopping early
   once their data passes 2.5 MB (`PUSH_BYTES`, since pasted images travel inside their rows), and
   up to 500 unsent events.
2. **The room checks and stores them.** Every row is validated with a [[zod]] schema
   (`worker/src/core.ts`): a known kind, a well-formed stamp, sizes within limits. For each row the
   room keeps whichever version has the newer stamp. Each accepted write takes the next `seq`.
3. **The room replies with what the device hasn't seen.** Rows whose `seq` is after the device's
   cursor, up to 2,000 rows or 3 MB (`PULL_LIMIT`, `PULL_BYTES`). `more` says there are more to
   fetch, and the device immediately asks again. If one of the device's rows lost to a newer
   version already in the room, the winner comes back too, even when its `seq` is behind the
   device's cursor, so the device learns about it.
4. **The device applies the reply.** Each received row replaces the local one only if its stamp is
   newer. The cursor moves forward. Finally the device clears `dirty` on the rows it sent, **but
   only on rows that weren't changed again while the request was in flight**. It checks by
   comparing stamps. Without this check, a stroke edited during a slow request would be marked as
   saved even though its newest version was never sent.

The room handles one request at a time (a property of [[durable-object]]s), so allocating `seq`
numbers and committing them happen strictly in order. The earlier Postgres version of the server
needed a database lock to get the same guarantee; the Durable Object gets it for free.

## Getting changes without asking: the room socket

If devices had to ask for changes, they would either ask constantly (wasting battery and server
time) or see changes late. padSync avoids both with a [[websocket]] per device:

- Each device opens one socket to its room at `/ws`. To open it, the device first fetches a
  two-minute [[ticket]] from `POST /api/sync/ticket` using its [[session-cookie]], then offers the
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
| device ↔ room | `{t: "ink"}`, `{t: "view"}`, `{t: "dialogue"}`, `{t: "cards"}`, `{t: "page_callout"}` | Live [[frame]]s: passed on to the other sockets and never stored. |
| bridge → room | `{t: "page_callout"}` | A card the AI puts over the open page: the only frame the bridge's socket may send; passed to the devices, never stored. |
| device → room | `"ping"` | Answered `"pong"` by Cloudflare itself, without waking the room. |

A `rows` message says which range of `seq` it covers. `applyRows` (`src/lib/sync.ts`) checks that
the range starts exactly at the device's cursor. If it doesn't, a message was missed (the socket
dropped for a moment, say), and the device runs an ordinary exchange to fill the gap. This is why
the socket can be trusted: a missed message is always noticed.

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
| `editSyncMs` | 2,000 ms | The same, for ink and text edits specifically. |
| `visiblePollMs` | 5,000 ms | How often to poll while visible, when the socket is down. |
| `hiddenPollMs` | 60,000 ms | How often to poll while hidden. |
| `retryBaseMs` | 2,000 ms | The first wait after a failure. It doubles on each failure up to 60 seconds ([[backoff]]); coming back online or returning to the tab resets it. |
| `liveInkMs` | 0 (off) | How often a stroke *still being drawn* is sent as a live `ink` frame. |
| `followMs` | 0 (off) | How often the iPad's scroll position is sent as a live `view` frame. |

These are account settings, stored in the room (`sync_config`, read and written with
`GET/PUT /api/sync-config`), and reach every device within about a minute. Settings → Performance
offers presets and estimates the monthly Cloudflare cost of a configuration
(`src/lib/usage-forecast.ts`), because faster settings mean more requests.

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

A brand-new device, or one that has been away for a long time, could be hundreds of thousands of
rows behind. Paging through them 2,000 at a time would take minutes. Instead, a device more than
20,000 rows behind (`SNAPSHOT_GAP`, the same number in the Swift app) downloads a [[snapshot]] from
`GET /api/sync/snapshot`: large compressed replies of up to 16 MB each (`SNAPSHOT_BYTES`, [[gzip]]
shrinks ink about 8 to 1). Progress is saved in `meta` (`snapshot`), so an interrupted snapshot
resumes where it stopped.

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

Every exchange includes the generation the device's cursor belongs to. When the room sees a
different generation (or a cursor beyond its newest `seq`), it marks the reply `reset`: the reply
starts from the beginning and its `cursor` replaces the device's rather than adding to it. The
device's dirty rows stay dirty and are sent as usual, so nothing written on the device is lost.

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

The room refuses any row over 6 MB (`MAX_ROW_BYTES`), which in practice means a very large pasted
picture. Rather than letting one such row block every later change behind it, the device moves it
to a [[quarantine]] (`meta "quarantine"`: id → stamp) and shows a warning badge. If the row is
edited again (making a new stamp), it gets another try.

## Live frames

Saved rows are the truth, but they arrive only after a stroke is finished and the send delay has
passed. To make the Mac feel live, devices also send [[frame]]s: short messages the room passes to
the other sockets without storing.

**Live ink** (`src/lib/live-ink.ts`, iOS `LiveInk.swift`). While you draw, the stroke so far is sent
every `liveInkMs`. The Mac draws it as it grows, at the pace it was written (each point carries its
time), slightly behind the frames to smooth out network jitter (`src/lib/follow-smooth.ts`). When
the real stroke is saved, it reuses the live stroke's id (the iPad names it in `strokeId`), so the
Mac removes the live copy at exactly the moment the saved stroke paints
(`InkController.ackPainted`). A live stroke nobody adds to for a while is treated as abandoned and
removed, in case the drawing device lost its connection mid-stroke.

**Scroll follow** (`src/lib/live-view.ts`). While the iPad scrolls, its position is sent every
`followMs`, and a following Mac scrolls with it, again smoothed by playing positions back about two
frames behind. With live frames on, the saved [[presence]] row is written once scrolling stops
instead of every 800 ms.

**Dialogue** (`src/lib/dialogue.ts`). Dialogue mode's status and subtitle timing, so the iPad shows
subtitles in step with the voice playing on the Mac. See
[Chat, sub-agents and voice](#md-chat-sub-agents-and-voice).

**Cards** (`src/components/cards/remote.ts`). The handshake that lets the iPhone act as a remote for
reviewing cards on the Mac. See [Studying](#md-studying).

## Presence and following

Each device writes one [[presence]] row (`presence-<device>`) saying which page is on screen and how
far into it (`sectionId`, `offsetY`), along with the device kind (`ipad` or `desktop`). The Mac's
**Follow iPad** reads the iPad's row, or its live `view` frames when those are on, and scrolls to
the same spot. If you scroll or click on the Mac yourself, following pauses for a while
(`src/lib/follow-settings.ts`) so it doesn't fight you. Presence never counts as editing.

`src/lib/activity.ts` is a small event bus that other features listen to. Sync announces
`source: "remote"` whenever it applies ink, text or page rows written by another device, and the
local editors announce `source: "local"`. The Mac's adaptive layout uses it: edits from the iPad
widen the notebook; a quiet spell widens the chat (see [The web app](#md-the-web-app)).

## Guest mode

Adding `?guest=1` to any address switches on [[guest-mode]] (`src/lib/guest.ts`). It opens a
separate local database (`padsync-guest`), syncs nothing, and answers padSync's own `/api/` calls
inside the browser: preferences are kept locally, lists come back empty, and anything that needs
the server or the Mac says it needs an account. Nothing made as a guest can ever sync into an
account. Guest mode is useful for looking around, but useless for testing anything that crosses
devices.

## Watching sync: the debug overlay

Settings → Troubleshooting → **Show sync debug menu** (`src/components/SyncDebugOverlay.tsx`,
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

`SyncEngine.swift` implements the same contract: batches of 100 entities and 500 events, `more`
paging, acknowledging only rows not changed during the request, newest stamp wins, backoff settings
from `/api/sync-config`, the 3-second wait for an open stroke, and the same snapshot threshold.
`SyncSocket.swift` keeps the room socket. The engine wakes when the app comes to the foreground, when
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
