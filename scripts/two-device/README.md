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
3. `npm run check:devices`: `check.mjs` (following, the side panel, settings that stick) and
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
   `HEADED=1` shows the browsers.

`npm run check:native-web` (`native-web.mjs`, macOS with Xcode and an iPad simulator) checks the
native app's own sync against the web's: the Mac browser imports a notebook, then the iOS unit
test `NativeWebSyncTests` (opt-in: it runs only with the `PADSYNC_TEST_*` variables this script
passes, so `xcodebuild test` stays offline) pulls it into a SQLite store of its own, draws a real
PencilKit stroke through `StrokeCodec`, `SyncEngine` and the sync socket, and erases it; the Mac must
get the same entity id live, then deleted. Debug builds take the local Worker's address and a session
from those variables (`ios/PadSync/Server.swift`); release builds can't. `SIMULATOR_ID` picks the
simulator.

The checks share the local room, so each keeps to its own: `live.mjs` and `ink.mjs` put the room's
sync config back when they end (passed, failed or interrupted), and the card and sub-agent checks
claim only their own run's job (`notebookId` on `/api/bridge/claim`), leaving older ones queued.

Both devices get fresh profiles each run: a kept profile keeps padSync's service worker, which
serves the build it installed until every tab closes.

## Writing more

`devices.mjs` gives `devices()` (the two pages, signed in), `importFile`, `until`,
`sectionOnScreen` and `setSyncConfig(patch)` (returns the `restore()` to run in `finally`). Pure
helpers live in `lib.mjs`, tested by `tests/two-device-harness.test.ts`. Drive the iPad page as the iPad (scroll it, prompt from it) and assert on the
Mac page, or the other way round. Not covered: the native app itself (Pencil, PencilKit, its own
sync client) and the Mac bridge (AI replies, lecture playback); use the iOS simulator and a real
bridge for those.
