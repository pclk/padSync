# Testing and operations

## Start from a clean checkout

Use Node 26.12 or later on the 26.x line to match deployment and the locked
Worker CLI. Install both lockfiles from the repository root, including for tests.

```bash
npm ci
npm ci --prefix worker
npm run dev
```

Open `http://localhost:3000/doc` to read the guide, or
`http://localhost:3000/?guest=1` to explore with local data. Use
`npm run dev -- --host` on a trusted network for a browser on another device.
[[Guest mode|guest-mode]] keeps data on that device. It cannot exercise sync,
following, hand-off or the remote AI queue.

For the API and built web assets, run `npm run build` and then
`npm run dev --prefix worker`. Rebuild after changing the frontend.
For socket tests use the two-device setup below.
For native builds install Xcode and [[XcodeGen|xcodegen]], then follow
`ios/README.md` or `mac/README.md`. The Mac bridge runs separately and
needs its own login and tools. See [The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs).

## Choose the checks

![Two browser profiles test web sync. Native harnesses cover Swift and PencilKit. The Mac app check covers the native window. Replay checks web ink.](figures/test-scope.svg)

```bash
node .claude/skills/verify/scripts/verify.mjs
node .claude/skills/verify/scripts/verify.mjs --run --quick
node .claude/skills/verify/scripts/verify.mjs --run
```

The first command lists checks for the changes since the merge base with
`origin/main`, including local edits and new files. Use the second while
iterating and the third before committing and shipping. Rules live in
`.claude/skills/verify/verify-rules.json`. The runner builds the site for
Worker checks and starts a private Worker. `--only` selects a specific
check even in a clean checkout. `--include` adds one to the selected set.

| Change | What to run and look for |
| --- | --- |
| Web, bridge or Worker logic | `npm test` runs [[Vitest|vitest]] with fake model programs, in-process Worker API tests using Node SQLite and the import/export corpus in `tests/fixtures/corpus/`. Run `npm run typecheck` and `npm run lint` too. |
| Browser routes, offline assets or this guide | `npm run build` writes the production site to `out/`. Check the manifest generator and guide assets with `npm test -- tests/offline-build.test.ts tests/developer-guide.test.ts`. |
| Web ink | `npm run test:pencil` compares recordings and synthetic input to stored [[baselines|baseline]]. |
| Shared TypeScript and Swift logic | Run `npm run check:golden`, `npm run check:ported` and the Swift tests below. Inspect differences before updating fixtures or the port manifest. |
| Printed page layout | `npm run check:ios-renderer` compares the checked-in bundle used by the Mac to the source. Regenerate with `npm run build:ios-renderer` and check placement on both devices. |
| iPad or iPhone | Use the verifier with `--run --only ios-unit`. It generates the project and targets an iPad Pro 13-inch (M5) simulator. Set `PADSYNC_IOS_SIMULATOR` to another installed simulator's UDID if needed. |
| Mac | Use `--run --only mac-unit` for Xcode tests and `--run --only mac-app` for the running app. |
| Cross-device behaviour | Run `npm run check:devices` against a local Worker, plus the relevant native harness for Swift code. Compare what the other device sees after a real edit. |

```bash
swift test --package-path ios/Packages/PadModel
swift test --package-path ios/Packages/PadData
```

For a deliberate change to shared behaviour, review the Swift counterpart,
run `npm run golden:update` for new expected outputs and inspect the diff.
`node scripts/check-ported.mjs --update` records the reviewed source versions.
Run the checks again. Updating the expected data alone can hide a regression.

## Two-device checks

The desktop and touch browser profiles in `scripts/two-device/` sign in to
the same local room through [[Playwright|playwright]]. They exercise the
web editor on both sides. Use the native harnesses below for PencilKit,
the Swift store or an actual Mac window.

Create the ignored file named `.dev.vars` inside `worker/` if missing.
Use local test values only. The test runner signs sessions locally.

```dotenv
SYNC_SECRET="local-sync-secret-for-testing-only"
SESSION_SECRET="local-session-secret-for-testing-only"
GITHUB_CLIENT_SECRET="unused"
```

Install Chromium with `npx playwright install chromium` or point `CHROME`
at an installed executable. In the first terminal run

```bash
npm run build
npm run serve:devices
```

Once the Worker answers at `http://localhost:8787`, run these in a second
terminal from the same checkout.

```bash
npm run check:devices
npm run check:devices -- check ink
```

The first runs the suite. The second illustrates a focused rerun. The server
keeps state under the ignored `.cloudflare` directory inside `worker/`.
Restart it after rebuilding. Plain Vite development can drop socket upgrades.
Polling can still deliver saved rows while live strokes never appear.

`scripts/two-device/suite.mjs` runs the scenarios in order, sharing a Chromium
process. Each gets fresh contexts so a [[service worker|service-worker]] from an earlier
build cannot affect the result. The runner stops at the first failure and
prints the rerun command. `SHOTS=<dir>` saves screenshots and `HEADED=1`
shows the browsers.

| Scenarios | What must travel between clients |
| --- | --- |
| `check`, `live`, `ink`, `resume` | Following, saved settings, live positions and strokes, edits after reconnecting |
| `subagents`, `citations` | Model requests, stops, replies and links to the quoted material |
| `cards`, `cards-phone`, `cards-phone-deck` | Proposals, grades and deck choices on desktop and phone |
| `course-offline`, `capture`, `problem-sheet`, `study-questions`, `handwriting` | Downloaded material, captures, problems, questions and corrections to recognised handwriting |

