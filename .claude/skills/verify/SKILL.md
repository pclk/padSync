---
name: verify
description: Run the specific tests for a padSync change — typecheck, lint, the unit tests that import what changed, a compile of the app it touches — and, only when the change alters what it covers, one named device check (a two-device scenario, one Swift test class, the Mac app check). Never a full verification unless the owner asks. Use once before committing a code change, or when the user asks "does it work", "test it", "run the checks".
---

# Verify a change

```bash
V=.claude/skills/verify/scripts/verify.mjs
node $V                        # the plan: each check, why it was chosen (files), its rough minutes
node $V --run                  # the change's own checks: no simulator, second device or Mac window
node $V --run --only dev:ink   # one device check, when the change alters what it tests
node $V --run --only ios-unit --test InkTilesTests   # one Swift test class (or Class/testName; mac-unit too)
node $V --run --full           # everything the files map to: only when the owner asks for it
```

**Invoked before a commit, plain `--run` is all this skill asks for.** If it already passed on this code,
it finishes in seconds. Skip it for docs, instructions and merge commits. The owner has
said not to run full verification: it kept threads in the queue for up to an hour.

`--only` requests the named checks even on a clean tree and includes a fresh build for Worker checks.
For a new worktree install both sets of dependencies (`npm ci`, `npm ci --prefix worker`) and set
up local test secrets as described in `scripts/two-device/README.md`.

Other options: `--base <ref>` (the default is the merge-base with origin/main, plus uncommitted and untracked files), `--files a,b`, `--include <id>`, `--skip <id>`, `--keep-going`, `--headed` (show the browsers), `--fresh` (ignore earlier passes).

List options accept repeated flags and comma lists. For example, `--skip ios-unit --skip native-harness`
and `--skip ios-unit,native-harness` are equivalent.

On macOS, let queued checks finish. Across worktrees there is one simulator run at a time, and up to three
browser batches, three Apple builds and three Vitest batches while the Mac has room for them
(`scripts/host-lock.mjs`). If the lane is busy, do other work first, or ship and say
which check didn't run. A run with both kinds of device check does its browser
checks in the simulator lane, so it queues once. Before using a historical checkout, read
`scripts/two-device/README.md` under “Sharing the Mac across worktrees”.
The verifier runs up to four local checks at once, then the native
scenarios in sequence, then up to two browser checks at once. `PADSYNC_VERIFY_SERIAL=1`
reduces both pools to one. Use `scripts/apple-build.sh` for scripted Xcode builds.

## What it doesn't repeat

Passes from the last 24 hours are kept in `~/.padsync/verified`, for every worktree on this Mac.

- **Identical code:** a check that passed on exactly these files isn't run again, including after a commit, or in a merge worktree. A pass counts only if no file changed while the check ran.
- **`main` moved:** if none of the files that differ is one this change touches (docs aside), passes still count. Only checks that read what `main` changed run again (`recheck` in the rules): the typecheck for TypeScript, `ios-build` or `mac-build` for Swift. A change to a file every check runs on (`rerunAll`: lockfiles, build settings, the device harness) voids the passes.
- **Older runs:** a new run stops an earlier one from the same worktree if the code has changed since and the new run includes all of its checks. The stopped run exits 1 and says so.

Reused checks show `reused: true` and when they passed. Say so when you report. A check named with `--only` or `--include` always runs, and so does everything with `--fresh`, `--headed`, `SHOTS` or `TEST_RUNNER_*`. The build always runs before a two-device check.

## How it chooses

`.claude/skills/verify/verify-rules.json` maps paths and added diff text to checks. A plain run does the quick ones and lists the device checks as `optional`. For example: `src/lib/sync*` → the two-device `check`, `live` and `resume` checks plus `native-web`; `src/ink/**` → `test:pencil` and `ink.mjs`; `ios/**` → the iOS unit tests and the native harness; store or migration code → `check:native-recovery` and `check:upgrade`; `src/lib/mac-app.ts`, any added `pageAwake(` or `mac/**` → `check:mac-app`. When a rule is wrong or missing, **fix the rules file**, not just this run. GitHub Actions only deploys, so it won't catch what you skip.

Two-device checks run against a **private Worker**: a fresh room on a free port, started after a fresh `npm run build` and stopped afterwards. They never touch a `serve:devices` that another session is using on 8787.

## Rules

- `optional` is a menu, not a to-do list. Run one when your change alters the behaviour it tests, and pick the one that tests it. A change that crosses devices needs its one scenario: guest mode syncs nothing, so it proves nothing.
- Don't test again after a commit, a clean merge or a push. After resolving a conflict in code, rerun the test for the files you resolved.
- For one native harness scenario use `node scripts/two-device/sim-suite.mjs -- node scripts/two-device/ft002-concurrent-lasso-undo.mjs` (after `npm run build`), not all four.
- `mac-app` checks native and web in one real Mac window. The default is silent with no idle delay. Use `npm run check:mac-app -- --soak` for prolonged parking and `--audio` only for explicit audio testing. Mention that before running it while the user is working.
- `dev:live` is timing-sensitive. A failure there alone counts as `skipped` with a note. Rerun it once before treating it as real.
- Read `warnings` and answer them in your summary. App-only behaviour needs a fallback in the browser tab, or a stated reason. A new entity kind means ship the Worker first. Changed sync defaults mean users must press a preset.
- On failure: the result has the failing lines and a `log` path. Inspect the first failure and the process exit signal. After a fix, `--only <check>` confirms it, and that's enough to ship. Avoid repeating unchanged failures.

Report to the user which checks ran (with counts if the output gives them), anything the change needed that didn't run, and any warnings.
