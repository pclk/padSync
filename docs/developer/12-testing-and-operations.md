# Testing and operations

## Start from a clean checkout

Deployment uses Node 26. The locked `cf` CLI accepts `^22.23.0`, `^24.22.0`
or `^26.12.0`. Use Node 26.12 or later in 26.x to match CI and install both
lockfiles from the repository root, including for tests.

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
node .claude/skills/verify/scripts/verify.mjs --run
node .claude/skills/verify/scripts/verify.mjs --run --only dev:ink
node .claude/skills/verify/scripts/verify.mjs --run --only ios-unit --test InkTilesTests
```

Test what you changed, once. A plain run covers changes since the merge base
with `origin/main`, including local edits and new files. It typechecks, lints,
runs the unit tests that import the changed files and compiles the app they
belong to. It never waits for a simulator, a second device or a Mac window.
The device checks for those files are listed as `optional`. Run one of them by
name if the change alters the behaviour it tests. `--test` narrows the iOS or
Mac tests to one class (`--test auto` picks classes from changed Swift
declarations); `--only ios-ui` runs `PadSyncUITests` on the `PadSyncUI` scheme.
`--full` runs everything, and is for when the owner asks for it.

`--only` restricts the plan to named checks and `--include` adds checks. Repeat `--skip` for each unwanted check or
supply a comma-separated list. Scenarios marked `worker` also require a
site build (restored from the APFS cache when unchanged, or built with
`PADSYNC_FAST_BUILD=1`) and a private direct-Miniflare Worker. See
`.claude/skills/verify/verify-rules.json`.

Passes from the last 24 hours count in any worktree on the Mac (both
per-subsystem content-addressed hits in `~/.padsync/verified-subsys` and
merge-survival checks in `~/.padsync/verified`). Built `out/` and `.app`
bundles are APFS-cloned through `~/.padsync/build-cache` (4 GB LRU). Fast Node
checks run up to four at a time separately from the Apple compile lock.
Performance microbenchmarks are gated behind `PADSYNC_RUN_BENCHMARKS=1`.
After `main` moves under files the change doesn't touch, only checks that read
what `main` changed run again, such as the typecheck. Starting a run after an
edit stops the older run it replaces. Pass `--fresh` to repeat everything.

| Change | What to run and look for |
| --- | --- |
| Web, bridge or Worker logic | `npx vitest run tests/<name>.test.ts` runs the tests for the module. The suite uses [[Vitest|vitest]] with fake model programs, in-process Worker API tests using Node SQLite and the import/export corpus in `tests/fixtures/corpus/`. |
| What the tutor says, or how a dialogue is recorded and practised | `node scripts/dialogue-eval.mjs` asks real models, so run it on request. See [Studying](#md-studying). |
| Browser routes, offline assets or this guide | `npm run build` writes the production site to `out/`. Check the manifest generator and guide assets with `npm test -- tests/offline-build.test.ts tests/developer-guide.test.ts`. |
| Web ink | `npm run test:pencil` compares recordings and synthetic input to stored [[baselines|baseline]]. |
| Shared TypeScript and Swift logic | Run `npm run check:golden`, `npm run check:ported` and the Swift tests below. Inspect differences before updating fixtures or the port manifest. |
| Printed page layout | `npm run check:ios-renderer` compares the checked-in bundle used by the Mac to the source. Regenerate with `npm run build:ios-renderer` and check placement on both devices. |
| iPad or iPhone | `--run --only ios-unit` generates the project and normally uses an isolated iPad simulator, preferring a 13-inch iPad Pro. Set `SIMULATOR_ID` only to select another disposable test device. |
| Mac | Use `--run --only mac-unit` for Xcode tests and `--run --only mac-app` for the running app. |
| Cross-device behaviour | Run the scenario that covers it, such as `--run --only dev:check`, or one native harness scenario for Swift code. Compare what the other device sees after a real edit. |

```bash
scripts/apple-build.sh swift-test --package-path ios/Packages/PadModel
scripts/apple-build.sh swift-test --package-path ios/Packages/PadData
```

For a deliberate change to shared behaviour, review the Swift counterpart,
run `npm run golden:update` for new expected outputs and inspect the diff.
`node scripts/check-ported.mjs --update` records the reviewed source versions.
Run the checks again. Updating the expected data alone can hide a regression.

The Mac app check also sends the iPhone’s scan and processing requests from
the signed-in touch client. It checks that the Mac can start its course service
from Library, use the scanned source and sync the processed result back.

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
npm run check:devices -- ink
npm run check:devices -- check ink
```

