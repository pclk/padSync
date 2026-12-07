# Testing and operations

How to run padSync locally, how it is tested, how to measure it, and how it ships.

## Everyday commands

```bash
npm install
npm run dev          # http://localhost:3000: the web app alone, "Local only" (no server)
npm run build        # the static files to out/, plus the service worker's file list
npm test             # vitest: the app's logic, the bridge with fake AI tools, the Worker's API in-process
npm run typecheck    # the app, the bridge, the Worker and the Worker's tests
npm run lint
cd worker && npm ci && npm run dev   # the whole app on a local Worker, serving the last build
```

`npm run dev` is enough for work on screens that don't need the server; open it from the iPad using
the Mac's local network address. Anything involving sign-in, sync, the chat or the bridge needs the
local Worker.

One rule from `AGENTS.md` is worth repeating: **anything that crosses devices** (following, the side panel keeping up with the iPad, chat
hand-off, synced settings) must be checked with two signed-in devices against a local Worker.
[[guest-mode]] syncs nothing, so it can't show these bugs.

## The test suites

| Suite | Command | What it covers |
| --- | --- | --- |
| **Unit and integration** | `npm test` | About 190 [[vitest]] files in `tests/`: sync, the store, cards, the chat, bundles, the pipeline, the bridge end to end (with fake `claude` and `codex` programs that print recorded output), and the Worker's API (`worker-*.test.ts`), run in-process on Node's built-in SQLite. |
| **Pencil regression** | `npm run test:pencil` | Replays recorded and synthetic Pencil input through the real ink engine and compares the result with stored [[baseline]]s. |
| **iOS unit tests** | `xcodebuild test -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' CODE_SIGNING_ALLOWED=NO` | The store, the stroke codec, ink merging, the sync engine, PencilKit widths, accessibility labels. Use any installed iPad simulator. |
| **Mac app unit tests** | `xcodebuild test -project mac/PadSyncMac.xcodeproj -scheme PadSyncMac -destination 'platform=macOS'` | Links and Handoff, the bridge's status and location, notices from the page, download names (`mac/PadSyncMacTests`). |
| **Renderer freshness** | `npm run check:ios-renderer` | The committed iOS renderer bundle matches the web source. |
| **Content fidelity** | in `npm test` | A corpus (`tests/fixtures/corpus`) with a scoring rubric: import and export quality across formats. |
| **Two-device** | `npm run check:devices` | Real sync between two signed-in browsers (below). |
| **Native harness** | `npm run check:native-harness`, `check:native-recovery`, `check:native-web` | The real iOS app in a simulator beside a Mac browser (below). |
| **Mac app** | `npm run check:mac-app` | The real Mac app beside a touch "iPad" browser (below). |

## Two-device checks

Following, live ink, chat hand-off and settings that sync only break when real sync is involved, so
they are checked with **two signed-in browsers against a local Worker** (`scripts/two-device/`,
driven by [[playwright]]). A desktop "Mac" page and a touch "iPad" page run the web editor, which
writes the same presence, chat and dialogue rows as the native app.

Once:

```bash
# worker/.dev.vars, with test secrets only (it's gitignored; never the real ones):
SYNC_SECRET="local-sync-secret-for-testing-only"
SESSION_SECRET="local-session-secret-for-testing-only"
GITHUB_CLIENT_SECRET="unused"
# and a Chromium:
npx playwright install chromium
```

Each time:

```bash
npm run build
npm run serve:devices     # a local Worker, Durable Object and R2 on http://localhost:8787; restart after rebuilding
npm run check:devices     # in another terminal
```

`serve:devices` keeps everything local, under `worker/.cloudflare`. Don't use plain `vite dev`: it
drops WebSocket upgrades, so sync quietly falls back to polling and live features can't be tested. A
second checkout can run its own with `PORT=8797`.

