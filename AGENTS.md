## Testing: only what you changed

Run the specific test for your change and nothing more. The owner doesn't want full verification:
threads were spending an hour in test queues. This overrides older advice in plans, skills and docs.

- `node .claude/skills/verify/scripts/verify.mjs --run` is the whole routine. It typechecks, lints, runs
  the unit tests that import what you changed and compiles the app you touched, in a few minutes at most.
- Add one device check only if your change alters behaviour that check tests: `--run --only dev:ink`,
  or one Swift class with `--run --only ios-unit --test InkTilesTests` (`--test auto` picks classes
  from changed Swift declarations; `--only ios-ui` runs the opt-in `PadSyncUI` scheme). The run lists
  the candidates as `optional`. Pick the one that covers your change. Don't work through the list.
- Never run `--full`, all of `npm test`, `check:devices` without a scenario name, or `check:native-harness`
  unless the owner asks in the current request. Perf microbenchmarks stay gated behind `PADSYNC_RUN_BENCHMARKS=1`.
- Quick builds use `PADSYNC_FAST_BUILD=1` (no minify/sourcemap); `verify.mjs` reuses per-subsystem passes
  and APFS-cloned build outputs from `~/.padsync` across worktrees. `check:devices` runs scenarios in
  parallel against direct Miniflare in isolated `test-*` rooms.
- Don't test again because you committed, merged, or `main` moved. After a clean merge run only
  `npm run typecheck` (or the app's build if both sides changed Swift). After resolving a conflict in
  code, rerun only the test for the files you resolved.
- If a check would wait behind another thread's, finish the other work first. If the lane is still busy,
  ship, and say which check didn't run.
- Docs, instructions and copy need no tests.

## Checking changes across devices

padSync runs on an iPad (the native app in `ios/`) beside a Mac (this web app, in the Mac app in
`mac/` or a browser tab). Anything that crosses devices (following, the side panel keeping up with
the iPad, chat hand-off, synced settings) can only be tested with two signed-in devices against a local
Worker, because guest mode syncs nothing. When you change that behaviour, run the one scenario that
covers it, such as `--run --only dev:check` (`scripts/two-device/README.md` lists them). When you change
how the Mac app parks, wakes or opens links, or what `pageAwake()` gates, that's `--run --only mac-app`.
Run the ten-minute park (`-- --soak`) or audible probes (`-- --audio`) only when requested. The browser tab stays supported: a
change that works only in the app needs a fallback in the tab, or a stated reason.

## Starting and waiting

- Before you build or test in a new worktree: `node scripts/setup-worktree.mjs`. In a few seconds it brings
  the npm packages, the local test secrets and the Apple signing team, which a fresh worktree lacks.
- Run a long command once, in one blocking call with the longest wait your tool allows. The skill scripts
  end with one JSON line that has the result, so don't `sleep`, tail logs, poll `gh` or start a second run.
  Claude Code: anything that may pass 10 minutes goes in `run_in_background`; then end the turn (in T3,
  after `t3_background_wait`) and you are woken when it finishes.
- Don't read a skill script to learn how to call it. Its `SKILL.md` and its `next` output say.
- Your own probe or screenshot against a private Worker:
  `node scripts/two-device/with-worker.mjs -- node <script>` (the address is in `BASE`).
- The shell is zsh: quote globs and paths with `[`, `?` or `*`, and don't name a variable `status`. PIL and
  ImageMagick aren't installed: use `sips` for images.

## Parallel worktrees

Use one worktree per task. Before native checks or benchmarks in an older worktree, check
that `scripts/host-lock.mjs` has `browserLane`. If missing, integrate the current workflow
first. For a historical comparison, run the old harness through the main checkout's
`node <main>/scripts/two-device/sim-suite.mjs -- node <benchmark>` from the old working directory.
Let queued checks finish. Keep simulator selection automatic and use `scripts/apple-build.sh`
for scripted Apple builds. See `scripts/two-device/README.md` for the shared lanes.
Start one verification per worktree and wait for it: a new run after an edit replaces the older one.

Interactive Device panel sessions run outside this queue. Reuse your own session for
successive checks, work on one simulator at a time when possible, and let verification
finish before starting another simulator. Leave other sessions' devices alone.

For a focused Mac check run
`node .claude/skills/verify/scripts/verify.mjs --run --only mac-app`. It builds the web app,
starts a private Worker and runs `npm run check:mac-app`. Keep the default random control port. Use the current
ship script for installs. Never quit by app name or bundle ID, which also closes other agents' tests.
If a check fails, inspect its log and exit signal before retrying. If the same failure recurs,
change the diagnosis or setup before another run.

## Before every final reply

The owner authorizes shipping each turn's completed changes without another confirmation,
unless the current request says otherwise. Skip this workflow when the turn made no changes.

1. Test your change as above, once.
2. Land it: `node .claude/skills/land/scripts/land.mjs --commit "<message>" --add <new files>`. It commits,
   merges the latest `origin/main`, checks only what both sides changed, pushes without force, updates the
   shared checkout, then deploys and installs what changed. GitHub Actions does the deployment. Don't do
   these steps by hand or in a second worktree.
3. If it stops, its `next` line says what to do. Resolve conflicts preserving both sides' intent, rerun only
   the tests for those files, and run it again.
4. Report the commit and the shipping outcome. If blocked, explain what remains and why. Keep unrelated
   work out of the commit and leave it intact.

## Working defaults

- Don't create feature branches unless asked: the owner commits straight to `main` (or the branch
  the checkout is on). Other sessions often share this checkout, so stage only files you changed.