Name the scenario that covers the change. Without a name the whole suite runs.
The server keeps state under the ignored `.cloudflare` directory inside `worker/`.
Restart it after rebuilding. Plain Vite development can drop socket upgrades.
Polling can still deliver saved rows while live strokes never appear.

`scripts/two-device/suite.mjs` runs the scenarios in parallel (default
`PADSYNC_E2E_CONCURRENCY=4`, `PADSYNC_E2E_SW_CONCURRENCY=2`), sharing one Chromium
process and one direct-Miniflare Worker. Each scenario runs in its own isolated
`test-*` room with fresh contexts so a [[service worker|service-worker]] from an
earlier build cannot affect the result. When all scenarios finish, the runner
prints a timing summary and rerun command for any failures. `HEADED=1` shows the
browsers. Scenarios with screenshot support write to `SHOTS=<dir>`.

| Scenarios | What must travel between clients |
| --- | --- |
| `check`, `live`, `ink`, `resume` | Following, saved settings, live positions and strokes, edits after reconnecting |
| `subagents`, `citations` | Model requests, stops, replies and links to the quoted material |
| `cards`, `cards-phone`, `cards-phone-deck` | Proposals, grades and deck choices on desktop and phone |
| `course-refresh` | Offline handwriting and erasures when a Lesson revision removes and then restores a concept |
| `course-offline`, `capture`, `problem-sheet`, `study-questions`, `handwriting` | Downloaded material, captures, problems, questions and corrections to recognised handwriting |

Live publication has its own check outside the suite. Run the verifier with
`--run --only dev:pipeline-workspace`. It checks that pipeline consultation
permissions sync independently of chat. It also checks that a Python exercise runs
locally, catches a failing extra case and syncs the corrected attempt. When adding a scenario, use
`devices()` in `scripts/two-device/devices.mjs` to drive a real action on one
client and assert on the other. See `scripts/two-device/README.md` for
configuration and failure diagnostics.

## The native harness

![The iPad simulator and Mac browser use separate fault proxies to reach one local Worker. The harness compares both client stores with the room.](figures/fault-proxies.svg)

`npm run check:native-harness` pairs the iPad simulator's iOS app (SQLite,
PencilKit, sync engine and socket) with signed-in Chromium on Mac in a
dedicated local Worker room.

Heavy work from every worktree shares one queue. One simulator run goes at a
time. Up to three browser batches, three Apple builds and three unit test runs
can go at once, but each one after the first waits until the Mac has the CPU,
memory and disk for it. `~/.padsync/limits.json` changes the limits for all
worktrees. See `scripts/two-device/README.md`.
The simulator profiler and native screenshot and ink tools use the same test
iPad. Screenshot tours switch to a managed phone after finishing the iPad shots, once the
iPad's ink has reached the Worker.
Within a run the harness reinstalls the app for each
scenario and keeps the simulator warm. The runner shuts down its iPad at the end
and reuses the same device on the next run.

- Each `fault-proxy.mjs` logs requests and socket frames. Independently
  disconnect a client, drop its socket or fail the next matching request.
- Debug builds launched with `-testControlPort` expose the JSON server in
  `ios/PadSync/Debug/TestControlServer.swift`. Inspect store and canvas,
  inject failures or drive drawing, erasing, lasso moves, undo, scrolling,
  backgrounding and sign-out/in through app code.
- `compare.mjs` reports the first row mismatch across iPad SQLite, browser
  IndexedDB and the room.

The harness covers these scenarios.

- `ft001-native-mac-harness.mjs`: a stroke from the iPad recoloured, resized and moved on the Mac; a
  Mac stroke erased on the iPad; cold reopens of both.
- `ft002-concurrent-lasso-undo.mjs`: a lasso move undone on the iPad while the Mac draws on the same
  page, before and while the iPad is offline.
- `ft003-offline-rollback-lifecycle.mjs`: 106 strokes and a setting made offline through
  backgrounding, termination and relaunch; a dropped socket; the room restored to an earlier copy
  behind both devices; sign-out with the socket open.
