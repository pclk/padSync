# Two-device checks

Following, live ink, chat hand-off and synced settings need two signed-in
clients in the same room. Guest mode keeps data local. Start with the web
suite to exercise the protocol in a desktop and a touch browser. Use the
[Mac app](#the-mac-app) or [native iPad harness](#the-three-store-harness-native-ipad--mac)
to check the native client on that side.

## Run

From the repository root, install both sets of dependencies with `npm ci`
and `npm ci --prefix worker`. Create `worker/.dev.vars` for local testing
if needed. Keep it out of Git. The session secret must match the one the
runner uses in `devices.mjs`.

```dotenv
SYNC_SECRET="local-sync-secret-for-testing-only"
SESSION_SECRET="local-session-secret-for-testing-only"
GITHUB_CLIENT_SECRET="unused"
```

Install a browser with `npx playwright install chromium` or set `CHROME` to
an existing executable. The harness also checks `PLAYWRIGHT_BROWSERS_PATH`.

In one terminal, run

```bash
npm run build
npm run serve:devices
```

`serve.mjs` runs the Worker directly in Miniflare (`workerd`) with a content-hashed
rolldown bundle cache (`~/.padsync/build-cache/worker-bundle`), local Durable Object and
R2 storage under `worker/.cloudflare`, and static assets from `out/` at
http://localhost:8787 (with `TEST_MULTI_ROOM=1` so parallel scenarios isolate themselves in
`test-*` rooms). Plain Vite development can drop socket upgrades and hide live failures
behind HTTP polling. Restart the server after rebuilding. For a second checkout, set
`PORT=8797` on the server and `BASE=http://localhost:8797` on the tests.

In another terminal, run the scenario that covers your change, for example
`npm run check:devices -- ink`. Without a name `suite.mjs` runs every scenario in
parallel (default `PADSYNC_E2E_CONCURRENCY=4`, `PADSYNC_E2E_SW_CONCURRENCY=2`) in one
Chromium process, giving each scenario its own isolated `test-*` room and fresh cookies,
storage and service workers. Multiple names run in parallel:
`npm run check:devices -- check ink`. Set `SHOTS=<dir>` to save screenshots or `HEADED=1`
to show the browsers.

| Scenario names in `suite.mjs` | Coverage |
| --- | --- |
| `check`, `live`, `ink` | Following, side panel, synced settings, scroll frames and live erases. Adjust timing bounds with `FOLLOW_MS` and `LIVE_INK_MS`. |
| `subagents` | Model cards, stops and background replies using a test bridge token |
| `cards`, `cards-phone`, `cards-phone-deck` | Approval and edits, remote gestures, offline review, undo and deck selection |
| `course-offline`, `citations`, `resume` | Offline course material, links to sources and resuming a session |
| `course-refresh` | Revise a Lesson while the touch browser writes and erases offline. Check late ink in the orphan tray and restore the original pads in a different order. |
| `capture`, `problem-sheet`, `study-questions` | Captures, practice sheets and questions added to an Overview without moving the next line |
| `handwriting` | Correcting a pending reading on one client and withdrawing the decision on the other before rendering |

Run `node scripts/two-device/pipeline-workspace.mjs` separately against
the running Worker for live drafts and publication, or let the verifier
start a private Worker with
`node .claude/skills/verify/scripts/verify.mjs --run --only dev:pipeline-workspace`.

## Direct iPad connection

On macOS, run `node .claude/skills/verify/scripts/verify.mjs --run --only nearby`.
Two signed-in PadData clients pair through a private Worker, then use a real
Bonjour and TLS connection on the same Mac. The test sends 240 previews paced
at 120 Hz, transfers a shared PDF, checks the relay when a third client joins,
disconnects, reconnects and signs out. This exercises the transport. Measuring
Pencil-to-display latency still requires a physical iPad and Mac.

## Sharing the Mac across worktrees

All worktrees of a Mac account share one queue (`scripts/host-lock.mjs`). It has a lane for each kind
of heavy work, with a fixed number of slots.

| Lane | Slots | What runs in it |
| --- | --- | --- |
| `simulator` | 1 | Native checks, the simulator profiler, ink reproductions, native screenshot tours |
| `browser-checks` | 3 | Browser batches run by the verifier or `check:devices` |
| `apple-build` | 3 | Everything through `scripts/apple-build.sh` |
| `vitest` | 3 | The verifier's unit tests |
| `quick` | 4 | The verifier's typecheck, lint and web build |

