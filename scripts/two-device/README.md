# Two-device checks

padSync is used as an iPad (native app) beside a Mac (the web app). Following, the side panel keeping
up with the iPad, chat hand-off and settings that sync can only be checked with **two signed-in
devices syncing through a Worker**. Guest mode syncs nothing, and writing presence rows by hand
skips the sync that breaks. These scripts run a desktop "Mac" and a touch "iPad" (the web editor,
which writes the same presence, chat and dialogue rows as the native app) against a local Worker.

## Run

1. Once: `worker/.dev.vars` with test secrets (gitignored; never the real ones):

   ```
   SYNC_SECRET="local-sync-secret-for-testing-only"
   SESSION_SECRET="local-session-secret-for-testing-only"
   GITHUB_CLIENT_SECRET="unused"
   ```

   and a Chromium: `npx playwright install chromium` (or set `CHROME` to one). The harness finds
   Playwright's download on macOS (Apple Silicon or Intel) and Linux, `PLAYWRIGHT_BROWSERS_PATH`
   included.
2. `npm run build`, then `npm run serve:devices` (`scripts/two-device/serve.mjs`): the Worker with a
   local Durable Object and R2 under `worker/.cloudflare`, nothing remote, on http://localhost:8787.
   Not plain `vite dev`: Vite's server drops WebSocket upgrades, so the sync socket never opens and
   everything falls back to HTTP polling (no live frames, slow presence). Restart it after rebuilding.
   It proxies only to the workerd its own `vite preview` started, so two checkouts can each run one
   (`PORT=8797` for the second); Ctrl-C stops vite and workerd with it.
3. `npm run check:devices` runs all 13 scenarios in one Chromium process. Each device gets
   fresh cookies, storage and service workers. Use `npm run check:devices -- check ink` to run
   just those scenarios. The runner prints elapsed times and a rerun command on failure.

   Coverage includes `check.mjs` (following, the side panel, settings that stick) and
   `live.mjs` (live following: how soon it starts, stalled screen frames, "Sent to AI" while
   scrolling; it sets the room's Scroll follow to live 30 fps, `FOLLOW_MS` to change) and `ink.mjs`
   (strokes drawn and erased on the iPad: saved on the Mac, no live copy left floating, erases sent
   while the eraser is still down; Fast timings, `LIVE_INK_MS` to change) and `subagents.mjs` (a lead's
   sub-agent cards on both devices, a stop on the iPad reaching the Mac's bridge, background answers
   coming back as a turn; the bridge is played with a device token). The card check (`cards.mjs`) drives the Mac
   from a phone-sized touch profile: proposals skipped, gone back to and added, then applied; with the
   chat open, answers revealed and swiped Again (undone) and Good, checked in the review log; and
   a card excluded in the approval queue and undone. `cards-phone.mjs` is the phone on its own: full-screen review with
   no Mac open, all by gesture (tap, swipes, Again taken back, a hold for a change request), a reload with no network that keeps reviewing, the session
   summary, approving and a change request from the phone, the answers reaching the Mac, and a Mac
   showing Cards offered as the screen (or, with none, the remote leading back to the phone). Run it separately with `node scripts/two-device/cards.mjs`. Each check
   prints ✓ or ✗; the exit code is non-zero if any fails. `SHOTS=<dir>` keeps screenshots,
   `HEADED=1` shows the browsers. `study-questions.mjs` checks the Overview's *Your questions* (docs/course-generation-plan.md 2.2): a question added in the Mac's Study tab fills the slot on the iPad's page, in the hint's own height (the line after it doesn't move), and shows answered once ticked off.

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
Use `npm run check:mac-app -- --soak` to wait ten minutes for WebKit throttling, or set
`PARK_MS` for a custom delay. Add `--audio` for audible playback and latency comparisons.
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
`sectionOnScreen` and `setSyncConfig(patch)` (returns the `restore()` to run in `finally`). Pure
helpers live in `lib.mjs`, tested by `tests/two-device-harness.test.ts`. Drive the iPad page as the iPad (scroll it, prompt from it) and assert on the
Mac page, or the other way round. The native app is covered by the three-store harness above (not the Pencil hardware itself), and the Mac bridge (AI replies, lecture playback) needs a real bridge.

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
