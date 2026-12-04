# 20 · Renderer and offline asset builds

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens the two build-time asset pipelines that bridge web source code to offline clients: the iPad native app's bundled block renderer (`scripts/build-ios-renderer.mjs` → `ios/PadSync/Renderer/`) and the web app's service-worker precache (`next.config.ts` → `public/sw-assets.js` + `public/sw.js`).

- **Builds on**: [19 · Notebook export fidelity and memory](19-notebook-export-fidelity-and-memory.md) (any changes to shared `SectionContent.tsx` / `StudyBlocks.tsx` / `globals.css` are finalized before locking down the iOS renderer build and freshness check).
- **Depended on by**: All subsequent web/shared-renderer changes and CI deployments (`.github/workflows/deploy.yml`).
- **Cross-cutting invariants & pitfalls**:
  - `ios/PadSync/Renderer/` (`renderer.js`, `renderer.css`, `index.html`, `fonts/`) is committed to git and bundled directly into the iOS Xcode project. Because `scripts/build-ios-renderer.mjs` runs Vite + `@tailwindcss/node` + `@tailwindcss/oxide`, its output must be **byte-for-byte deterministic** across macOS and Linux CI runners before adding a freshness check!
  - Service Worker updates in `public/sw.js` must remain **atomic**: a partially populated cache must never activate, and if a network fetch for a new chunk or shell fails during `install`, the previous `padsync-build-*` cache must remain intact and active.

## Key Files & References

- [scripts/build-ios-renderer.mjs](../../scripts/build-ios-renderer.mjs) — Vite + Tailwind v4 + KaTeX + highlight.js bundle builder for `ios/PadSync/Renderer`
- [ios/renderer/main.tsx](../../ios/renderer/main.tsx) — iOS WKWebView entry point (`padsyncRender`, `padsyncBundle`, `padsyncStudy`)
- [ios/renderer/index.html](../../ios/renderer/index.html) — iOS renderer HTML shell
- [package.json](../../package.json) — root dependencies and npm scripts
- [.github/workflows/deploy.yml](../../.github/workflows/deploy.yml) — CI validation and Cloudflare Worker deploy workflow
- [public/sw.js](../../public/sw.js) — service worker `install`, `activate`, and `fetch` handlers
- [next.config.ts](../../next.config.ts) — `runAfterProductionCompile` generating `public/sw-assets.js`
- [tests/offline-build.test.ts](../../tests/offline-build.test.ts) — tests for `runAfterProductionCompile` / `public/sw-assets.js`
- [tests/bughunt-client-sw-boundaries.test.ts](../../tests/bughunt-client-sw-boundaries.test.ts) — vm-based unit tests for `public/sw.js`

---

## PS-076 · The renderer builder imports packages absent from its direct dependencies

**Medium · Confirmed · Native renderer build** — Primary: [scripts/build-ios-renderer.mjs](../../scripts/build-ios-renderer.mjs) (near line 8)

### Problem & Root Cause
- Lines 8–10 of `scripts/build-ios-renderer.mjs` directly import three packages:
  ```js
  import { compile } from "@tailwindcss/node";
  import { Scanner } from "@tailwindcss/oxide";
  import { build } from "vite";
  ```
- In `package.json`, **none** of `@tailwindcss/node`, `@tailwindcss/oxide`, or `vite` is declared in `dependencies` or `devDependencies`. They only resolve today because npm hoists transitive dependencies of `@tailwindcss/turbopack` (`4.3.3`), `tailwindcss` (`4.3.3`), and `vitest` (`^5.1.0`).
- **Impact**: Any lockfile change, Vitest/Tailwind upgrade, or strict package-manager layout (pnpm / isolated `node_modules`) breaks `scripts/build-ios-renderer.mjs` even when the script itself has not changed.

