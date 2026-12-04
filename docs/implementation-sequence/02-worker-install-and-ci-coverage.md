# 02 · Worker install and CI coverage

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

Right now, [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) is the repository's sole GitHub Actions workflow. It only runs on pushes to `main` (skipping `ios/**`), uses `npm install` instead of `npm ci` for `worker/`, omits `worker/package-lock.json` from the npm cache key, and never runs pull-request checks, `xcodebuild test`, or `npm run check:devices`. Meanwhile, [README.md](../../README.md) instructs developers to run bare `cf` commands that fail on any clean machine without a globally installed `cf` CLI.

This step builds directly on **Step 01** (which made `scripts/two-device/` portable to Linux and repeatable against a local Worker). Landing reproducible Worker installs and PR/native/device CI gates here protects every subsequent bugfix step (Steps 03–29) from shipping regressions to `main`.

**Cross-cutting invariants:**
- Do not expose production secrets (`CLOUDFLARE_API_TOKEN`, real `SESSION_SECRET`, etc.) to pull-request jobs from forks; PR device checks must use disposable test secrets in `worker/.dev.vars`.
- Keep deployment serialized (`concurrency: { group: deploy-worker, cancel-in-progress: false }`) and gated on the same checks that validate PRs.

## Key Files & References

- [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) — existing main-branch build/test/deploy workflow
- [worker/package.json](../../worker/package.json) — Worker scripts (`dev`, `deploy`, `typecheck`) and `latest` devDependencies (`cf`, `@cloudflare/workers-types`)
- [worker/package-lock.json](../../worker/package-lock.json) — committed Worker lockfile
- [package.json](../../package.json) — root scripts (`typecheck`, `test`, `build`, `lint`, `serve:devices`, `check:devices`)
- [README.md](../../README.md) — setup and local development commands (lines 21, 39, 177)
- [ios/project.yml](../../ios/project.yml) — XcodeGen spec defining scheme `PadSync`, target `PadSyncTests`, and `deploymentTarget: iOS: "26.0"`
- [ios/README.md](../../ios/README.md) — native build instructions (`xcodegen`, `xcodebuild`)
- [scripts/two-device/README.md](../../scripts/two-device/README.md) — local `worker/.dev.vars` and `check:devices` setup

---

## PS-072 · Worker deploys do not enforce agreement between the manifest and lockfile

**Low · Confirmed · CI dependencies** — Primary: [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) (near line 40)

### Problem & Root Cause
In [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml):
- Line 35 configures `actions/setup-node@v5` with `cache-dependency-path: package-lock.json` — completely omitting `worker/package-lock.json`.
- Lines 39–40 run:
  ```yaml
  npm ci
  npm --prefix worker install --no-audit --no-fund
  ```
Meanwhile, [worker/package.json](../../worker/package.json) lines 15–16 declare `"@cloudflare/workers-types": "latest"` and `"cf": "latest"`, while [worker/package-lock.json](../../worker/package-lock.json) is committed in the repo. Because CI runs `npm install` instead of `npm ci`, a manifest edit without a matching lockfile update (or an upstream publish to `latest`) silently resolves a different dependency graph in CI and proceeds to deploy.

