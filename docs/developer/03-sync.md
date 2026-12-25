# Sync

Signed-in clients exchange notebook rows and events with the account's room.
Files, account preferences and chats use separate requests.

| Component | Entry points |
| --- | --- |
| Browser | `src/lib/sync.ts`, `src/lib/sync-socket.ts`, `src/lib/sync-policy.ts` |
| Worker | `worker/src/core.ts` for storage, `worker/src/room.ts` and `worker/src/index.ts` for sockets |
| Native clients | `ios/Packages/PadData/Sources/PadData/SyncEngine.swift` and `SyncSocket.swift` |

## The big picture

![While the Pencil moves, live frames preview an unfinished line. After lift, sync commits a row that other devices can replay.](figures/ink-sync.svg)

1. A local edit marks its row [[dirty]]. Clear the flag after server acknowledgement.
2. The server assigns each accepted row a sequence number ([[seq]]). Each client
   requests rows after its last received number, the [[cursor]].
3. Clients and server keep the higher [[HLC|hlc]] stamp for each row.

Separate strokes coexist. Concurrent renames compete for one notebook row.

## One exchange: send and receive together

A backlog can span several exchanges.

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
3. **The room scans after `since`.** Each page covers up to 2,000 rows with a 3 MB
   reply target (`PULL_LIMIT`, `PULL_BYTES`). Matching uploads advance the cursor
   without being echoed. A conflict winner can also come from behind the cursor.
   If it won't fit, its id goes in `deferred`. The client pulls again on `more`.
4. **The device applies the reply.** Each received row replaces the local one only if its stamp is
   newer. The cursor moves forward. Finally the device clears `dirty` on the rows it sent, **but
   only on rows that weren't changed again while the request was in flight**. It checks by
   comparing stamps. Without this check, a stroke edited during a slow request would be marked as
   saved even though its newest version was never sent.

The [[Durable Object|durable-object]] commits a batch and its sequence numbers in a
synchronous SQLite transaction. A receiver must also commit local rows and its cursor
together. Advancing the cursor without the rows could permanently skip a page.

## Getting changes without asking: the room socket

Each connected client opens a [[WebSocket|websocket]] to its room at `/ws`.

- To open it, the client first fetches a
  two-minute [[ticket]] from `POST /api/sync/ticket` using a [[session cookie|session-cookie]] or native session, then offers the
  ticket when connecting.
- The client uses the socket for exchanges while it is connected.
- The room pushes accepted writes as `rows` to every other device socket. An
  HTTP upload has no sending socket to exclude, so all device sockets receive it.

`worker/src/index.ts`, `worker/src/room.ts` and `worker/src/nearby.ts` handle
these messages.

| Direction | Message | Meaning |
| --- | --- | --- |
| device → room | `{t: "sync", id, body}` | An exchange (the request above). |
| room → device | `{t: "sync", id, ...result}` | Its reply, matched by `id` (or `{error, status}`). |
| room → device | `{t: "rows", from, to, changes, generation, mark}` | Every row with `seq` in `(from, to]`, sent after another device's changes. |
| room → native peers | `{t: "nearby", relay, …}` | A change in room membership updates cloud relay requirements. A change in pairing sends a fresh service name and key or a reset. |
| room → bridge | `{t: "jobs"}` | A job was queued. The Mac bridge has its own socket (`/bridge`) that only ever hears this. |
| room → device | `{t: "chat"}`, `{t: "job"}`, `{t: "config"}` | A thread changed (sometimes including a small delta), a background job changed, or new timing settings arrived. These have their own refresh paths. |
| device → room → peers | `{t: "ink"}`, `{t: "view"}`, `{t: "dialogue"}`, `{t: "cards"}`, `{t: "page_callout"}` | Live [[frame]]s: passed on to the other sockets and never stored. |
| bridge → room | `{t: "page_callout"}` | A card the AI puts over the open page: the only frame the bridge's socket may send; passed to the devices, never stored. |
| device → room | `"ping"` | Answered `"pong"` by Cloudflare itself, without waking the room. |

Reconcile generation changes first. For `rows` ranges `(from, to]`,
`applyRows` in `src/lib/sync.ts` compares both bounds with the cursor
(42 below).

- `to <= cursor` — ignore the repeat.
- `from <= cursor < to` — apply newer rows and advance to `to` (e.g. `(40, 45]`).
- `from > cursor` — pull from the unchanged cursor. For `(44, 48]`, rows 43 and 44 may be missing.

![Two devices start at cursor 42. Rows 41 through 45 overlap, so the first advances to 45. Rows 45 through 48 leave a gap, so the second requests changes after 42.](figures/cursor-gap.svg)

Cloudflare [[hibernation]] keeps sockets connected while the room is unloaded.
The platform answers `"ping"` without waking it.

### When there's no socket

If WebSockets are blocked or unavailable, use `POST /api/sync` for the same
exchange. The browser defaults to 5 seconds while visible and 60 seconds while
hidden. A live socket or 5 minutes of inactivity raises the polling interval to
at least 10 minutes (`SOCKET_POLL_MS`, `IDLE_POLL_MS`).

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
- **Writing.** An open stroke can delay sync by up to 3 seconds (`INK_HOLD_MAX_MS`).
  Live points travel separately. Only completed strokes enter the upload queue.
- **Browser timeouts.** `POST /api/sync` gets 15 seconds and a snapshot request gets 120.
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

With no previously synced rows, a browser first requests `folder`, `notebook`,
`card` and `cardstate` (`PRIORITY_KINDS`). It then repeats the scan from zero
through the same `upto` for all kinds. Both passes can omit deleted strokes,
text boxes and images. Pending local edits alone don't disqualify a fresh store.

## Recovery: room generations