`check:devices` runs, in turn: `check.mjs` (following, the side panel, settings that stick),
`live.mjs` (how soon live following starts, stalled frames), `ink.mjs` (strokes drawn and erased on
the iPad reach the Mac, no live copy left floating), `subagents.mjs` (sub-agent cards on both
devices, a stop on the iPad reaching the bridge, background answers coming back), the card checks
(`cards.mjs`, `cards-phone.mjs`, `cards-phone-deck.mjs`), `course-offline.mjs`, `citations.mjs`,
`resume.mjs`, `capture.mjs` and `problem-sheet.mjs`. Each prints ✓ or ✗; the exit code is non-zero if
any fails. `SHOTS=<dir>` keeps screenshots, `HEADED=1` shows the browsers.

Both devices get fresh browser profiles each run, because a kept profile keeps padSync's
[[service-worker]], which serves the build it installed until every tab closes. Checks that change
the room's sync settings put them back when they end, and checks that play the bridge claim only
their own jobs.

To write more, `scripts/two-device/devices.mjs` gives `devices()` (the two signed-in pages),
`importFile`, `until`, `sectionOnScreen` and `setSyncConfig`. Drive one device and assert on the
other.

## The native harness

`npm run check:native-harness` runs the **real iOS app** in an iPad simulator (its SQLite store,
PencilKit canvases, sync engine and socket) beside a signed-in Mac Chromium, against a local Worker
with a room of its own. Each device reaches the Worker through its own fault proxy
(`fault-proxy.mjs`), which can go offline, drop the socket or fail the next matching request, and
logs every request and socket frame. The app is driven through `ios/PadSync/Debug/TestControlServer.swift`,
a JSON control server that exists only in Debug builds launched with `-testControlPort`: it reports
the store and what a canvas draws, and performs actions through the app's own code paths (draw,
erase, lasso move, undo, scroll, background, sign out and in, injected failures). `compare.mjs`
compares the three stores (the iPad's SQLite, the Mac's IndexedDB, the room) row by row and names the
first mismatch.

The scenarios:

- `ft001-native-mac-harness.mjs`: a stroke from the iPad recoloured, resized and moved on the Mac; a
  Mac stroke erased on the iPad; cold reopens of both.
- `ft002-concurrent-lasso-undo.mjs`: a lasso move undone on the iPad while the Mac draws on the same
  page, before and while the iPad is offline.
- `ft003-offline-rollback-lifecycle.mjs`: 106 strokes and a setting made offline through
  backgrounding, termination and relaunch; a dropped socket; the room restored to an earlier copy
  behind both devices; sign-out with the socket open.
- `ft004-fault-injection.mjs`: failed saves on both sides, the native store failing to open, a failed
  PDF upload part, an oversized row; each retried and stored exactly once.
- `ft014-history-restore.mjs` and `ft037-layers.mjs` (`check:native-recovery`): page history and
  handwriting layers across both devices.