- `ft004-fault-injection.mjs` retries failed ink saves and a failed PDF import,
  and checks recovery after the native store fails to open. An oversized Mac row
  stays out of the room while another notebook's edit syncs.
- `ft014-history-restore.mjs` and `ft037-layers.mjs` (`check:native-recovery`): page history and
  handwriting layers across both devices.

For a lighter check, `npm run check:native-web` supplies the local Worker
address and session required by `NativeWebSyncTests`. The Mac must see a
PencilKit stroke sent through `StrokeCodec`, `SyncEngine` and the socket,
then see its erasure. The same check uses `tests/fixtures/device-parity.json`
to compare the native Jobs picker, saved prompts and review counts with the web.
The desktop browser prepares a selected-file request from the native client,
which pauses the queue, skips a week and cancels the job before any model runs.

Some things need a physical iPad and are checked by hand: drawing, locking for 30 seconds and
unlocking; drawing in Airplane Mode and reconnecting; and switching networks while drawing. Every
stroke must reach the Mac without reopening the notebook. Record the date, iPad model, iPadOS version
and result.

## The Mac app check

`npm run check:mac-app` (`scripts/two-device/mac-app.mjs`) runs the **real Mac app**, a Debug build
from `mac/` (built incrementally), signed in to the local Worker with a store of its own, beside a touch
"iPad" browser. It drives the app through its control server
(`mac/PadSyncMac/Debug/TestControlServer.swift`, Debug builds launched with `-testControlPort`),
and plays the bridge with a device token, as `subagents.mjs` does. It checks the following behaviour.

1. The native shell syncs and navigates before WebKit starts, including Sources,
   provider waits and job redirection. Typing from the notebook opens chat, follows the
   iPad and selects Claude using test usage readings. Web mode then round-trips a PDF through
   Quartz and PDFKit and opens the signed-in editor.
2. Minimize parks the window. The page reports that it is covered and unfocused.
3. The iPad's stroke reaches the parked app in under 15 seconds.
4. A reply streams into the parked window and requests a notification when finished.
5. A card proposed elsewhere sets the Dock badge and requests a notification
   that opens the approval queue.
6. The Dock icon restores the window and `padsync://cards` and
   `padsync://notebook/<id>?section=<id>` open their destinations.
7. A separate scheduled launch submits a due course scan while parked. Opening
   the app explicitly restores the window.

Run `node .claude/skills/verify/scripts/verify.mjs --run --only mac-app`
after changing how the Mac app parks, wakes or opens links, or what
`pageAwake()` gates. Expect one visible, silent window. Leave the control port random. Inspect the log, exit code and signal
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

1. Disable Low Power Mode and set 100% zoom. Film the Pencil tip and screen's
   top-left corner at 240 fps or faster. Browser timestamps alone cannot
   measure physical contact to visible ink.
2. Launch the native Debug build with `-latencyRun -openNotebook <id>` or enable
   *Latency run* in Pencil lab. Write at least 20 short strokes. A black square
   flashes on the first frame that could show ink. Read actual ink onset from
   the video.
3. Use `node scripts/pencil-latency.mjs frames <video> --at <frame> --fps 240`
   with the camera's actual frame rate. With `ffmpeg` installed, this extracts
   strips for manual marking. Record `strokeIndex,contactFrame,firstInkFrame`
   in `marks.csv` and run `analyze --conditions run.json --marks marks.csv`.
   The conditions file needs `hardware`, `ipadosVersion`, `appMode` (`native` or
   `web`), `zoom`, `displayRefreshHz` and `cameraFps`. `compare` requires the
   same hardware, mode, zoom and display refresh rate.

### Workload profiles

`node scripts/profile-ipad.mjs run` profiles a long notebook, a tall PDF, sync
catch-up, the handwriting index and sustained writing. The default is a simulator.
`--device <id> --app <path>` installs a signed Debug build on the attached iPad,
replacing the app but keeping its notebooks. Workloads use separate stores.
`--trace` adds an Instruments trace on a device. Use `--seconds 1500` for a long
unplugged run to observe heat and battery use.

`compare <baseline> <candidate>` requires matching device model, OS version and
kind. Missing or incomplete workloads fail. Frame times, hitch count, peak memory
and duration fail above `baseline × (1 + tolerance) + 0.5` in each metric's units
(default `--tolerance 0.1`). Charging and initial thermal state affect the
comparability warning for heat and battery.

