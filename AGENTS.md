## Checking changes across devices

padSync runs on an iPad (the native app in `ios/`) beside a Mac (this web app, in the Mac app in
`mac/` or a browser tab). Anything that crosses devices (following, the side panel keeping up with
the iPad, chat hand-off, synced settings) must be checked with two signed-in devices against a local
Worker: `scripts/two-device/README.md`, `npm run check:devices`. Guest mode syncs nothing, so it
can't show these. Changes to the Mac app, `src/lib/mac-app.ts` or anything `pageAwake()` gates also
need `npm run check:mac-app` (one silent window covers native and web together).
Run the ten-minute park (`-- --soak`) or audible probes (`-- --audio`) only when requested. The browser tab stays supported: a
change that works only in the app needs a fallback in the tab, or a stated reason.

## Parallel worktrees

Use one worktree per task. Before native checks or benchmarks in an older worktree, check
that `scripts/host-lock.mjs` has `deviceCheckLock`. If missing, integrate the current workflow
first. For a historical comparison, run the old harness through the main checkout's
`node <main>/scripts/two-device/sim-suite.mjs -- node <benchmark>` from the old working directory.
Let queued checks finish. Keep simulator selection automatic and use `scripts/apple-build.sh`
for scripted Apple builds. See `scripts/two-device/README.md` for the shared slots.

Interactive Device panel sessions run outside this queue. Reuse your own session for
successive checks, work on one simulator at a time when possible, and let verification
finish before starting another simulator. Leave other sessions' devices alone.

For a focused Mac check run
`node .claude/skills/verify/scripts/verify.mjs --run --only mac-app`. It builds the web app,
starts a private Worker and runs `npm run check:mac-app`. A passing full verify that includes
`mac-app` already covers this check. Keep the default random control port. Use the current
ship script for installs. Never quit by app name or bundle ID, which also closes other agents' tests.
If a check fails, inspect its log and exit signal before retrying. If the same failure recurs,
change the diagnosis or setup before another run. Keep the required full verification before shipping.

## Before every final reply

The owner authorizes shipping each turn's completed changes without another confirmation,
unless the current request says otherwise. Skip this workflow when the turn made no changes.

1. Run `node .claude/skills/verify/scripts/verify.mjs --run` locally. GitHub Actions handles deployment.
   Commit only this turn's work. Fetch the latest `origin/main` and integrate the work into
   `main` using the merge-threads workflow when working on a branch. Keep unrelated work out.
2. Resolve conflicts while preserving both sides' intent. Run the applicable checks on the
   integrated result and fix failures. If the remote advances, integrate again and recheck.
3. Push `main` to GitHub without force, verify the remote contains the commit, and use the ship
   workflow to deploy and install affected targets. Report the commit and shipping outcome.
   If blocked, explain what remains and why. Leave unrelated changes intact.

## Working defaults

- Don't create feature branches unless asked: the owner commits straight to `main` (or the branch
  the checkout is on). Other sessions often share this checkout, so stage only files you changed.
- The iPad (native app) is the main study device; the Mac manages the app and talks to the AI; the
  iPhone reviews and approves cards and captures. Judge UI work against the device it belongs on
  (`docs/developer/00-philosophy.md`, "The role of each device").
- Physical devices, their names and connection: `node .claude/skills/ship/scripts/install.mjs --list`
  — don't ask the owner for them.
- Always build and install the target app after making changes: the owner tests changes directly in
  the built application (e.g., `node .claude/skills/ship/scripts/ship.mjs --targets mac --config Release`
  for `mac/` changes, and `ipad`/`iphone` via `ship.mjs` for `ios/` changes).

## Agent skills

Recurring work has scripts under `.claude/skills/<skill>/scripts/` (Claude Code loads each folder's
`SKILL.md` as a skill; any agent can run the scripts). Each ends by printing one JSON line.

| Skill | For |
| --- | --- |
| `ship` | push main (deploy), restart the bridge, build and install on the iPad / iPhone, the Mac app |
| `verify` | which checks a change needs (`verify-rules.json`) and running them against a private Worker |
| `plan-loop` | working a `docs/*-plan.md` to completion: claim, gate, evidence, handoff |
| `ink-bug` | ink bugs test-first: fixtures, native stability scenarios, the regression ledger |
| `triage-report` | pasted sync stats, chat latency reports, job traces |
| `panel` | multi-model reviews with the device roles and real screenshots |
| `merge-threads` | merging other threads' branches into main in a temporary worktree |
| `cf-usage` | real Cloudflare usage and cost against the plan and the sync presets' forecast |
| `screenshot-tour` | real screenshots of each device's screens, in one HTML sheet |
| `dev-docs-sync` | keeping `docs/developer` (/doc) and `terms.json` true after a change |