Live publication has its own check outside the suite. Run the verifier with
`--run --only dev:pipeline-workspace`. When adding a scenario, use
`devices()` in `scripts/two-device/devices.mjs` to drive a real action on one
client and assert on the other. See `scripts/two-device/README.md` for
configuration and failure diagnostics.

## The native harness

![The iPad simulator and Mac browser use separate fault proxies to reach one local Worker. The harness compares both client stores with the room.](figures/fault-proxies.svg)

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
from `mac/` (built incrementally), signed in to the local Worker with a store of its own, beside a touch
"iPad" browser. It drives the app through its control server
(`mac/PadSyncMac/Debug/TestControlServer.swift`, Debug builds launched with `-testControlPort`),
and plays the bridge with a device token, as `subagents.mjs` does. It checks that:

1. native sync and navigation work before WebKit starts, then the same window switches to web mode,
   round-trips a PDF through Quartz and PDFKit and opens the signed-in web editor;
2. Minimize parks the window, and the page is told it's covered and not focused;
3. while parked, the iPad's stroke reaches the app within seconds;
4. a reply streams into the parked window, and its end asks for a notification;
5. a card proposed elsewhere sets the Dock badge and asks for a notification that opens the approval
   queue;
6. the Dock icon brings the window back, shown;
7. `padsync://cards` and `padsync://notebook/<id>?section=<id>` open where they say.

Run `node .claude/skills/verify/scripts/verify.mjs --run --only mac-app`
after changing `mac/`, `src/lib/mac-app.ts` or anything gated by `pageAwake()`.
A full run that includes this check covers it. Expect one visible, silent
window. Leave the control port random. Inspect the log, exit code and signal
before retrying a failure. Quitting by name or bundle id can close another
checkout's test. Use the ten-minute park (`-- --soak`) or audible probes
(`-- --audio`) with `npm run check:mac-app` only when requested.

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

![Contact in frame 100 and visible ink in frame 104 span four frame intervals. At 240 frames per second the delay is about 16.7 milliseconds.](figures/camera-latency.svg)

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

For a repeatable web benchmark use a production build and a separate local
Worker. The script seeds its own data and times user actions. Set
`BENCH_PORT` if port 8791 is in use. Compare like-for-like runs and record
the conditions and results alongside `PERF_LEDGER.md` and
`docs/performance-plan.md`.

```bash
npm run build
node scripts/benchmark-app.mjs --out /tmp/padsync-benchmark.json
```

For a slow update, compare the [sync timings](#md-sync) with the time spent
drawing. For a slow answer, inspect the [reply timing](#md-chat-sub-agents-and-voice)
and copy the diagnostic report. Distinguish waiting for the bridge, waiting
for the first text and waiting for speech. Changing the room's sync preset
affects every signed-in client and its Cloudflare usage.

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

![The same Markdown and SVGs ship through the web build and the Mac bundle. Deploying the Worker updates only the web copy.](figures/guide-release.svg)

Run full local verification before committing. GitHub Actions deploys the
site and Worker on relevant pushes to `main`. The workflow in
`.github/workflows/deploy.yml` installs both lockfiles, builds `out/`, stamps
`/version.json` with the commit and runs `npx cf deploy` with the repository's
`CLOUDFLARE_API_TOKEN` secret. It skips changes confined to iOS, Mac,
other documentation and Markdown. **The developer guide is an exception.**
Files under `docs/developer/` are part of the site and the Mac bundle.

For a task on a branch, fetch `origin/main`, run the merge workflow in a
temporary worktree, resolve any conflicts and verify the integrated result.
The merge command’s `--verify` runs quick checks. Run full verification there
before finishing the merge. Set `branch` to the task branch and
`worktree` to the path printed by the merge command.

```bash
git fetch origin main
node .claude/skills/merge-threads/scripts/merge-threads.mjs plan "$branch"
node .claude/skills/merge-threads/scripts/merge-threads.mjs merge "$branch" --verify
(cd "$worktree" && node .claude/skills/verify/scripts/verify.mjs --run)
node .claude/skills/merge-threads/scripts/merge-threads.mjs finish "$worktree"
```

If another checkout has `main` open, the script can decline to move it.
Integrate the task in an isolated checkout, verify the result and
fast-forward `main` in its own checkout. Keep unrelated edits intact.
If the remote advances during verification, integrate again and recheck.

From the integrated `main` checkout, inspect the targets and ship the ones
affected. This example updates the online guide and the installed Mac copy.

```bash
node .claude/skills/ship/scripts/ship.mjs --targets auto --dry-run
node .claude/skills/ship/scripts/ship.mjs --targets worker,mac --config Release
```

- Ship the **Worker** before clients that send a new kind or job format.
  An unknown entity kind can cause rejection of the entire upload. Check
  the remote commit and the deployed version, then reload stale browser tabs.
- Restart the **bridge** for changes to the running Mac process. Check the
  bridge status and its diagnostic log.
- Rebuild **mac**, **ipad** and **iphone** as appropriate. Shared Swift
  packages affect all three. The Mac also bundles the printed-page renderer,
  local speech code and this guide. Use
  `node .claude/skills/ship/scripts/install.mjs --list` for device discovery.
  A Worker deployment cannot replace a native bundle.

## Where to record the result

For planned work, keep the acceptance criteria, changed files, checks and
observed results together in the relevant plan. Leave physical-device,
credentialled or live-model checks pending until someone runs them.
Use [History and decisions](#md-history-and-decisions) for the rationale
behind past designs and update the matching chapter when behaviour changes.
