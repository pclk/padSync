---
name: verify
description: Decide and run the checks a padSync change needs — unit tests, typecheck, lint, Pencil replay, goldens, the two-device sync checks against a private local Worker, the native iOS harness, the Mac app check, upgrade checks — mapped from the changed files by verify-rules.json. Use before saying any change is done, before committing or shipping, when AGENTS.md's cross-device rule applies (following, side panel, chat hand-off, synced settings), or when the user asks "does it work", "test it", "run the checks".
---

# Verify a change

```bash
V=.claude/skills/verify/scripts/verify.mjs
node $V                        # the plan: each check, why it was chosen (files), its rough minutes
node $V --run --quick          # while iterating: related unit tests only, nothing over 5 minutes
node $V --run                  # before committing/shipping: everything selected
node $V --run --only dev:ink   # rerun one check after a fix
```

`--only` requests the named checks even on a clean tree and includes a fresh build for Worker checks.
For a new worktree install both sets of dependencies (`npm ci`, `npm ci --prefix worker`) and set
up local test secrets as described in `scripts/two-device/README.md`.

Other options: `--base <ref>` (the default is the merge-base with origin/main, plus uncommitted and untracked files), `--files a,b`, `--include <id>`, `--skip <id>`, `--keep-going`, `--headed` (show the browsers).

List options accept repeated flags and comma lists. For example, `--skip ios-unit --skip native-harness`
and `--skip ios-unit,native-harness` are equivalent.

On macOS, let queued checks finish. Native scenarios and browser batches share a slot across
worktrees. Apple builds have a separate slot. Before using a historical checkout, read
`scripts/two-device/README.md` under “Sharing the Mac across worktrees”.
The verifier runs up to two local checks at once, then the native
scenarios in sequence, then up to two browser checks at once. Each Mac user can run one
verifier-managed Vitest batch and one browser batch at a time. `PADSYNC_VERIFY_SERIAL=1`
reduces both pools to one. Use `scripts/apple-build.sh` for scripted Xcode builds.

## How it chooses

`.claude/skills/verify/verify-rules.json` maps paths and added diff text to checks. For example: `src/lib/sync*` → the two-device `check`, `live` and `resume` checks plus `native-web`; `src/ink/**` → `test:pencil` and `ink.mjs`; `ios/**` → the iOS unit tests and the native harness; store or migration code → `check:native-recovery` and `check:upgrade`; `src/lib/mac-app.ts`, any added `pageAwake(` or `mac/**` → `check:mac-app`. When a rule is wrong or missing, **fix the rules file**, not just this run. GitHub Actions only deploys. Run the selected checks locally before pushing.

Two-device checks run against a **private Worker**: a fresh room on a free port, started after a fresh `npm run build` and stopped afterwards. They never touch a `serve:devices` that another session is using on 8787.

## Rules

- Never say "done" or "fixed" for a change that crosses devices without the two-device checks passing (AGENTS.md). Guest mode syncs nothing, so it proves nothing.
- `--quick` is for iterating, and for ticking a plan step (plan-loop runs the full check once at the end). Run the full `--run` before shipping, and before committing a change outside a plan loop.
- For Mac changes, quick verification compiles the app and tests without launching them. Full verification runs the tests and reuses the Debug build.
- `mac-app` checks native and web in one real Mac window on full runs. The default is silent with no idle delay. Use `npm run check:mac-app -- --soak` for prolonged parking and `--audio` only for explicit audio testing. Mention that before running it while the user is working.
- `dev:live` is timing-sensitive. A failure there alone counts as `skipped` with a note. Rerun it once before treating it as real.
- Read `warnings` and answer them in your summary. App-only behaviour needs a fallback in the browser tab, or a stated reason. A new entity kind means ship the Worker first. Changed sync defaults mean users must press a preset.
- On failure: the result has the failing lines and a `log` path. Inspect the first failure and the process exit signal. After a fix, use `--only <check>` to confirm it and run full verification before shipping. Avoid repeating unchanged failures.

Report to the user which checks ran (with counts if the output gives them), which were skipped and why, and any warnings.