### Affected Callers & Edge Cases
- `scripts/build-ios-renderer.mjs` is invoked manually today and will be invoked in CI under `PS-077`.
- **Version alignment**:
  - Pin `@tailwindcss/node` and `@tailwindcss/oxide` to the exact same version as `tailwindcss` and `@tailwindcss/turbopack` (`4.3.3` in `package.json`) so Tailwind v4 internals never skew across packages.
  - Pin `vite` to a version range compatible with the installed `vitest` (`^5.1.0`) — check `node_modules/vite/package.json` before editing `package.json` so npm does not install a duplicate nested copy of Vite.

### Implementation Plan
1. Inspect installed versions in `package-lock.json` / `node_modules/{@tailwindcss/node,@tailwindcss/oxide,vite}/package.json`.
2. Add `@tailwindcss/node`, `@tailwindcss/oxide`, and `vite` to `devDependencies` in `package.json` with compatible versions matching the lockfile.
3. Run `npm install` (or `npm install --package-lock-only` if versions already match) to keep `package-lock.json` clean and minimal.
4. Add an npm script in `package.json` (e.g., `"build:ios-renderer": "node scripts/build-ios-renderer.mjs"`).

### Verification & Regression Tests
- Verify `node -e 'const p = require("./package.json"); for (const k of ["@tailwindcss/node", "@tailwindcss/oxide", "vite"]) if (!p.devDependencies[k]) process.exit(1)'` passes.
- Run `npm run build:ios-renderer` and confirm exit code 0 with zero missing-module warnings.
- Verify in a clean install (`npm ci` or isolated check) that `scripts/build-ios-renderer.mjs` only imports Node built-ins and packages listed in `package.json`.

---

## PS-077 · Changes to shared renderer inputs have no automated bundle freshness check

**Medium · Confirmed · Generated native assets** — Primary: [scripts/build-ios-renderer.mjs](../../scripts/build-ios-renderer.mjs) (near line 3)

### Problem & Root Cause
- The comment on line 3 of `scripts/build-ios-renderer.mjs` only lists `SectionContent.tsx, StudyBlocks.tsx, markdown.ts or globals.css`, whereas `ios/renderer/main.tsx` actually imports:
  - `@/components/SectionContent` (which pulls in `StudyBlocks.tsx`, `@/lib/html-page`, `@/lib/markdown`, `@/lib/types`)
  - `@/lib/study-file`, `@/lib/reading`, `@/lib/context`, `@/lib/section-span`
  - `src/app/globals.css`, `ios/renderer/index.html`, `katex`, and `highlight.js`
- Neither `npm test`, `npm run typecheck`, nor `.github/workflows/deploy.yml` ever rebuilds the iOS renderer or verifies that the committed files in `ios/PadSync/Renderer/` match what `scripts/build-ios-renderer.mjs` produces.
- **Impact**: Web source changes to shared rendering or Ask-bundle logic silently drift from the committed native `ios/PadSync/Renderer/` bundle until someone manually remembers to regenerate it.

### Affected Callers & Edge Cases
- `.github/workflows/deploy.yml` currently has `paths-ignore: ["ios/**", "docs/**", "**/*.md"]`. When a web file like `src/components/SectionContent.tsx` or `src/lib/context.ts` changes, the workflow runs, so adding a freshness check step there catches web-side drift automatically.
- **Cross-platform determinism**:
  - `scanner.scan()` in `@tailwindcss/oxide` may return candidates in filesystem-dependent order unless sorted or canonicalized; `compiler.build(candidates)` itself is generally deterministic for a fixed candidate set, so verify by running `scripts/build-ios-renderer.mjs` twice (and comparing against committed `ios/PadSync/Renderer/`). Sorting `scanner.scan()` (`[...scanner.scan()].sort()`) before `compiler.build(...)` removes any OS directory-order nondeterminism.
  - Check `ios/PadSync/Renderer/fonts/` copy behavior (`cp` filter) and ensure no stray `.DS_Store` or OS-specific files enter comparison.
  - Running a freshness check must **not** dirty the working tree — build into a temporary directory (e.g., via `--out <tmpDir>` or `--check` flag on `scripts/build-ios-renderer.mjs`) and compare every emitted file's bytes and file list against `ios/PadSync/Renderer/`.