`npm run check:native-web` is the lighter version: the iOS unit test `NativeWebSyncTests` (which only
runs when this script passes it a local Worker's address and a session) draws a real PencilKit stroke
through `StrokeCodec`, `SyncEngine` and the socket, erases it, and the Mac must see both.

Some things need a physical iPad and are checked by hand: drawing, locking for 30 seconds and
unlocking; drawing in Airplane Mode and reconnecting; and switching networks while drawing. Every
stroke must reach the Mac without reopening the notebook. Record the date, iPad model, iPadOS version
and result.

## The Mac app check

`npm run check:mac-app` (`scripts/two-device/mac-app.mjs`) runs the **real Mac app**, a Debug build
from `mac/` (built if missing), signed in to the local Worker with a store of its own, beside a touch
"iPad" browser. It drives the app through its control server
(`mac/PadSyncMac/Debug/TestControlServer.swift`, Debug builds launched with `-testControlPort`),
and plays the bridge with a device token, as `subagents.mjs` does. It checks that:

1. the app opens the notebook in the web editor, signed in, and nothing of the iPad app switches on;
2. Minimize parks the window, and the page is told it's covered and not focused;
3. after the window has been parked for `PARK_MS` (ten minutes by default, past the point where
   WebKit throttles a hidden page hard), the iPad's stroke reaches the app within seconds;
4. a reply streams into the parked window, and its end asks for a notification;
5. a card proposed elsewhere sets the Dock badge and asks for a notification that opens the approval
   queue;
6. the Dock icon brings the window back, shown;
7. `padsync://cards` and `padsync://notebook/<id>?section=<id>` open where they say.

The app's window appears on the Mac while it runs, so it isn't part of CI; run it after changing
`mac/`, `src/lib/mac-app.ts` or anything `pageAwake()` gates.

## Pencil fixtures, latency and profiling

### Turning a recording into a regression test

1. Open `/pencil-lab` (Settings → Troubleshooting) on the iPad, label what you'll write, **Record**,
   write, **Stop**. The report should say the replay matches the capture.
2. **Save file**, copy it to the Mac, and put it in `tests/fixtures/pencil/` with a descriptive name.
3. Run `PENCIL_UPDATE_BASELINES=1 npm run test:pencil` and commit both the recording and the new
   baseline.

When you change how writing works (filters, pen defaults, the controller), run
`npm run test:pencil` and read the differences it prints, such as
`strokes[3].processed.endGap: 0 → 1.8`. Decide whether that's better; if so, update the baselines in
the same commit and say why. Other switches: `PENCIL_RECORDINGS=<files>` replays your own captures
without baselines; `PENCIL_REPORT_DIR=<dir>` writes full reports with SVG outlines;
`PENCIL_WRITE_FIXTURES=1` regenerates the synthetic fixtures. From a test,
`runReplay(rec, { pen: { … } })` tries pen settings without editing code.

The fixtures include synthetic recordings (generated Pencil-like input: 240 Hz samples coalesced
into 60 Hz moves, pressure ramps, tilt drift, edge cases such as cancels and bounces) and real ones
from an iPad: 66 strokes of handwriting and 217 strokes of maths working. Synthetic recordings check
the mechanics; only real recordings show writing quality.

**Gesture fixtures** add an expected outcome (writing, pressure, tilt, palm rest, eraser near miss,
eraser hit, cancelled) that `tests/pencil-outcomes.test.ts` checks; device fixtures must be signed
off by name. Native outcomes are recorded by launching the Debug app with
`-recordPencilOutcome <gesture> -openNotebook <id>` and copied from the app's
`Documents/pencil-outcomes/`.

### Measuring touch-to-ink latency

A web page can't measure the time from the Pencil touching the glass to ink appearing; that needs a
camera. With Low Power Mode off, zoom at 100%, and a camera recording at 240 frames per second or
more that sees the Pencil tip and the screen's top-left corner: launch the app with
`-latencyRun -openNotebook <id>` (or tick *Latency run* in the Pencil lab), write at least 20 short
strokes (a black square flashes in the corner on each frame the app drew for), then read each
stroke's contact and first-ink frames off the video with `scripts/pencil-latency.mjs` (`frames`,
then `analyze`). `compare` refuses runs on different hardware, mode, zoom or refresh rate.

### Workload profiles

`node scripts/profile-ipad.mjs run` profiles five workloads (a long notebook, a tall PDF, catching
up sync, the handwriting index, sustained writing) in a simulator, or with `--device <id> --app
<path>` on an attached iPad (`--trace` adds an Instruments trace; `--seconds 1500` for a long
unplugged run to see heat and battery). `compare <baseline> <candidate>` fails a run that is slower,
heavier or didn't finish.

## Measuring in the running app