- The iPad (native app) is the main study device; the Mac manages the app and talks to the AI; the
  iPhone reviews and approves cards, captures material and controls Mac jobs. Judge UI work against the device it belongs on
  (`docs/developer/00-philosophy.md`, "The role of each device").
- Physical devices, their names and connection: `node .claude/skills/ship/scripts/install.mjs --list`
  — don't ask the owner for them.
- Always build and install the target app after making changes: the owner tests changes directly in
  the built application. `land.mjs` does this. To install again without landing anything:
  `node .claude/skills/ship/scripts/ship.mjs --targets mac --config Release` (or `ipad`, `iphone`).

## Agent skills

Recurring work has scripts under `.claude/skills/<skill>/scripts/`. Claude Code loads each folder's
`SKILL.md` as a skill, and so do Codex and Antigravity through the link `.agents/skills`: edit the files in
`.claude/skills` only. Codex sees just the names, so this table is where it learns what each one is for.
Each script ends by printing one JSON line.

| Skill | For |
| --- | --- |
| `land` | finishing a thread: commit, merge main, check, push, deploy and install, in one command |
| `ship` | what is already on main: redeploy, restart the bridge, install on the iPad / iPhone, the Mac app |
| `verify` | the quick checks for a change (`verify-rules.json`), and one device check by name when it needs it |
| `plan-loop` | working a `docs/*-plan.md` to completion: claim, gate, evidence, handoff |
| `ink-bug` | ink bugs test-first: fixtures, native stability scenarios, the regression ledger |
| `triage-report` | pasted sync stats, chat latency reports, job traces |
| `panel` | multi-model reviews with the device roles and real screenshots |
| `merge-threads` | merging other threads' branches into main; freeing the disk space of settled threads |
| `cf-usage` | real Cloudflare usage and cost against the plan and the sync presets' forecast |
| `screenshot-tour` | real screenshots of each device's screens, in one HTML sheet |
| `dev-docs-sync` | keeping `docs/developer` (/doc) and `terms.json` true after a change |
| `ux-audit` | compare screenshots, review student goals and confirm visual regressions |
| `perf-guard` | measure repeatable regressions and compare actions on matching hardware |
| `student-journey` | run a named signed-in scenario and explore the UI in a private room |
| `learning-eval` | blind A/B review of generated lessons on bounded, local course excerpts |
| `quality-report` | nightly run protocol, repair eligibility, local history and morning digest |