### Implementation Plan
1. **Make `scripts/build-ios-renderer.mjs` deterministic and add a `--check` mode**:
   - Sort `scanner.scan()` before passing to `compiler.build(...)`.
   - Support `--check`: build into `mkdtemp(path.join(os.tmpdir(), "padsync-ios-renderer-"))`, recursively list relative file paths in both the temp output and `ios/PadSync/Renderer/`, compare the file sets and exact file contents (`Buffer.equals`), clean up the temp dir in `finally`, and exit non-zero with a clear diff message (`Run "npm run build:ios-renderer" and commit ios/PadSync/Renderer/`) if anything differs.
   - Update the header comment in `scripts/build-ios-renderer.mjs` to accurately reflect all shared inputs (or point to `ios/renderer/main.tsx`'s import graph).
2. **Expose npm scripts in `package.json`**:
   - `"build:ios-renderer": "node scripts/build-ios-renderer.mjs"`
   - `"check:ios-renderer": "node scripts/build-ios-renderer.mjs --check"`
3. **Wire into CI (`.github/workflows/deploy.yml`)**:
   - Add a step (e.g., `Check iOS renderer bundle`) running `npm run check:ios-renderer` alongside `Typecheck` and `Test` so stale generated assets fail validation.
   - Note: if `ios/PadSync/Renderer/` is currently out of sync with HEAD, regenerate it once with `npm run build:ios-renderer` and verify `--check` passes cleanly.

### Verification & Regression Tests
- Run `npm run check:ios-renderer` on a clean tree → exits 0.
- Temporarily touch an imported module (e.g., add a visible string/class in `src/components/SectionContent.tsx` or `src/lib/context.ts`), run `npm run check:ios-renderer` → verify it exits non-zero and names the drifted file(s); revert the temporary edit and confirm exit 0 again.
- Optionally add a unit test (e.g., `tests/ios-renderer-build.test.ts`) that verifies `--check` fails against a mutated temp copy of `Renderer/` and passes against a fresh build.

---

## PS-010 · A rebuild forces a reload of every precached asset

**Medium · Confirmed · Offline updates** — Primary: [public/sw.js](../../public/sw.js) (near line 12)

### Problem & Root Cause
- In `next.config.ts` (lines 13–25), `runAfterProductionCompile` writes `public/sw-assets.js` with `cache: "padsync-build-" + randomUUID()` and the sorted list of `/_next/static/(immutable/)?(chunks|media)/*` files (106 static files totaling ~5.42 MB uncompressed in the audited build).
- In `public/sw.js` (lines 9–14), the `install` handler opens the new `CACHE` and unconditionally fetches **every** URL in `OFFLINE_FILES` with `{ cache: "reload" }`:
  ```js
  self.addEventListener("install", event => {
    event.waitUntil(caches.open(CACHE).then(cache =>
      cache.addAll(OFFLINE_FILES.map(url => new Request(url, { cache: "reload" }))),
    ));
  });
  ```
- **Impact**: Even when a deploy changes only one chunk, every returning browser/iPad PWA re-requests all 100+ unchanged content-hashed `/_next/static/` assets with `cache: "reload"`, bypassing both the browser HTTP cache and the previous `padsync-build-*` CacheStorage entries.

### Affected Callers & Edge Cases
- `public/sw.js` is tested via `tests/bughunt-client-sw-boundaries.test.ts` (which mocks `caches`, `Request`, `fetch`, `self`, `URL` inside `node:vm`'s `runInNewContext`). **Check that mock!** Currently `tests/bughunt-client-sw-boundaries.test.ts` provides `caches: { match, open }` and does NOT mock `caches.keys` or `caches.delete` yet — update the test harness mock alongside `public/sw.js` so existing assertions stay green and new reuse assertions are covered.
- **Which URLs are safe to copy from a previous cache?**
  - **Immutable (`assets` from `self.padSyncBuild.assets`, all under `/_next/static/`)**: Next.js hashes chunk and media filenames by content, so an identical `/_next/static/...` pathname in an existing `padsync-build-*` cache is byte-identical. Copy it into the new `CACHE` (`cache.put(url, hit.clone())`) only if `hit.ok` (status 200).
  - **Mutable (`SHELL` and `APP_METADATA`)**: HTML shells (`/`, `/notebook`, `/cards`, `/sources`, `/settings`, `/pencil-test`, `/pencil-lab`) and metadata (`/manifest.webmanifest`, `/icon.png`, `/apple-icon.png`) are **not** content-hashed and MUST always be fetched fresh with `{ cache: "reload" }` so the new HTML references the new build's chunks!
- **Atomicity on failure**:
  - Previously, `cache.addAll(...)` was atomic. When copying some entries via `cache.put` and fetching others, wrap the entire `install` populate sequence in `try { ... } catch (err) { await caches.delete(CACHE); throw err; }` so a mid-install network failure never leaves a half-populated `CACHE` behind and never retires the previous working build.
- **Response validation**:
  - When fetching uncached URLs individually (or via `cache.addAll(toFetch)`), ensure non-OK HTTP responses (`!res.ok`) reject the install (note: `cache.addAll` already rejects on non-2xx responses; if using `fetch` + `cache.put`, explicitly check `if (!res.ok) throw new Error(...)`).
- **Concurrency**:
  - Limit or batch `cache.put` / `fetch` cleanly (e.g., reuse `cache.addAll(toFetch.map(url => new Request(url, { cache: "reload" })))` for the uncached URLs after copying immutable hits from prior `padsync-build-*` caches!). Using `cache.addAll` for the uncached subset preserves native concurrency and status checks while avoiding redundant network requests for already-cached immutable assets.

### Implementation Plan
1. Update `public/sw.js`'s `install` listener:
   - List existing build cache keys via `(await caches.keys()).filter(k => k !== CACHE && k.startsWith("padsync-build-"))` (and open them).
   - Partition `OFFLINE_FILES`:
     - All `SHELL` and `APP_METADATA` URLs always go into `toFetch`.
     - For each immutable URL in `assets`, check previous `padsync-build-*` caches via `prevCache.match(url, { ignoreVary: true })`. If a `200`/`.ok` response is found, copy it into the new `CACHE` (`await cache.put(url, hit.clone())`); otherwise add `url` to `toFetch`.
   - Call `await cache.addAll(toFetch.map(url => new Request(url, { cache: "reload" })))`.
   - Wrap the entire `install` body in `try / catch` that deletes `CACHE` (`await caches.delete(CACHE)`) before rethrowing so failed updates remain completely atomic.
2. Keep `activate` deleting old `padsync-build-*` caches (and legacy `padsync-v2`) only **after** the new worker activates, so currently open tabs continue using their build until reload.
3. Update `tests/bughunt-client-sw-boundaries.test.ts` to provide `caches.keys` and `caches.delete` in its mock environment and add tests for:
   - Successive install with 1 changed chunk and N unchanged chunks: unchanged `/_next/static/` chunks are copied via `put` from the prior `padsync-build-*` cache and **not** requested in `addAll`; changed chunks, `SHELL`, and `APP_METADATA` **are** requested in `addAll` with `{ cache: "reload" }`.
   - Failed install (e.g., `addAll` rejects): `caches.delete(CACHE)` is called and the previous cache is untouched.
   - Offline navigation after activation still serves `/notebook` from the new `CACHE`.

### Verification & Regression Tests
- Run `npx vitest run tests/bughunt-client-sw-boundaries.test.ts tests/offline-build.test.ts`.
- Run `npm run build` and verify `public/sw-assets.js` is emitted cleanly and `public/sw.js` syntax is valid.

---

## Step-Wide Verification Gate

Run before marking Step 20 complete:
```bash
npm run typecheck
npm run check:ios-renderer
npx vitest run tests/offline-build.test.ts tests/bughunt-client-sw-boundaries.test.ts
npm test
npm run build
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run check:ios-renderer` ✓ ("ios/PadSync/Renderer is up to date"); `npx vitest run tests/offline-build.test.ts tests/bughunt-client-sw-boundaries.test.ts` ✓ (9 tests); `npm test` ✓ (142 files, 1,337 tests); `npm run lint` ✓; `npm run build` ✓ (emits `public/sw-assets.js`; `node --check public/sw.js` ✓). The renderer bundle was regenerated, so the native suite ran too: `cd ios && xcodegen && xcodebuild … test` ✓ (187 tests).

- [x] PS-076 — Fixed. `package.json` declares `@tailwindcss/node` 4.3.3 and `@tailwindcss/oxide` 4.3.3 (the `tailwindcss` / `@tailwindcss/turbopack` version) and `vite` ^8.3.8 (the installed copy, inside vitest 5.1's `^6.4 || ^7 || ^8` range) as devDependencies, with `build:ios-renderer` and `check:ios-renderer` scripts. `npm install --package-lock-only` recorded them without adding or changing any installed version (the lockfile diff is the three root entries, `peer` flags and bundled wasm metadata). `scripts/build-ios-renderer.mjs` imports only Node built-ins and those three packages. `npm run build:ios-renderer` exits 0 with no warnings (the bundler's "use client" directive notice is filtered; any other warning still prints).
- [x] PS-077 — Fixed. The build is a function (`buildRenderer(out)`), Tailwind candidates are sorted, and dotfiles never enter the font copy or the comparison. `--check` builds into a `mkdtemp` folder, compares file lists and bytes with `ios/PadSync/Renderer` (`compareRenderers`), removes the folder, and exits 1 naming each missing, extra or out-of-date file. The header lists the real inputs. CI (`.github/workflows/ci.yml`, the `check` job that deploy.yml also runs) runs `npm run check:ios-renderer`, and the job now also runs when only `ios/renderer/` or `ios/PadSync/Renderer/` changed. The committed bundle was stale (globals.css rules for chat and cards, and renderer.js); it was rebuilt. Checks: two builds in a row are byte-identical; the check passes on the rebuilt tree; adding a class in `SectionContent.tsx` makes it fail with "out of date: renderer.js", and reverting passes again; appending to the committed `index.html` → exit 1, restored → exit 0; `tests/ios-renderer-build.test.ts` covers the comparison (dotfiles ignored; missing, extra and changed files named) ✓. Pending: the first CI run on Linux confirms the macOS-built bundle matches a Linux build byte for byte (nothing in the output names a path or depends on listing order, but it hasn't been run on Linux here).
- [x] PS-010 — Fixed. `public/sw.js` `install` copies each `/_next/static/` asset that an earlier `padsync-build-*` cache holds with an OK response into the new cache, and `addAll`s (with `cache: "reload"`) only the shell pages, app metadata and assets no earlier build has. Any failure deletes the new cache before rethrowing, so the previous build stays in use; `activate` still retires old builds only once the new worker takes over. `tests/bughunt-client-sw-boundaries.test.ts` now runs the worker against a CacheStorage fake with named caches and `keys`/`delete`: 8 unchanged chunks are copied (not fetched); the changed chunk, one whose old copy was a 500, the 7 shell pages and the 3 metadata files are fetched with `reload`; the old cache is untouched until activation; a failed fetch deletes the new cache and leaves the old one whole; after activation the old build is gone, another app's cache stays, clients are claimed, and `/notebook?id=…` is served from the new cache ✓.

[Previous step](19-notebook-export-fidelity-and-memory.md) · [Next step](21-course-scans-and-extraction.md)
