# 01 · Portable local device checks

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

padSync's cross-device features (scroll following, side-panel sync, live ink, sub-agent cards, phone-as-remote cards) must be verified with two signed-in clients against a local Worker (`npm run check:devices`). Right now, the local runner in `scripts/two-device/` has five reliability and portability defects: it can proxy to the wrong `workerd` process, scan the entire IndexedDB store and leak handles while polling ink, fail to locate Chromium outside Apple Silicon macOS, claim stale jobs left over from earlier runs, and leave mutated sync-timing settings behind.

This is **Step 01** because **Step 02** wires `npm run check:devices` into CI on Linux (`ubuntu-latest`) and **Step 06** / **Step 30** build native-to-web sync tests on top of `scripts/two-device/`. Make the local runner deterministic, isolated, and portable first so every subsequent sync regression check is trustworthy.

**Cross-cutting invariants:**
- Running `npm run check:devices` twice in a row against the same local `worker/.cloudflare` state must pass both times and leave room `sync_settings` identical before and after each run (including after an injected failure).
- Do not break existing CLI overrides (`PORT`, `BASE`, `CHROME`, `SESSION_SECRET`, `HEADED`, `SHOTS`, `FOLLOW_MS`, `LIVE_INK_MS`).

## Key Files & References

- [scripts/two-device/serve.mjs](../../scripts/two-device/serve.mjs) — local Worker builder, `vite preview` spawner, `workerd` discovery, and HTTP/WebSocket proxy
- [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) — Chromium discovery, signed `padsync_session` cookie minting, and Playwright profile lifecycle
- [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) — two-device drawing and erasing latency/persistence check
- [scripts/two-device/cards.mjs](../../scripts/two-device/cards.mjs) — phone-as-remote card proposal, review, and approval check
- [scripts/two-device/live.mjs](../../scripts/two-device/live.mjs) — live scroll-following smoothness and `"Sent to AI"` tracking check
- [scripts/two-device/subagents.mjs](../../scripts/two-device/subagents.mjs) — sub-agent card sync check (reference for its existing workaround for leftover jobs)
- [scripts/two-device/cards-phone.mjs](../../scripts/two-device/cards-phone.mjs) — standalone phone cards check (reference for indexed IDB reads and `db.close()`)
- [scripts/two-device/README.md](../../scripts/two-device/README.md) — setup and usage documentation for the two-device harness
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie schema and IndexedDB compound indexes (`[notebookId+kind]`, `[parentId+kind+deleted]`)
- [worker/src/api/account.ts](../../worker/src/api/account.ts) — `GET /api/sync-config` and `PUT /api/sync-config` validation (`SYNC_FIELDS`)
- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — `jobs.claim` oldest-first job selection query
- [package.json](../../package.json) — `serve:devices` and `check:devices` scripts

---

## PS-017 · The local Worker proxy can choose an unrelated workerd process

**Low · Confirmed · Device test tooling** — Primary: [scripts/two-device/serve.mjs](../../scripts/two-device/serve.mjs) (near line 38)