## Measuring in the running app

For a repeatable web benchmark use a production build and a separate local
Worker. The script seeds its own data and times user actions. Set
`BENCH_PORT` if port 8791 is in use. Compare like-for-like runs and record
the conditions and results in `PERF_LEDGER.md`.

```bash
npm run build
node scripts/benchmark-app.mjs --out /tmp/padsync-benchmark.json
```

For a slow update, compare the [sync timings](#md-sync) with the time spent
drawing. For a slow answer, inspect the [reply timing](#md-chat-sub-agents-and-voice)
and select **Copy latency report** in the Mac browser's chat menu. Compare the
waits for the bridge, the first text and speech. Changing the room's sync preset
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
   folder URL accessible through your signed-in browser and a recording title in it.

Then:

```bash
PADSYNC_STAGING_URL=https://padsync-staging.example.workers.dev \
PADSYNC_STAGING_SESSION="$(cat ~/.padsync-staging-session)" \
CANVAS_BASE=https://canvas.example.edu CANVAS_TOKEN=… CANVAS_COURSE=12345 CANVAS_EXPECT="Lecture 1.pdf" \
PANOPTO_FOLDER_URL="…" PANOPTO_BROWSER=chrome PANOPTO_EXPECT="Lecture 1" \
node scripts/staging-check.mjs --report staging-report.json
```

The live checks cover session acceptance, logout cookie clearing, a 401 without
a session and PDF upload and readback through `/api/pdfs` with matching SHA-256.
The script attempts `abort` and requests a sweep. `abort` only cancels unfinished
uploads. A completed test PDF whose notebook never existed becomes eligible for
cleanup after 30 days, and only if the room contains a notebook row.

Canvas and Panopto look for the named items when configured. Missing credentials
can yield skipped checks. The report masks the session and Canvas token.

## Accessibility review

The automated part is `node scripts/two-device/a11y-workflow.mjs` (accessible names, keyboard tool
switching and tab order, dialog focus) and `NativeAccessibilityTests` (every control in the native
editor has a name). The human part is a checklist in `docs/accessibility-review-checklist.md`: four
study tasks done with VoiceOver, the keyboard, the Pencil and the phone remote, each recorded in a
fixed format.

## CI and deploy

![The same Markdown and SVGs ship through the web build and the Mac bundle. Deploying the Worker updates only the web copy.](figures/guide-release.svg)

Test the change locally before committing. On relevant pushes to `main`,
`.github/workflows/deploy.yml` installs both lockfiles, builds `out/`, stamps
`/version.json` with the commit, run id and timestamp, then runs `npx cf deploy`
with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`. Changes limited to
iOS, Mac, docs or Markdown skip deployment except `docs/developer/`. This guide
deploys to the web and ships in the next Mac build.

To finish a branch, run one command in its worktree:

```bash
node .claude/skills/land/scripts/land.mjs --commit "<message>" --add <new files>
```

It commits, merges the latest `origin/main` into the branch and pushes the
result to `main` without force. If both sides changed TypeScript it runs the
typecheck first, and if both changed an app's Swift it builds that app. When
another push gets there first, it merges again. Then it fast-forwards the
shared `main` checkout and ships what the landed files need. Conflicts stay in
the worktree: resolve them, test those files and run it again.

A new worktree lacks the npm packages, `worker/.dev.vars` and the signing team.
`node scripts/setup-worktree.mjs` brings them over from the main checkout.
To merge other threads' branches, use the `merge-threads` skill.

To redeploy or reinstall what is already on `main`, inspect the targets and
ship the ones affected. This example updates the online guide and the
installed Mac copy.

```bash
node .claude/skills/ship/scripts/ship.mjs --targets auto --dry-run
node .claude/skills/ship/scripts/ship.mjs --targets worker,mac --config Release
```

- Ship the **Worker** before clients that send a new kind or job format.
  An unknown entity kind can cause rejection of the entire upload. In one run,
  apps build during the deploy and install after it. Check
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
credentialled or live-model checks pending until someone runs them, and list
them in `docs/owner-checks.md`. Remove a plan once it is built: its reasons
belong in the guide and git keeps the rest.
Use [History and decisions](#md-history-and-decisions) for the rationale
behind past designs and update the matching chapter when behaviour changes.