A lane's first job starts at once. Another starts only if the Mac would stay under 80% CPU, with a
quarter of its memory and 15 GB of disk free, and extra jobs start at least 15 seconds apart. The run
prints what it is waiting for. One simulator already takes most of the Mac while it boots and tests, so
that lane has a single slot.

To change the limits for every worktree at once, write `~/.padsync/limits.json`, for example
`{"apple-build": 2, "cpu": 70}`. The keys are the lane names, `cpu` and `memory` (percent) and `disk`
(GB). It applies to jobs that start afterwards. Set `PADSYNC_ALONE=1` on a benchmark to give it every
slot of its lane.

A verifier run with both kinds of device check turns its iPad off and does its browser checks in the
simulator slot. Two builds in one folder take turns, and so do checks that show the Mac app, because one
window would cover the other. Browser batches against the same Worker take turns too.
Native checks use a dedicated **padSync verification** iPad. A tour takes its iPad shots
before switching to a dedicated iPhone. It shuts down each managed device after use.
Each harness scenario installs a fresh app and gets its own Worker room.
The suite shuts down the iPad after the last scenario and retains the device for the
next run. A crash releases the file lock automatically. Leave the files under `~/.padsync`
in place while other checks are running.

A checkout without `scripts/host-lock.mjs` can still clone and boot its own iPad.
A version that invokes `lockf 3` can consume a CPU core while it waits. One without
`browserLane` holds the first slot of both device lanes for every batch. Update any of them before running checks. To benchmark an old revision unchanged,
run the current main checkout's wrapper from the old working directory. For example,

```bash
main=$(dirname "$(git rev-parse --path-format=absolute --git-common-dir)")
node "$main/scripts/two-device/sim-suite.mjs" -- node scripts/two-device/ft001-native-mac-harness.mjs
```

The wrapper passes the managed simulator ID into the command. Use it for a single
harness or a sequential benchmark that honors `SIMULATOR_ID`. Run the verifier
directly from an updated checkout. A new native run waits for live legacy clones
it sees at startup. An unwrapped older script started later cannot see the lock.

Only set `SIMULATOR_ID` to a disposable test device. The harness can uninstall padSync there.
The pool leaves the selected device running. Use `scripts/apple-build.sh` in place of
`xcodebuild` in automation and `scripts/apple-build.sh swift-test` for Swift package tests.
Both take a slot in the `apple-build` lane (with `-jobs 4`, shared `~/.padsync/spm-cache`,
and CAS caching) while `swift test --skip-build` and non-`PadSyncMac` `xcodebuild test-without-building`
run unlocked (`PadSyncMac` test runs still take the `mac-window` lock). `sim-suite.mjs` keeps one
warm harness across `harness`, `recovery`, and `artifacts` (`artifacts` + `sheet-links`). Perf
microbenchmarks run only with `PADSYNC_RUN_BENCHMARKS=1`.

## Native to web sync

`npm run check:native-web` (`native-web.mjs`, macOS with Xcode and an iPad simulator) checks the
native app's own sync against the web's: the Mac browser imports a notebook, then the iOS unit
test `NativeWebSyncTests` (opt-in: it runs only with the `PADSYNC_TEST_*` variables this script
passes, so `xcodebuild test` stays offline) pulls it into a SQLite store of its own, draws a real
PencilKit stroke through `StrokeCodec`, `SyncEngine` and the sync socket, and erases it; the Mac must
get the same entity id live, then deleted. Debug builds take the local Worker's address and a session
from those variables (`ios/PadSync/Server.swift`); release builds can't. `SIMULATOR_ID` picks the
simulator.

## The Mac app

For concurrent worktrees use `node .claude/skills/verify/scripts/verify.mjs --run --only mac-app`.
It includes the web build and private Worker. Leave `BASE`, `CONTROL_PORT` and `MAC_APP` unset.
Use the ship script for Release installs. It serializes replacement of the installed bundle while
other worktrees can keep building and testing. An unexpected Debug exit prints its PID, signal or
exit code, and control port. Check for an older installer if the signal was SIGTERM.