### Problem & Root Cause
`serve.mjs` spawns `npx vite preview --port <PORT+1> --strictPort` inside `worker/`, then calls `findWorkerd()` (lines 34–45) to locate the underlying `workerd` port so it can proxy HTTP and WebSocket upgrades directly (bypassing Vite preview's lack of WS upgrade support).

`findWorkerd()` runs:
```js
execFileSync("lsof", ["-nP", "-a", "-c", "workerd", "-iTCP", "-sTCP:LISTEN"], { encoding: "utf8" })
```
and returns the **first** `127.0.0.1:<port>` across the entire machine whose `GET /health` returns `{ ok: true }`. It never restricts discovery to processes descended from the `vite` child (`vite.pid`) that `serve.mjs` just spawned. When two checkouts or worktrees run `serve:devices` concurrently (even on different `PORT` values), the second proxy can silently bind to the first checkout's `workerd`, serving stale `out/` assets and mutating the wrong `worker/.cloudflare` Durable Object and R2 state.

### Affected Callers & Edge Cases
- **Process hierarchy**: `npx vite preview` spawns `vite` which spawns `@cloudflare/vite-plugin`'s `miniflare`/`workerd` child (often 2–3 levels below `vite.pid`). Walking only direct children (`ppid === vite.pid`) is insufficient; you must walk the full descendant tree of `vite.pid`.
- **Portability (Linux & macOS)**: `serve.mjs` must also work on `ubuntu-latest` in CI (Step 02). `lsof` may not be installed or may behave slightly differently on Linux; `ps -eo pid=,ppid=,comm=` + `lsof -nP -a -p <pids> -iTCP -sTCP:LISTEN` (with an `ss`/`/proc` fallback or `lsof` check) is much safer than `-c workerd` globally.
- **Shutdown cleanup**: Lines 18–21 call `vite.kill()`, which on POSIX only signals `npx`, potentially leaving `vite` and `workerd` orphaned. Spawning `vite` with `detached: true` (own process group) and killing `-vite.pid` on `SIGINT`/`SIGTERM`/`exit` prevents stray `workerd` processes from accumulating.
- **Multiple listening ports**: A single `workerd` process can listen on both an inspector port and the Worker HTTP port; keep the `healthy(p)` (`GET /health` -> `{ ok: true }`) filter after restricting PIDs to `vite`'s descendants.

### Implementation Plan
1. Spawn `vite` with `detached: true` (or track its process group) and ensure `stop()` / `exit` terminates the entire process group (`process.kill(-vite.pid, "SIGTERM")` wrapped in `try/catch`).
2. Add a `descendantPids(rootPid)` helper using `ps -eo pid=,ppid=` (works identically on macOS and Linux) that BFS-collects all descendant PIDs of `vite.pid`.
3. In `findWorkerd()`, collect listening `127.0.0.1:<port>` ports owned **only** by `descendantPids(vite.pid)` (e.g. `lsof -nP -a -p <commaPids> -iTCP -sTCP:LISTEN`, returning `[]` if `descendantPids` is empty). Probe `healthy(p)` only on those ports.
4. Keep the existing retry loop (up to 120 × 500 ms) and also fail fast if `vite` exits prematurely.

### Verification & Regression Tests
- Start checkout A with `PORT=8787 npm run serve:devices` and a second isolated checkout/worktree B (with a distinguishing marker in `out/` or its own `worker/.cloudflare`) with `PORT=8797 npm run serve:devices`.
- Verify the logged `workerd :<port>` differs between A and B, and confirm requests to `http://localhost:8787` and `http://localhost:8797` each serve their own build and isolated Durable Object state.
- Press Ctrl-C (or send `SIGTERM`) to each proxy and confirm its child `workerd` process exits (`pgrep -f workerd` shows no orphan).

---

## PS-020 · Polling ink persistence scans all entities and leaves database handles open

**Low · Confirmed · Test performance** — Primary: [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) (near line 30)

### Problem & Root Cause
In `scripts/two-device/ink.mjs` lines 28–31:
```js
const strokes = (page) => page.evaluate((nb) => new Promise((ok) => {
  const r = indexedDB.open("padsync");
  r.onsuccess = () => { const q = r.result.transaction("entities").objectStore("entities").getAll(); q.onsuccess = () => ok(q.result.filter((e) => e.kind === "stroke" && e.notebookId === nb).map((e) => ({ id: e.id, deleted: !!e.deleted }))); };
}), notebook);
```
Every 200 ms poll via `until(...)` opens a brand-new `IDBDatabase` connection, reads **every row in the `entities` store** (all notebooks, sections, cards, review states, and strokes across the entire test room), filters them in JS, and **never calls `r.result.close()`**.

In a test room that accumulates notebooks across runs, every poll decodes and allocates unrelated entities, inflating measured ink sync latency and leaving dozens of open `IDBDatabase` handles per page (which can also block future IndexedDB version upgrades).

### Affected Callers & Edge Cases
- **Index availability**: In [src/lib/db.ts](../../src/lib/db.ts) lines 19, 27, 33, Dexie defines the compound index `[notebookId+kind]` on `entities` in all schema versions (v1–v3). In raw IndexedDB, Dexie creates an index literally named `"[notebookId+kind]"` keyed by `[notebookId, kind]`.
- **Error & rejection handling**: The current `new Promise((ok) => ...)` has no `onerror` / `onabort` handler, so an IDB error hangs `until(...)` until timeout instead of surfacing immediately.
- **Database not yet created**: If `strokes(page)` runs before Dexie finishes creating the `"padsync"` database or its object stores, `transaction("entities")` would throw; guard with `if (!db.objectStoreNames.contains("entities")) { db.close(); return ok([]); }`.
- **Reference pattern**: Compare [scripts/two-device/cards-phone.mjs](../../scripts/two-device/cards-phone.mjs) lines 64–70, which uses `.index("kind").getAll(k)` and explicitly calls `db.close()`.

### Implementation Plan
1. Update `strokes(page)` in `scripts/two-device/ink.mjs` to query the `"[notebookId+kind]"` index directly:
   ```js
   const store = db.transaction("entities", "readonly").objectStore("entities");
   const q = store.index("[notebookId+kind]").getAll([nb, "stroke"]);
   ```
2. Always call `db.close()` in both `q.onsuccess` and `q.onerror` (or reuse a single page-scoped handle that is explicitly closed in teardown, though closing per poll on an indexed query of ~1–10 strokes is already sub-millisecond and leak-free).
3. Reject or cleanly resolve on `r.onerror` / `q.onerror` and handle the case where `"entities"` store does not exist yet.
4. Keep the returned shape `Array<{ id: string, deleted: boolean }>` identical so all assertions in `ink.mjs` remain unchanged.

### Verification & Regression Tests
- Seed the local room with several unrelated notebooks containing hundreds of sections/strokes (or run `check.mjs` + `live.mjs` first), then run `node scripts/two-device/ink.mjs`.
- Instrument or inspect the query in `ink.mjs` to confirm it queries the `"[notebookId+kind]"` index, returns only strokes for `notebook`, closes the `IDBDatabase` handle on every call, and keeps poll latency flat regardless of unrelated entities in the room.

---

## PS-079 · Chromium discovery only recognizes an Apple Silicon macOS installation

**Low · Confirmed · Device test portability** — Primary: [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) (near line 16)

### Problem & Root Cause
In `scripts/two-device/devices.mjs` lines 14–23:
```js
function chrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const cache = path.join(os.homedir(), "Library/Caches/ms-playwright");
  const dirs = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort((a, b) => Number(b.slice(9)) - Number(a.slice(9))) : [];
  for (const d of dirs) {
    const app = path.join(cache, d, "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    if (existsSync(app)) return app;
  }
  throw new Error("No Chromium found: set CHROME, or run `npx playwright install chromium` once.");
}
```
With `CHROME` unset, it hardcodes macOS's `~/Library/Caches/ms-playwright` path and the `chrome-mac-arm64` binary. On Linux (`~/.cache/ms-playwright` or `$PLAYWRIGHT_BROWSERS_PATH` with `chrome-linux/chrome` or `chrome-linux64/chrome`) and Intel macOS (`chrome-mac-x64` / `chrome-mac`), a valid `npx playwright install chromium` installation is reported as missing.

### Affected Callers & Edge Cases
- `playwright-core` is already imported at line 3 (`import { chromium } from "playwright-core";`). `chromium.executablePath()` automatically resolves the right OS, architecture, and `PLAYWRIGHT_BROWSERS_PATH` for the installed `playwright-core` revision.
- **Version drift in local cache**: Developers sometimes have a newer or slightly different `chromium-<rev>` folder in Playwright's cache (e.g. installed by a global or newer `npx playwright install chromium`) than the exact revision `playwright-core@1.57.0` expects. Checking `chromium.executablePath()` **first** (after `process.env.CHROME`) and only falling back to scanning the OS-appropriate Playwright cache directory (`$PLAYWRIGHT_BROWSERS_PATH`, `~/Library/Caches/ms-playwright` on `darwin`, `$XDG_CACHE_HOME/ms-playwright` or `~/.cache/ms-playwright` on `linux`) with architecture-aware relative paths handles both clean CI installs and local caches.
- **Explicit override**: If `process.env.CHROME` is set, return it (and optionally check `existsSync` with a clear error if the override path doesn't exist).

### Implementation Plan
1. Refactor `chrome()` in `scripts/two-device/devices.mjs`:
   - If `process.env.CHROME` is set, return `process.env.CHROME`.
   - Next, try `const builtIn = chromium.executablePath(); if (builtIn && existsSync(builtIn)) return builtIn;`.
   - As a fallback when the exact revision isn't present, scan the platform cache root (`process.env.PLAYWRIGHT_BROWSERS_PATH` ?? macOS `Library/Caches/ms-playwright` / Linux `.cache/ms-playwright`) for `chromium-*` directories (newest first) and check platform-appropriate executable paths (`chrome-mac-arm64/...`, `chrome-mac-x64/...`, `chrome-mac/...`, `chrome-linux/chrome`, `chrome-linux64/chrome`).
   - Throw the actionable error if none exists.
2. Export `chrome` (or a small helper) if useful for unit-testing path resolution.

### Verification & Regression Tests
- Run `CHROME= node scripts/two-device/check.mjs` on macOS (verify `chromium.executablePath()` resolves and launches cleanly).
- Verify on Linux (or in a unit test mocking `process.platform`, `process.arch`, and `chromium.executablePath()`) that `chrome()` resolves Playwright's Linux Chromium binary without `CHROME` set and still honors `CHROME=/custom/path`.

---

## PS-080 · Cards test can claim a queued job belonging to an earlier run

**Medium · Confirmed · Device test isolation** — Primary: [scripts/two-device/cards.mjs](../../scripts/two-device/cards.mjs) (near line 37)

### Problem & Root Cause
In `scripts/two-device/cards.mjs` lines 34–40:
```js
const { token } = await post("/api/tokens", { name: "Card remote check" });
const { thread } = await post("/api/chat/threads", { notebookId: "cards:" + notebook, agent: "antigravity", title: notebook });
const { turn } = await post("/api/chat/threads/" + thread.id + "/turns", { question: "Propose cards", files: [], uploads: [] });
const { job } = await post("/api/bridge/claim", { agents: ["antigravity"], features: ["chat"] }, token);
assert.equal(job?.id, turn.jobId);
```
In [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) lines 454–464, `jobs.claim` selects the oldest eligible queued/stale job across the entire room (`order by created_at, rowid limit 1`). Because all two-device scripts share the same local Durable Object room (`allowedLogin(env)` = `"pclk"` in [worker/src/api/router.ts](../../worker/src/api/router.ts) line 33), any leftover queued/stale `antigravity` chat job from an earlier aborted run or another test is claimed first, causing `assert.equal(job?.id, turn.jobId)` to fail AND mutating that unrelated job's status to `running`.

Note that `scripts/two-device/subagents.mjs` lines 44–50 worked around this by draining and failing all older jobs with `status: "error"`, which is destructive and violates the regression requirement that older jobs remain untouched.

### Affected Callers & Edge Cases
- **Regression requirement**: The verification explicitly requires seeding an older eligible `antigravity` chat job in the room, running `cards.mjs`, and verifying that the older job remains untouched (still `queued`, unclaimed).
- **Production safety**: If you solve this by scoping claims (e.g., an optional `notebookId` or `jobId` filter on `/api/bridge/claim`, or isolating the room per run via a local-only room selector or per-run Durable Object), be careful not to weaken production auth or break real bridge claims in [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) and [tests/worker-api-bridge.test.ts](../../tests/worker-api-bridge.test.ts).
- **Comparison of approaches**:
  - **Option A (isolated room per run)**: Allow `serve.mjs` / local dev to isolate each suite run's room, OR
  - **Option B (optional claim scoping in `jobs.claim` / `bridge.ts`)**: Support an optional `notebookId` (or `notebookIds`) filter in `POST /api/bridge/claim` (validated via Zod in `worker/src/api/bridge.ts` and filtered in `worker/src/api/jobs.ts` line 455 with `and notebook_id = ?` when provided). This cleanly partitions claims by `notebookId: "cards:" + notebook` (which already contains a unique timestamp/run ID) so `cards.mjs` (and `subagents.mjs`!) only claims its own run's job while leaving any pre-existing queued jobs completely untouched!
  - Option B is minimal, works even against a long-lived local `serve:devices` instance (which is how developers and `npm run check:devices` run the scripts), has zero impact on production bridges (which omit the optional field), and directly satisfies the seeded-older-job test in the same room.

### Implementation Plan
1. Inspect `worker/src/api/bridge.ts` (claim schema and handler) and `worker/src/api/jobs.ts` (`claim` op, lines 441–475).
2. Add an optional `notebookId?: string` filter to the claim schema and `jobs.claim` SQL `WHERE` clause (only applied when `a.notebookId` is provided).
3. Update `scripts/two-device/cards.mjs` line 37 to pass `notebookId: "cards:" + notebook` in the `/api/bridge/claim` body.
4. Optionally update `scripts/two-device/subagents.mjs` lines 45–50 to pass `notebookId: id` as well instead of destructively marking older jobs as `"error"`.
5. Add a Vitest unit test in [tests/worker-api-bridge.test.ts](../../tests/worker-api-bridge.test.ts) confirming that claiming with `notebookId` selects only the matching job and leaves an older eligible job in another notebook `queued` and untouched.

### Verification & Regression Tests
- Unit test: `npx vitest run tests/worker-api-bridge.test.ts` covering scoped claim leaving an older job untouched.
- End-to-end check: Against a running `serve:devices`, seed an older eligible `antigravity` chat turn in another notebook (`POST /api/chat/threads` + `POST /api/chat/threads/:id/turns`), run `node scripts/two-device/cards.mjs`, verify it passes, and query the older turn (`GET /api/chat/threads/:id`) to confirm its status is still `queued` and `claimedBy` is null.

---

## PS-081 · Timing tests leave the local room’s sync settings changed

**Low · Confirmed · Device test isolation** — Primary: [scripts/two-device/live.mjs](../../scripts/two-device/live.mjs) (near line 18)

### Problem & Root Cause
Both [scripts/two-device/live.mjs](../../scripts/two-device/live.mjs) (lines 18–23) and [scripts/two-device/ink.mjs](../../scripts/two-device/ink.mjs) (lines 15–20) execute `PUT ${BASE}/api/sync-config` at top level before entering `try { ... } finally { ... }`:
- `live.mjs` sets `{ followMs, liveInkMs: 33, debounceMs: 50, editSyncMs: 0 }`.
- `ink.mjs` sets `{ liveInkMs: ..., debounceMs: 50, editSyncMs: 0, followMs: 33 }`.

Neither script reads the prior configuration nor restores it on exit, so the local room's `sync_settings` row remains permanently altered for subsequent manual testing or timing runs.

### Affected Callers & Edge Cases
- **Subtle API trap in [worker/src/api/account.ts](../../worker/src/api/account.ts) lines 186–196**:
  - `GET /api/sync-config` returns `{ ...syncConfig, admin: isAdmin(ctx.caller!.login) }`.
  - `PUT /api/sync-config` **rejects unknown keys with HTTP 400** (`Object.keys(body).some(key => !Object.hasOwn(SYNC_FIELDS, key) ...)`).
  - Therefore, a teardown helper MUST strip `admin` (keep only the numeric `SyncConfig` fields: `debounceMs`, `visiblePollMs`, `hiddenPollMs`, `retryBaseMs`, `liveInkMs`, `editSyncMs`, `followMs`) before `PUT`ting the original config back!
- **Failure before `try` or during `devices()`**: Currently the `PUT` happens before `await devices()` and before `try { ... } finally { ... }`. If `devices()` throws (e.g. Chromium fails to launch) or `importFile` throws, restoration would be skipped unless the config save/update/restore wraps the entire run (including `devices()`).
- **Signal handling**: Registering restoration inside `finally` covers normal exits and thrown errors; also make sure restoration errors in `finally` are logged without masking the original test failure.

### Implementation Plan
1. Add a shared helper in [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs), e.g. `withSyncConfig(patch, fn)` (or `saveAndSetSyncConfig(patch)` returning an async `restore()` function):
   - Fetches `GET ${BASE}/api/sync-config` with `cookie: padsync_session=${sessionToken()}`.
   - Extracts only valid `SyncConfig` fields (dropping `admin` and any non-number keys).
   - Calls `PUT ${BASE}/api/sync-config` with `patch` and asserts `res.ok`.
   - In `finally`, `PUT`s the saved fields back to `${BASE}/api/sync-config` and asserts/logs if restoration fails.
2. Wrap the bodies of both `scripts/two-device/live.mjs` and `scripts/two-device/ink.mjs` using this helper so the `PUT` happens inside the protected block and restoration is guaranteed on both pass and failure.

### Verification & Regression Tests
- Fetch `GET http://localhost:8787/api/sync-config` before and after running `node scripts/two-device/live.mjs` and `node scripts/two-device/ink.mjs` and assert the JSON payloads match field-for-field.
- Inject a failure mid-run (e.g. bad assertion or thrown error inside `try`), confirm the script exits non-zero, and verify `GET http://localhost:8787/api/sync-config` still matches the pre-run configuration.

---

## Step-Wide Verification Gate

Before marking Step 01 complete, run:
1. `npm run typecheck`
2. `npm test` (confirm `tests/worker-api-bridge.test.ts` and all existing suites pass)
3. `npm run build` and start `npm run serve:devices`
4. Run `GET /api/sync-config`, execute `node scripts/two-device/check.mjs`, `node scripts/two-device/live.mjs`, `node scripts/two-device/cards.mjs`, `node scripts/two-device/subagents.mjs`, and `node scripts/two-device/ink.mjs` twice against the same local `worker/.cloudflare`, and verify `GET /api/sync-config` is unchanged before and after. *(Note: if PS-002's eraser assertion in `ink.mjs` still fails prior to Step 11, record that explicitly while confirming PS-020 and PS-081 pass.)*

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04, macOS arm64): `npm run typecheck` ✓; `npm test` ✓ (132 files, 1239 tests); `npm run build` ✓; `npm run serve:devices` ✓. `check`, `live`, `cards`, `subagents`, `ink` were each run twice against the same `worker/.cloudflare`; `GET /api/sync-config` was identical before and after every script, on both passes. Pre-existing failures, identical with the HEAD versions of the scripts: `ink.mjs` eraser checks (3 ✗: PS-002, Step 11) and `live.mjs` "Mac starts following … straight after opening" (≈3030 ms against a 3000 ms bound). Not run: Linux (CI, Step 02).

- [x] PS-017 — Fixed. `scripts/two-device/serve.mjs` spawns `vite preview` in its own process group (`detached`), kills the whole group on SIGINT/SIGTERM/exit, and looks for workerd only among the descendants of that vite (`descendantPids` over `ps -A -o pid=,ppid=`), reading their listening ports with `lsof -a -p` or, without lsof, `/proc/<pid>/fd` + `/proc/net/tcp`; vite's own port (it proxies `/health` but drops upgrades) is skipped; discovery fails fast if vite exits. Helpers in `scripts/two-device/lib.mjs`, unit-tested in `tests/two-device-harness.test.ts`. Verified: this checkout on `PORT=8787` (workerd :50919) and a second worktree with an `out/marker-b.html` marker on `PORT=8797` (workerd :50929) ran together; `/marker-b.html` served `CHECKOUT-B-MARKER` only on 8797 (404 on 8787). SIGTERM to B's `serve.mjs` stopped its npx, node and workerd (`ps` on its three descendants: none left); A's workerd stayed up.
- [x] PS-020 — Fixed. `strokes()` in `scripts/two-device/ink.mjs` reads `index("[notebookId+kind]").getAll([nb, "stroke"])` in a readonly transaction, closes the handle on success and error, rejects on open/query errors, and returns `[]` before the `entities` store exists. Same `{ id, deleted }` shape. Verified by two `ink.mjs` runs (stroke-saved checks pass at ≈1.2 s, same as before; the room holds dozens of earlier check notebooks). No before/after latency benchmark beyond that.
- [x] PS-079 — Fixed. `chrome()` in `scripts/two-device/devices.mjs` uses `findChrome` (`lib.mjs`): `$CHROME` (error if the path doesn't exist), then `chromium.executablePath()`, then the newest `chromium-<rev>` in the platform's Playwright cache (`PLAYWRIGHT_BROWSERS_PATH`, `~/Library/Caches`, `$XDG_CACHE_HOME`/`~/.cache`, `%LOCALAPPDATA%`) with arch-aware binaries (mac arm64/x64, linux64/arm64, win64). Unit tests cover Linux, Intel Mac, overrides and the missing case. Verified: the whole suite ran with `CHROME=` unset on macOS. Pending: a real Linux launch (Step 02 CI).
- [x] PS-080 — Fixed. `POST /api/bridge/claim` takes an optional `notebookId` (1–200 chars, `worker/src/api/bridge.ts`), and `jobs.claim` adds `and notebook_id = ?` only when given (`worker/src/api/jobs.ts`); real bridges send none and are unchanged. `cards.mjs` claims with `notebookId: "cards:" + notebook`; `subagents.mjs` claims with its notebook id instead of failing older jobs with `error`, and now checks it got its own turn. Test: `npx vitest run tests/worker-api-bridge.test.ts` (scoped claim leaves an older queued job untouched; unscoped claim still takes the oldest; malformed scopes 400) ✓. End-to-end: seeded an older `antigravity` chat turn in `cards:older-<ts>`, ran `cards.mjs` and `subagents.mjs` twice (all ✓); the older turn was still `queued`, `claimedBy: null`.
- [x] PS-081 — Fixed. `setSyncConfig(patch)` in `scripts/two-device/devices.mjs` GETs the config, keeps only numeric settable fields (`syncFields` drops `admin`), PUTs the patch and returns `restore()`; restore errors are logged and set a non-zero exit without masking the check's failure, and SIGINT/SIGTERM restore before exiting. `live.mjs` and `ink.mjs` set it before `devices()` and restore in `finally`. Verified against a distinctive config (`debounceMs 400, editSyncMs 400, liveInkMs 0, followMs 0`): unchanged after passing runs, after failing runs (`ink`/`live` exit 1), after a throw in `devices()` (`CHROME=/nonexistent`), and after Ctrl-C mid-run (exit 130, config was patched mid-run and restored).

[Next step](02-worker-install-and-ci-coverage.md)