### Affected Callers & Edge Cases
- **Lockfile agreement today**: Verify `npm --prefix worker ci` succeeds cleanly on the current tree before committing. If `worker/package.json` (`"latest"`) and `worker/package-lock.json` already have any drift, reconcile them or check whether `npm ci` accepts `"latest"` when the lockfile matches the manifest specifier (npm `ci` checks that the lockfile's specifiers match `package.json`, and fails if they diverge).
- **Multi-lockfile caching**: `actions/setup-node@v5` supports a newline-separated list in `cache-dependency-path`:
  ```yaml
  cache-dependency-path: |
    package-lock.json
    worker/package-lock.json
  ```
- **Reusable install step**: Any new PR validation workflow (PS-013) must use the exact same `npm ci && npm --prefix worker ci` and dual `cache-dependency-path`.

### Implementation Plan
1. Update `actions/setup-node@v5` in `.github/workflows/deploy.yml` (and any new CI workflow) to include both `package-lock.json` and `worker/package-lock.json` in `cache-dependency-path`.
2. Replace `npm --prefix worker install --no-audit --no-fund` with `npm --prefix worker ci`.
3. Test `npm --prefix worker ci` locally against the current `worker/package.json` and `worker/package-lock.json`.

### Verification & Regression Tests
- Run `npm --prefix worker ci` locally and verify exit code 0.
- In a disposable test (or temporary edit reverted afterwards), modify a dependency version in `worker/package.json` without updating `worker/package-lock.json`, run `npm --prefix worker ci`, and verify it fails with `EUSAGE` / lockfile mismatch.

---

## PS-082 · Worker setup commands assume a globally installed cf executable

**Low · Confirmed · Setup documentation** — Primary: [README.md](../../README.md) (near line 39)

### Problem & Root Cause
[README.md](../../README.md) invokes bare `cf` in three places even though `cf` is installed locally as a devDependency of `worker/` ([worker/package.json](../../worker/package.json) line 16):
- Line 21: `cf r2 buckets create padsync-files --location-hint apac`
- Line 39: `cd worker && npm install && cf deploy --secrets-file <file>`
- Line 177: `cd worker && cf dev`

On a clean machine without a global `cf` binary on `PATH`, the very first Worker setup or local development command fails with `command not found: cf`. Meanwhile, `worker/package.json` already defines `"dev": "cf dev"` and `"deploy": "cf deploy"`, and `.github/workflows/deploy.yml` line 56 already uses `npx cf deploy`.

### Affected Callers & Edge Cases
- Line 21 (`r2 buckets create`) appears **before** `worker/` dependencies are installed at line 39; either note that `cd worker && npm ci` must happen first, or show `npm --prefix worker ci && npm --prefix worker exec -- cf r2 buckets create padsync-files --location-hint apac` (or `cd worker && npx cf ...`).
- Line 39 (`npm install` -> `npm ci`) should also align with PS-072 so setup uses reproducible installs and `npm run deploy -- --secrets-file <file>` (or `npx cf deploy --secrets-file <file>`).
- Line 177 (`cd worker && cf dev`) can use `cd worker && npm run dev` (or `npm --prefix worker run dev`).
- Check `scripts/two-device/README.md` and `docs/` for any other bare `cf ` invocations that should also use `npx cf` / `npm --prefix worker run`.

### Implementation Plan
1. Update [README.md](../../README.md):
   - Line 21: invoke the local CLI after installing Worker dependencies (e.g. `cd worker && npm ci && npx cf r2 buckets create padsync-files --location-hint apac`).
   - Line 39: `cd worker && npm ci && npm run deploy -- --secrets-file <file>` (or `npx cf deploy --secrets-file <file>`).
   - Line 177: `cd worker && npm run dev` (using `worker/package.json`'s `"dev": "cf dev"`).
2. Audit `scripts/` and `docs/` for bare `cf` commands and update any setup commands found.

### Verification & Regression Tests
- In a clean subshell with no global `cf` on `PATH` (verify `which cf` fails), run `cd worker && npx cf --version` and `npm --prefix worker run dev -- --help` (or verify `npx cf deploy --help` resolves without deploying) to confirm the project-local CLI resolves cleanly.

---

## PS-013 · Pull requests and iOS-only pushes lack repository CI coverage

**Medium · Confirmed · CI / integration tests** — Primary: [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) (near line 8)

### Problem & Root Cause
[.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) is the only workflow in `.github/workflows/`:
- Triggers only on `push: branches: [main]` (with `paths-ignore: ["ios/**", "docs/**", "**/*.md"]`) and `workflow_dispatch`.
- Pull requests trigger **zero** automated checks.
- Pushes that touch only `ios/**` trigger **zero** automated checks (neither `xcodegen` nor `xcodebuild test`).
- Neither PRs nor `main` deploys run `npm run check:devices`, allowing cross-device sync and UI regressions (like PS-002's eraser failure) to reach `main` despite a passing Vitest suite.

### Affected Callers & Edge Cases
- **Reusable workflow or shared check jobs**: Factoring validation into a reusable workflow (e.g. `.github/workflows/ci.yml` with `on: pull_request`, `push` on `main`, and `workflow_call`) lets `deploy.yml` call the same checks (or depend on them) without duplicating install/typecheck/test/build steps.
- **Path filtering for expensive jobs**:
  - **Web / Worker / Bridge checks** (`typecheck`, `npm test`, `npm run lint`, `npm run build`): fast (~1–2 min on `ubuntu-latest`), safe to run on every PR/push (or skip only pure-markdown changes if desired).
  - **Two-device checks (`npm run check:devices`)**: runs on `ubuntu-latest` when `src/**`, `worker/**`, `scripts/two-device/**`, or `package*.json` change. Requires:
    1. Writing disposable `worker/.dev.vars` (`SYNC_SECRET`, `SESSION_SECRET`, `GITHUB_CLIENT_SECRET` matching `scripts/two-device/devices.mjs` defaults).
    2. `npx playwright install --with-deps chromium` (cache Playwright browsers if helpful).
    3. `npm run build`.
    4. Starting `npm run serve:devices` in the background, polling `http://localhost:8787/health` until ready, running the device checks, and killing the background server in an `if: always()` step (uploading failure screenshots `SHOTS=...` as an artifact on failure!).
    5. **Known pre-existing failure**: PS-002 (`ink.mjs` eraser check) is not fixed until Step 11. Check whether `ink.mjs` passes on Linux; if PS-002 still fails before Step 11, either run the passing scripts in the gating job and run `ink.mjs` with a clearly documented follow-up note (to be made gating in Step 11), or verify current status first.
  - **iOS native unit tests (`xcodebuild test`)**: runs on `macos-latest` (or the GitHub-hosted macOS runner image that ships Xcode supporting `deploymentTarget: iOS: "26.0"` from [ios/project.yml](../../ios/project.yml) line 7) when `ios/**` changes (and on `main` pushes touching `ios/**`). Steps:
    1. `brew install xcodegen`
    2. `cd ios && xcodegen` (generates `PadSync.xcodeproj` — note `Config/Local.xcconfig` is gitignored and not needed for simulator tests).
    3. Discover an available iPad simulator UDID via `xcrun simctl list devices available` (avoiding brittle hardcoded simulator names across Xcode updates).
    4. `xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination "platform=iOS Simulator,id=$SIM_ID" CODE_SIGNING_ALLOWED=NO test`
- **Node version**: `deploy.yml` pins `node-version: 26`. Keep Node version consistent across CI and deploy workflows (note `node:sqlite` requires Node ≥ 22.18).

### Implementation Plan
1. Create `.github/workflows/ci.yml` triggered on:
   - `pull_request` (branches: `[main]`)
   - `push` (branches: `[main]`) — without ignoring `ios/**` so iOS-only pushes run native tests!
   - `workflow_call` (so `deploy.yml` can reuse the validation jobs before deploying).
2. Define path-aware jobs in `ci.yml` (using `dorny/paths-filter` or a lightweight `git diff` outputs job):
   - `check`: `npm ci`, `npm --prefix worker ci`, `npm run typecheck`, `npm test`, `npm run build` (runs when web/worker/bridge/config files change).
   - `devices`: runs `serve:devices` + `check:devices` with disposable `worker/.dev.vars`, Playwright Chromium, and screenshot upload on failure (runs when `src/**`, `worker/**`, `scripts/two-device/**`, or lockfiles change).
   - `ios`: installs `xcodegen`, generates `ios/PadSync.xcodeproj`, boots/targets an available iPad Simulator, and runs `xcodebuild ... CODE_SIGNING_ALLOWED=NO test` (runs when `ios/**` changes).
3. Refactor `.github/workflows/deploy.yml` to call/reuse the CI checks (or require `ci.yml` via `workflow_call`) before running `npx cf deploy`, keeping `deploy.yml`'s `paths-ignore` for `ios/**` so iOS-only pushes test iOS without unnecessarily redeploying the Worker.

### Verification & Regression Tests
- Validate workflow YAML syntax locally (e.g. `python3 -c 'import yaml; ...'` or `actionlint` if installed).
- Run the exact commands from each job locally:
  - `npm ci && npm --prefix worker ci && npm run typecheck && npm test && npm run build`
  - `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' CODE_SIGNING_ALLOWED=NO test` (using an available simulator on the local Mac)
- If pushing to a branch/PR is permitted, open representative web, sync, and iOS-only PRs and verify the expected jobs trigger before merge; otherwise record the GitHub Actions run as a pending check in Handoff.

---

## Step-Wide Verification Gate

Before marking Step 02 complete, run:
1. `npm ci && npm --prefix worker ci`
2. `npm run typecheck`
3. `npm test`
4. `npm run build`
5. Clean-shell check of documented `cf` commands (with no global `cf` on `PATH`)
6. `cd ios && xcodegen` + `xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04, macOS arm64, Node 26): `npm ci && npm --prefix worker ci` ✓; `npm run typecheck` ✓; `npm test` ✓ (132 files, 1239 tests); `npm run lint` ✓ (one pre-existing warning, `ink.mjs` unused `t3`); `npm run build` ✓; `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination "platform=iOS Simulator,id=<iPad Pro 11-inch (M5)>" CODE_SIGNING_ALLOWED=NO test` ✓ (131 tests in 36 suites). `actionlint .github/workflows/*.yml` ✓. Pending: an actual GitHub Actions run (nothing pushed from this session).

- [x] PS-072 — Fixed. `.github/workflows/deploy.yml` and the new `ci.yml` install with `npm ci && npm --prefix worker ci` and cache on both `package-lock.json` and `worker/package-lock.json`. `npm --prefix worker ci` exits 0 on the current tree. In a scratch copy of `worker/package.json` + lockfile, changing `zod` to `^3.22.0` without updating the lock makes `npm ci` fail with `EUSAGE` (exit 1). (`"latest"` specifiers are accepted by `npm ci` while the lock matches.)
- [x] PS-082 — Fixed. `README.md` now installs the Worker's tools before `npx cf r2 buckets create …`, deploys with `cd worker && npm ci && npm run deploy -- --secrets-file <file>`, and runs locally with `cd worker && npm ci && npm run dev`. No other bare `cf` commands in `docs/`, `scripts/` or `ios/README.md`. Verified in `env -i` with a PATH holding only `/usr/bin:/bin` and node/npm/npx (`command -v cf` empty): `cd worker && npx --no-install cf --version` → `1.0.0-rc.7`; `npx --no-install cf deploy --help` and `npm run dev -- --help` resolve the local CLI.
- [x] PS-013 — Fixed. New `.github/workflows/ci.yml` runs on pull requests to `main`, on pushes to `main` touching `ios/**` (or itself), on `workflow_dispatch` and via `workflow_call`. A `changes` job diffs against the PR base / push `before` (everything on manual runs, new branches or force pushes) and gates three jobs: `check` (typecheck, test, lint, build), `devices` (disposable `worker/.dev.vars`, Playwright Chromium with deps, `serve:devices`, health wait, the two-device scripts, server stopped in `always()`, screenshots uploaded on failure) and `ios` (`macos-26`, xcodegen, newest available iPad simulator by UDID, `xcodebuild … test`). `deploy.yml` now calls `ci.yml` and deploys only after it passes, keeping its `paths-ignore` and serialized `deploy-worker` concurrency. No secrets are used in `ci.yml`. The change filter was run locally against real commit ranges (docs-only → no devices/ios; the Step 01 commit → web+devices; an iOS commit → ios). `live.mjs` and `ink.mjs` run as a non-gating step (`continue-on-error`) because `ink.mjs` fails on PS-002 and `live.mjs`'s start-following check sits at ≈3030 ms against 3000 ms; **Step 11 must fold them back into the gating step**. Pending: first real Actions run on GitHub, including the Linux device job and the `macos-26` image.

[Previous step](01-portable-local-device-checks.md) · [Next step](03-native-notebook-identity-and-routing.md)