`npm run check:mac-app` (`mac-app.mjs`, macOS with Xcode) runs the real Mac app (a Debug build from
`mac/`, rebuilt incrementally with `xcodegen` and `xcodebuild`; `MAC_APP` to use another)
signed in to the local Worker with a store of its own, beside a touch "iPad" browser. The same process checks native sync, navigation and the Dock badge before WebKit starts,
switches to web mode, exports and reads back a PDF, parks the window and checks that the iPad's stroke and a streaming
reply still reach it at once, that notifications and the Dock badge are asked for, that the Dock icon
brings the window back, and that padsync:// links open. The app is driven through its control
server (`-testControlPort`, `CONTROL_PORT` to change). Its window appears once. The default run is silent and starts testing as soon as the window parks.
Only when requested, use `npm run check:mac-app -- --soak` to wait ten minutes for WebKit throttling, or set
`PARK_MS` for a custom delay. Use `-- --audio` only for requested audible probes.
The old `mac-native-shell.mjs` command runs this same suite with a private Worker when BASE is unset.

## The three-store harness (native iPad + Mac)

`native-harness.mjs` runs the real native app in an iPad simulator (its SQLite store, PencilKit
canvases, `SyncEngine` and socket) beside a signed-in Mac Chromium, against a local Worker with a
room of its own (a fresh state directory, `PADSYNC_STATE_DIR` in `worker/vite.config.ts`, removed at
the end; it runs beside `serve:devices` without touching that room). Each device reaches the Worker
through its own fault proxy (`fault-proxy.mjs`: offline, drop the socket, fail the next matching
request; every request and socket frame logged). The Debug app is driven through
`ios/PadSync/Debug/TestControlServer.swift`, a JSON control server on 127.0.0.1 that starts only
with `-testControlPort` (Debug builds only): store state, what a canvas draws, and actions through
the app's own paths (draw, erase, lasso move, undo, scroll, background, sign out/in, injected save
or open failures). The Mac's lasso edits use a hook the editor exposes only when the browser's
`padsync.testHooks` is "1" (`NotebookEditor.tsx`). `compare.mjs` compares the three stores row by
row and names the first mismatch (`tests/three-store-compare.test.ts`).

`npm run build` first, then (each builds the Debug app, `APP=<path to PadSync.app>` skips that;
`SIMULATOR_ID` picks the simulator; `KEEP=1` keeps the room and profiles):

`npm run check:native-harness` runs all four:

- `node scripts/two-device/ft001-native-mac-harness.mjs`: a notebook and stroke from the
  iPad recoloured, resized and moved on the Mac; a Mac stroke erased on the iPad; cold reopens of
  both; the iPad's canvas draws the Mac's colour and geometry.
- `node scripts/two-device/ft002-concurrent-lasso-undo.mjs`: a lasso move undone on the iPad with
  the section it came from unmounted, while the Mac draws in that section (before, and while the
  iPad is offline).
- `node scripts/two-device/ft003-offline-rollback-lifecycle.mjs`: 106 strokes and a setting offline
  through background, terminate and relaunch; a dropped socket; the room restored to an earlier copy
  behind both devices; sign-out with the socket open. Writes a trace of every request and frame.
- `node scripts/two-device/ft004-fault-injection.mjs`: failed native and web ink saves, the native
  store failing to open, a PDF upload's part failing, an oversized row; each retried and counted
  exactly once in the three stores after cold reopens.
- `node scripts/two-device/ft014-history-restore.mjs` (in `npm run check:native-recovery`): page
  history — a stroke erased on the iPad restored by the iPad, one erased on the Mac restored through
  the Mac's Page history dialog; later strokes untouched, the three stores agreeing after cold reopens.
- `node scripts/two-device/ft037-layers.mjs` (in `npm run check:native-recovery`): handwriting
  layers — a new attempt hides the first, the eraser on Attempt 2 leaves Attempt 1's ink under it,
  the Mac adds Corrections through its layer control, the iPad overlays them faintly; every stroke on
  its layer in all three stores, and the iPad's view kept, after cold reopens.