- **The sync debug overlay** (Settings → Troubleshooting): per-request timing and averages. See
  [Sync](#md-sync).
- **The latency report** (a chat's menu → *Copy latency report*): where each turn's time went, and
  for spoken turns the steps from you stopping to the AI's voice. See
  [Chat, sub-agents and voice](#md-chat-sub-agents-and-voice).
- **Settings → Performance**: the sync timing presets with an estimate of their monthly Cloudflare
  cost.

## Staging checks

`scripts/staging-check.mjs` checks a deployed padSync against real services, and says for every check
whether it contacted a live service or a fixture. Fixtures (an expired Canvas token, expired Panopto
cookies, a provider down) always run and need no network:

```bash
node scripts/staging-check.mjs --fixtures-only
```

For the live checks, set up once:

1. **A staging Worker and R2 bucket**, separate from production: deploy `worker/` under another name
   with its own Durable Object namespace, bucket, secrets and GitHub OAuth app, with
   `ALLOWED_GITHUB_LOGIN` set to a test account. Never point it at production's bucket or room.
2. **A session for the test login**: sign in on the staging site and copy the `padsync_session`
   cookie (it lasts a year). Keep it in a gitignored file or your shell's secrets.
3. **Course material** you may read: a Canvas token, course id and one file name in it; a Panopto
   folder address you can see, signed in in a browser, and one recording title in it.

Then:

```bash
PADSYNC_STAGING_URL=https://padsync-staging.example.workers.dev \
PADSYNC_STAGING_SESSION="$(cat ~/.padsync-staging-session)" \
CANVAS_BASE=https://canvas.example.edu CANVAS_TOKEN=… CANVAS_COURSE=12345 CANVAS_EXPECT="Lecture 1.pdf" \
PANOPTO_FOLDER_URL="…" PANOPTO_BROWSER=chrome PANOPTO_EXPECT="Lecture 1" \
node scripts/staging-check.mjs --report staging-report.json
```

The live checks: the session is accepted; signing out clears the cookie and a request without one
gets 401; a PDF uploaded through `/api/pdfs` reads back with the same fingerprint (then removed); and
Canvas and Panopto find the named items. Tokens and cookies are printed masked.

## Accessibility review

The automated part is `node scripts/two-device/a11y-workflow.mjs` (accessible names, keyboard tool
switching and tab order, dialog focus) and `NativeAccessibilityTests` (every control in the native
editor has a name). The human part is a checklist in `docs/accessibility-review-checklist.md`: four
study tasks done with VoiceOver, the keyboard, the Pencil and the phone remote, each recorded in a
fixed format.

## CI and deploy

- **CI** (`.github/workflows/ci.yml`) runs on pull requests, on pushes to `main` that touch the iOS
  or Mac apps, and before every deploy. It has four jobs, each run only when its part of the tree
  changed: **check** (typecheck, tests, lint, renderer freshness, the static build), **devices** (the
  two-device checks against a local Worker, test secrets only), **ios** (the native tests on a
  simulator) and **mac** (the Mac app's unit tests). No repository secrets are used, so pull requests from forks run as is.
- **Deploy** (`.github/workflows/deploy.yml`): every push to `main` runs CI, builds `out/`, and deploys
  the Worker with `npx cf deploy` (using the `CLOUDFLARE_API_TOKEN` repository secret). A failing
  check stops the deploy. iOS- and Mac-only pushes don't deploy.
- **Ordering matters for new data.** The Worker must accept a new entity kind or job feature before
  any client sends it, because an upload containing an unknown kind is rejected whole. Merging to
  `main` deploys the Worker together with the web app, so they ship together. The iPad app needs a
  rebuild to keep a new kind in its native store; until then its web screens keep their own copy.
- **The iPad app** is installed from Xcode (see [The iOS app](#md-the-ios-app)), and so is the
  **Mac app** (`mac/README.md`). The Mac app shows the deployed web app, so most changes reach it
  with a deploy and a reload; only changes under `mac/` need a rebuild.

## The implementation sequence: how work is planned

`docs/implementation-sequence/` holds 46 numbered, self-contained work orders covering 112 issues
(`project-issues.csv`, `PS-001` to `PS-112`) and 46 features (`features.csv`, `FT-001` to `FT-046`):

- **Steps 01 to 29** cleared the issue backlog: test harnesses and CI first, then data-loss and
  routing bugs, the sync core, ink, PDFs and storage, native rendering, export, the pipeline and
  jobs, the chat, cards, navigation and documentation.
- **Steps 30 to 44** added the approved features, verification harnesses first.
- **Steps 45 and 46** are optional candidates, done only after explicit approval.

Each step lists its issue and feature ids, a verification gate (the exact commands to run), and a
**Handoff** checklist. An item is ticked only after recording the outcome, the changed files, the
exact commands and their results beneath it. Checks that need a physical device or real credentials
are recorded as pending and left unticked, so the next session knows what remains. When a step and a
CSV row disagree, the CSV row wins.