![A cursor from room A is invalid in room B. Restart at zero and replay local rows with their original stamps, excluding presence.](figures/generation-reset.svg)

A cursor belongs to one **[[generation]]**, a random id in `room_meta`.
Recreating or restoring a room can invalidate it. A mismatch or invalid cursor
returns `reset` with a page starting at zero.

Cancel stale snapshot progress, replace the cursor and mark all local entities
except presence dirty. Replay with original stamps to recover acknowledged
rows missing from the backup while retaining newer versions on either side.
Never clear local storage as a first repair.

Restoring the room's own files can preserve the generation. Two checks detect this.

- A same-generation cursor beyond the newest `seq` triggers a new generation.
  Every peer resets on its next exchange, even if the head has since passed its cursor.
- Sync replies, socket `rows` and completed snapshots pair each cursor with a
  **[[mark]]**, the write's id and stamp at that `seq`. Clients store it as
  `cursorMark` and return it with `since`. A different write there or the same
  write at another `seq` triggers a reset. A later rewrite with a newer stamp
  passes. Older clients omit the mark and retain the previous behaviour.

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

The notebook shows **Local** when the iPad and Mac have a working direct link.
**Server** means the live connection goes through the server. Tap or click
the label to see which previews are enabled and change the connection.
The label describes the route for live updates. Saved edits and chat always
use the server. A successful save alone does not establish a live connection.

**Notebook connection** is also in **Settings → Performance** on Mac and
**Settings → Sync** on iPad. Each device remembers its choice. **Automatic**
is the default. For a local link, choose it on both devices, open both native
apps on the same network, sign in to the same account and allow Local Network
access. **Server only** on either device turns off the direct link. A browser
tab always uses the server.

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
  failure. Originals you chose to keep on the Mac stay there.
- Saved strokes, deletes, settings, chat and jobs keep their usual routes.
  A preview cannot acknowledge an edit or advance a cursor.

See `NearbyLink.swift` and `NearbyPDF.swift` in PadData, `worker/src/nearby.ts`
and `ios/PadSync/Notebook/PreviewThrottle.swift`.

## Live frames

![Direct points 0 to 3 and relayed points 2 to 5 overlap. The Mac uses offsets to keep one copy of each point.](figures/frame-overlap.svg)

A [[frame]] travels directly or through the room without storage while completed
strokes wait for the send delay.

**Live ink** (`src/lib/live-ink.ts`, iOS `LiveInk.swift`). Every `liveInkMs`,
the iPad sends new points over the cloud route. The browser replays point
timestamps with a short delay to smooth jitter (`src/lib/follow-smooth.ts`).
The saved stroke reuses `strokeId`. `InkController.ackPainted` removes its
preview when the row paints. Inactive previews expire after interrupted strokes.
The native Mac deduplicates both routes by point offset and swaps in saved
ink when the page data is ready.

**Scroll follow** (`src/lib/live-view.ts`). A positive `followMs` sets the cloud
interval. Web playback buffers two intervals, clamped to 60–300 ms. The native
Mac applies direct updates on the next display tick. With live following, the
iPad saves [[presence]] after scrolling stops instead of every 800 ms.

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

**Open this page on the iPad**, in the Mac's ⌘K, writes `ipadopen-<device>` with the notebook, page and
position. Its device kind is `open`, so following and *Continue* ignore it. The iPad opens the newest request
once, as soon as that notebook has synced, and remembers its time so it never opens twice. A request
older than five minutes is ignored, so an iPad you pick up later stays on its page. See
`ios/Packages/PadModel/Sources/PadModel/OpenRequest.swift`.

`emitRemoteActivity` in `src/lib/sync.ts` reports another device's strokes,
images, text boxes and sections through `src/lib/activity.ts` only when the stamp
falls in the last two minutes. Future timestamps and presence are excluded.
Local editors announce `source: "local"`.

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

To diagnose a slow update, enable the overlay on both devices, make one edit, then find the
receiving request that applied rows and look at the visibility and socket events before it. A
common finding is that the receiving device was considered hidden and was on its slow poll.

"Received edit age" uses the sender's clock, so clock differences can make it wrong or even
negative. It is a hint, not a measurement of end-to-end delay.

## The Swift port

![The app sends version 7, edits the row to version 8, then receives an acknowledgement for 7. Version 8 stays dirty.](figures/ack-race.svg)

Both native clients use PadData with their own sessions, transport and lifecycle
events. `AppDatabase.swift` can batch raw JSON bytes directly into requests.
Only a matching id and stamp clear a pending write.

`SyncEngine.swift` shares the 100-entity and 500-event limits, `more` paging,
newest-stamp rule, `/api/sync-config` backoff, 3-second open-stroke wait and
snapshot threshold. `SyncSocket.swift` maintains the room connection.

iOS syncs on foregrounding, reconnection and sign-in, then sends once more
on backgrounding. It sends the Keychain session as `Authorization: Session-Token …`
and stops all traffic on sign-out or revocation. See [The Worker](#md-the-worker).

## The rules sync must never break

Review each sync change against these four invariants.
1. **No silent data loss.** Never show something as saved, or remove a shared PDF from the inbox,
   or acknowledge an upload, before the durable store (Dexie, GRDB or the room) has committed it.
2. **Tombstones and clocks only move forward.** Deletes travel as `deleted = 1` with fresh stamps.
   Never bring a deleted row back by accident, and never drop a conflict winner while paging.
3. **Offline work survives.** Local edits on the web and the iPad survive the app being killed and
   relaunched, and merge cleanly when the network returns.
4. **Cost grows with what changed, not with what exists.** No query in the room that reads every
   row, no live query on the device that scans a whole table on every stroke, no mounting hundreds of
   pages at once.