`node scripts/two-device/ink-tiles.mjs` opens 210 pages and fails if any shows a blank square where
there is handwriting (PencilKit's tile race, `InkTiles.swift`), including when zoomed mid-draw.

### On a physical iPad (can't be simulated)

With the app signed in on a real iPad and the Mac's web app open on the same notebook:

1. Lock: draw three strokes, lock the iPad for 30+ seconds, unlock. Draw one more. Within a few
   seconds all four are on the Mac; the sync badge shows synced.
2. Lock offline: draw, turn on Airplane Mode, draw two more, lock 30+ s, unlock, turn Airplane Mode
   off. All strokes reach the Mac without reopening the notebook.
3. Network handoff: on Wi-Fi with the notebook open, switch the iPad to a phone's hotspot (Wi-Fi
   off) while drawing; keep drawing through the switch. Every stroke reaches the Mac, and a stroke
   drawn on the Mac after the switch reaches the iPad.

Record the date, iPad model, iPadOS version and pass/fail for each in the step's handoff.

The checks share the local room, so each keeps to its own: `live.mjs` and `ink.mjs` put the room's
sync config back when they end (passed, failed or interrupted), and the card and sub-agent checks
claim only their own run's job (`notebookId` on `/api/bridge/claim`), leaving older ones queued.

Both devices get fresh profiles each run: a kept profile keeps padSync's service worker, which
serves the build it installed until every tab closes.

## Writing more

`devices.mjs` gives `devices()` (the two pages, signed in), `importFile`, `until`,
`sectionOnScreen` and `setSyncConfig(patch)` (returns the `restore()` to run in `finally`). It reads
`BASE` once, when it loads, so a script that starts its own Worker passes the address instead:
`mac({ base })`, `ipad({ base })` and `importFile(page, file, base)`. Pure
helpers live in `lib.mjs`, tested by `tests/two-device-harness.test.ts`. Drive the iPad page as the iPad (scroll it, prompt from it) and assert on the
Mac page, or the other way round. The native app is covered by the three-store harness above (not the Pencil hardware itself), and the Mac bridge (AI replies, lecture playback) needs a real bridge.

## From Process to the first page

`node scripts/two-device/with-worker.mjs -- node scripts/two-device/first-page.mjs` prints when each
stage of a course run starts and ends, from pressing **Process** on the Mac to text you can read on
the iPad. It takes about a minute and runs the real web app, a private Worker and the real bridge
process on a course it makes up: six slides and a 100-page textbook. Build first
(`npm run build`). `KEEP=1` keeps the bridge's log and work folder.

The model is a stand-in that answers after a fixed wait, about a thirtieth of what real weeks took, so
compare two versions of the code with it and don't quote its seconds as a run's length. Reading,
cutting pictures, uploading and syncing are real, but on one machine without internet delay. The iPad
is a touch browser that opens the page as soon as it arrives, not the native app. It fails if a page
sent early differs from the one in the result. It isn't one of the suite's scenarios.

## Native dialogue benchmark

Run `npm run bench:dialogue` on an Apple silicon Mac with Xcode, XcodeGen, the local Worker
dependencies and test secrets above. Run `scripts/prepare-mac-speech.sh` once to cache the models.
Use `DIALOGUE_ROUNDS=3 npm run bench:dialogue` for 18 turns in one session.

The runner generates six 48 kHz questions with the macOS Samantha voice. Two signed-in native
stores sync through a fresh local Worker. One acts as the iPad, creates a notebook, shares its
viewport and toggles dialogue. The Mac plays the input into its audio tap at normal speed, detects
silence, transcribes locally and submits the transcript with the rendered page. A scripted bridge
claims the job, checks its contents and streams a fixed sentence. The test requires muted Kokoro
playback to advance, a caption to arrive on the peer and the Mac to listen again before the next
question. It fails on the system voice fallback. No physical microphone or external AI is used.

The last successful report is `mac/build/dialogue-benchmark.json`. The first turn includes any
remaining model startup and chat creation. The median and maximum cover later turns. Timings use
the Mac's monotonic clock. Response time starts at the final input buffer above the speech threshold
and ends when the muted playback clock advances. It includes silence detection, transcription,
submission through bridge claim, scripted reply delivery and voice startup. Page rendering runs
alongside transcription. The Parakeet and Kokoro compute measurements are taken inside the
workers and are already included in transcription and voice startup respectively. The exact
match count ignores punctuation and letter case. Listening-again time includes speaking the answer.
These numbers exclude live model inference, internet latency and the physical speaker and
microphone. The per-turn transcripts let you check recognition errors. See `mac/build/dialogue-benchmark.log` for test failures.
