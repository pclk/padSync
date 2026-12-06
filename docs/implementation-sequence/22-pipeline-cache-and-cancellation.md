# 22 · Pipeline cache and cancellation

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens lifecycle, caching, cancellation, and clustering performance across the Mac bridge pipeline (`bridge/pipeline.ts`, `bridge/lib.ts`, `bridge/compose.ts`, `bridge/pairs.ts`).

- **Builds on**: [21 · Course scans and extraction](21-course-scans-and-extraction.md) (which touches `bridge/pipeline.ts`'s `runExtract` for batched Office extraction).
- **Depended on by**: [23 · Job claims and terminal delivery](23-job-claims-and-terminal-delivery.md) (clean bridge cancellation and terminal status reporting must be trustworthy before adding claim-scoped leases and idempotent finalization).
- **Cross-cutting invariants & pitfalls**:
  - **Erasable TypeScript only** in `bridge/*.ts` (Node strips types directly without transpilation).
  - **No orphaned child processes or zombie workers**: both `runExtract` (`bridge/pipeline.ts`) and `runAgent` (`bridge/lib.ts`) spawn external CLIs (`uv`, `claude`, `codex`, `antigravity`). Every cancellation or timeout path must kill the entire owned process group (`-child.pid` on POSIX) and settle only after cleanup, and every parallel worker loop (`transcribeBatch`) must stop dispatching on the first failure and join all in-flight workers before returning.
  - **Stop-reason precedence**: once a cancellation or timeout has been recorded (`stopReason`), no subsequent stdout completion event in the same or later chunk may overwrite it with `status: "done"`.

## Key Files & References

- [bridge/pipeline.ts](../../bridge/pipeline.ts) — `runExtract` (line 549), `loadBreakdown` (line 714), `BREAKDOWN_VERSION` (line 188), `runPipeline` (line 854), parallel `readBatch` workers (lines 1025–1051)
- [bridge/lib.ts](../../bridge/lib.ts) — `runAgent` (lines 900–1069), `stop`, `complete`, `handle`, `killTree`
- [bridge/compose.ts](../../bridge/compose.ts) — `clusterUnits` (line 69), `evidenceFor` (line 99)
- [bridge/pairs.ts](../../bridge/pairs.ts) — `shingles` (line 49), `overlap` (line 58), `joinAnswers` (line 73)
- [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) — `handlePipelineJob` and `handleJob` callers of `runPipeline` and `runAgent`
- [tests/bridge-pipeline.test.ts](../../tests/bridge-pipeline.test.ts) — existing pipeline breakdown, caching, and transcription tests
- [tests/bridge-lib.test.ts](../../tests/bridge-lib.test.ts) — existing `runAgent` cancellation/timeout/parsing tests
- [tests/bridge-course-material.test.ts](../../tests/bridge-course-material.test.ts) — existing compose / `clusterUnits` / `pairs` tests
- [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — course pipeline caching and stage contract

---

## PS-033 · Transcription workers keep starting batches after the pipeline reports failure

**High · Confirmed · Bridge pipeline** — Primary: [bridge/pipeline.ts](../../bridge/pipeline.ts) (near line 956; currently lines 1048–1051)

### Problem & Root Cause
- In `bridge/pipeline.ts` (lines 1023–1051), maths-heavy PDF pages are transcribed in parallel batches of `TRANSCRIBE_BATCH = 4` with up to `TRANSCRIBE_PARALLEL = 3` workers pulling from a shared `next` counter:
  ```ts
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(TRANSCRIBE_PARALLEL, batches.length) }, async () => {
    while (next < batches.length) await readBatch(batches[next++]);
  }));
  ```
- When one worker throws (e.g., `deps.agent` fails or rejects on batch 1), `Promise.all` rejects immediately and `runPipeline` moves on (recording the source in `result.failed` or returning from `runPipeline`).
- The remaining `TRANSCRIBE_PARALLEL - 1` workers are **neither signalled to stop nor awaited**: they keep looping `while (next < batches.length)`, launching new `pdfPages` and `deps.agent` calls and writing to `transcriptions/${s.fingerprint}/` **after** `runPipeline` has already returned!
- **Impact**: Orphaned agent runs consume API quota/CPU, race with subsequent pipeline jobs writing the same cache directory, and can outlive a failed or cancelled job.

### Affected Callers & Edge Cases
- `runPipeline` (`bridge/pipeline.ts`) when `req.step === "process"` and `deps.pdfPages` is provided.
- Edge cases:
  - **Cancellation via `deps.signal`**: if `deps.signal` aborts mid-batch, all workers must stop dispatching and settle before `runPipeline` throws `"cancelled"`.
  - **Multiple simultaneous worker errors**: preserve the first error (`firstErr`) and rethrow it only after `Promise.allSettled` confirms every started worker has finished (preventing unhandled promise rejections from secondary failures).
  - **Propagating abort to active work**: create a local `batchAbort = new AbortController()` linked to `deps.signal` (cleaning up the listener in `finally`), abort it on the first worker failure, and check `batchAbort.signal.aborted` before starting `pdfPages`, `transcribeBatch`, and each cache write (`writeJson`). If `deps.agent` / `deps.pdfPages` accept an optional `signal`, pass `batchAbort.signal` (or wire it in `bridge/padsync-bridge.ts`) so in-flight subprocesses cancel immediately too.

### Implementation Plan
1. Replace the `Promise.all` worker loop in `bridge/pipeline.ts` (lines 1048–1051) with a fail-fast, join-all worker pool:
   - Maintain `let failed = false; let firstErr: unknown = null;` and `const batchAbort = new AbortController();` forwarding `deps.signal` aborts.
   - Each worker loops `while (!failed && !batchAbort.signal.aborted && next < batches.length)`:
     - Claims `const batch = batches[next++];`
     - Runs `await readBatch(batch, batchAbort.signal)` inside `try / catch (err)`: on error, sets `if (!failed) { failed = true; firstErr = err; batchAbort.abort(); }` and breaks.
   - Await `await Promise.allSettled(workers)` so **every** in-flight `readBatch` settles before leaving the block.
   - Clean up the `deps.signal` listener in `finally`, then `if (failed) throw firstErr;`.
2. Inside `readBatch`, check `if (batchSignal.aborted) return;` before calling `pdfPages`, before `transcribeBatch`, and before writing cache/figure files so a cancelled worker never mutates `pages`, `originals`, or disk cache after failure.

### Verification & Regression Tests
- Add a test in `tests/bridge-pipeline.test.ts` with a 16-page maths fixture (4 batches, `TRANSCRIBE_PARALLEL = 3`):
  - Make batch 1 reject after batch 2 & 3 start; hold batch 2's promise on a deferred gate.
  - Assert `runPipeline` does **not** settle until batch 2's deferred promise resolves.
  - Assert batch 4 is **never** dispatched to `deps.agent` after batch 1 rejects.
- Run: `npx vitest run tests/bridge-pipeline.test.ts`

---

## PS-034 · Reprocessing an unchanged file reuses outdated concept assignments

**Medium · Confirmed · Pipeline caching** — Primary: [bridge/pipeline.ts](../../bridge/pipeline.ts) (near line 907; currently lines 714–715, 983, 1000, 1090)

### Problem & Root Cause
- In `bridge/pipeline.ts`:
  - `loadBreakdown` (lines 714–715) reads `.padsync/units/${fingerprint}.json` and returns it **without checking `b.version === BREAKDOWN_VERSION`** (line 188, currently `2`). A seeded cache with `version: -1` (or any obsolete version) is silently accepted!
  - In `req.step === "process"` (lines 988–1001):
    ```ts
    const want = req.only ? new Set(req.only) : null;
    const todo = req.sources.filter((s) => (want ? want.has(s.id) : s.state === "new" || s.state === "changed" || s.state === "failed") && s.state !== "deleted");
    ...
    let b = await loadBreakdown(work, s.fingerprint);
    if (!b) { /* run breakdown agent */ }
    ```
  - The breakdown cache is keyed **only** by `s.fingerprint`. When a student approves a new concept (or revises concept labels/hierarchy) and explicitly reprocesses an unchanged source (`req.only: [sourceId]`), `loadBreakdown(work, s.fingerprint)` returns the old breakdown, makes **zero** agent calls, and never assigns passages to the new concept!
- **Impact**: Newly approved concepts and revised breakdown rules/versions have no effect on unchanged files even when the user explicitly triggers Reprocess.

### Affected Callers & Edge Cases
- `loadBreakdown` is called in three places in `bridge/pipeline.ts`:
  1. Line 983: populating `done` for already-processed sources (`s.state === "processed" && s.processed === s.fingerprint`) so page composition (`req.step === "pages"` or `process` regenerating touched weeks) has all sources' units.
  2. Line 1000: inside `req.step === "process"` for each source in `todo`.
  3. Line 1138: reading `s.processed` (the old fingerprint of a *changed* file) to know which concepts were previously touched so stale pages get rebuilt.
- Edge cases:
  - **Don't invalidate `done` unnecessarily for untouched sources during `pages` step**: for already-processed sources not in `todo`, `loadBreakdown` should still reject obsolete `version !== BREAKDOWN_VERSION` (so corrupt/obsolete cache entries are never trusted), while concept-tree hash mismatch + explicit `req.only` bypass should apply in `todo` (`req.step === "process"`).
  - **What belongs in the breakdown cache key (`inputHash`)?**
    - `BREAKDOWN_VERSION`
    - Canonicalized `req.concepts` (`id`, `label`, `parent`, `week` sorted by `id`)
    - `s.class` (changing a file's classification from `readable` to `problem` or `admin` changes the prompt/events!)
    - `BREAKDOWN_RECIPE` (or a hash of the breakdown recipe/prompt inputs)
  - **Explicit reprocess (`req.only`)**: when a user explicitly selects specific sources to reprocess (`req.only?.length` or an explicit `req.force` boolean), bypass the cached breakdown even if `inputHash` matches, while still preserving the cached *extracted text* (`text/${fingerprint}.json`) and *transcriptions* (`transcriptions/${fingerprint}/`) so reprocessing doesn't redo OCR unnecessarily!
  - **Old touched concepts on reprocess**: when reprocessing an unchanged file (`s.processed === s.fingerprint`) and generating a new breakdown `b`, remember to call `touch(old.units)` on the *previous* cached breakdown too (just like lines 1137–1140 do for changed files!) so any concept that lost units gets its page regenerated!

### Implementation Plan
1. **Validate `version` in `loadBreakdown`** (`bridge/pipeline.ts` lines 714–715):
   - Return `null` unless `b && b.version === BREAKDOWN_VERSION && b.fingerprint === fingerprint && Array.isArray(b.units)`.
2. **Compute and persist `inputHash` on `Breakdown`**:
   - Add optional `inputHash?: string` to `Breakdown` interface.
   - Compute `breakdownInputHash(concepts, sourceClass)` using SHA-256 over `JSON.stringify({ v: BREAKDOWN_VERSION, sourceClass, concepts: sortConcepts(concepts).map(({ id, label, parent, week }) => ({ id, label, parent, week })), recipe: BREAKDOWN_RECIPE })`.
   - Save `inputHash` when writing `units/${s.fingerprint}.json` (line 1090).
3. **Check freshness & explicit reprocess in `req.step === "process"`** (line 1000):
   - Load `const prev = await loadBreakdown(work, s.fingerprint)`.
   - Reuse `prev` **only** when `!want?.has(s.id)` (not explicitly targeted via `req.only`) AND `prev?.inputHash === expectedHash`.
   - Otherwise regenerate the breakdown with `deps.agent`, and if `prev` existed, call `touch(prev.units)` before replacing `done.set(s.id, b)` so concepts dropped by the new breakdown also rebuild their pages.

### Verification & Regression Tests
- Add tests in `tests/bridge-pipeline.test.ts`:
  - Process a file with `[C1]`, then approve `[C1, C2]` and reprocess the unchanged file: assert `deps.agent` is called again and the new breakdown assigns units to `C2` (and touches both old and new concepts).
  - Seed `.padsync/units/<fp>.json` with `version: -1`: assert `loadBreakdown` returns `null` and `runPipeline` regenerates the breakdown.
  - Explicitly reprocess via `only: [sourceId]` with unchanged concepts: assert the breakdown is regenerated while cached text is still reused.
- Run: `npx vitest run tests/bridge-pipeline.test.ts`

---

## PS-035 · Cancelling the extractor can leave launcher descendants running

**Medium · Confirmed · Extractor lifecycle** — Primary: [bridge/pipeline.ts](../../bridge/pipeline.ts) (near line 481; currently lines 549–568)

### Problem & Root Cause
- In `bridge/pipeline.ts` (`runExtract`, lines 549–568):
  ```ts
  const child = spawn(uvBin, ["run", "--no-project", "--quiet", "--python", "3.12", ...withs, "python", EXTRACT, ...args], { stdio: ["ignore", "pipe", "pipe"], signal });
  ...
  const timer = setTimeout(() => child.kill("SIGKILL"), EXTRACT_TIMEOUT_MS);
  ```
- Three bugs cause leaked descendant processes:
  1. `spawn` does **not** set `detached: process.platform !== "win32"`, so `uv` and its spawned `python` / `ocrmac` descendants do not have an isolated process group owned by `child.pid`.
  2. Passing `signal` directly to `spawn` causes Node to send `SIGTERM` only to the `uv` launcher PID and immediately emit an `AbortError` before descendants exit.
  3. The timeout calls `child.kill("SIGKILL")`, which kills only the `uv` launcher PID, leaving its `python` child (and any Vision/OCR worker) running orphaned!
- Contrast with `runAgent` in `bridge/lib.ts` (lines 905, 930–936, 949–955), which already uses `detached: process.platform !== "win32"` and `process.kill(-child.pid, signal)`.

### Affected Callers & Edge Cases
- `runExtract` is called by `extractPages`, `extractOfficeBatch` (from Step 21 `PS-100`), `renderFigure`, and `renderPdfPages` in `bridge/pipeline.ts`.
- Edge cases:
  - **Already-aborted `signal` before `spawn`**: reject immediately with `AbortError` / `new Error("cancelled")` without spawning a process.
  - **Graceful escalation & awaiting exit**: on abort or timeout, send `SIGTERM` to `-child.pid` (falling back to `child.kill("SIGTERM")` on Windows), start a grace timer (e.g., 1,500–3,000 ms, `.unref()`ed) that escalates to `SIGKILL` on `-child.pid`, and **only reject the `runExtract` promise in `child.on("close")` / `child.on("error")`** (after `close` confirms the process has exited, plus a final `killGroup("SIGKILL")` in case a grandchild outlived the launcher!).
  - **Stuck pipes from a grandchild**: if a descendant inherits stdout/stderr and ignores `SIGTERM`, `close` won't fire until `SIGKILL` kills the entire process group `-child.pid` — which is exactly why `SIGKILL` on `-child.pid` after the grace period guarantees `close` fires and the promise always settles!
  - **Clean up listeners**: always remove the `abort` event listener and clear both `timer` and `killTimer` on `close`/`error`.

### Implementation Plan
1. Refactor `runExtract(args, uvBin, signal, timeoutMs = EXTRACT_TIMEOUT_MS)` in `bridge/pipeline.ts`:
   - Accept optional `timeoutMs` parameter (default `EXTRACT_TIMEOUT_MS`) so tests can exercise timeouts quickly without waiting 5 minutes!
   - If `signal?.aborted`, reject immediately with `new Error("cancelled")`.
   - Spawn with `{ stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" }` (do **not** pass `signal` to `spawn`).
   - Implement `killGroup(sig)` using `process.kill(-child.pid, sig)` on non-win32 (with `try / catch` ignoring `ESRCH`), and `child.kill(sig)` on win32.
   - Track `stopReason: "cancelled" | "timeout" | null = null`.
   - On `abort` or `timeout`, set `stopReason`, call `killGroup("SIGTERM")`, and schedule `killTimer = setTimeout(() => killGroup("SIGKILL"), graceMs)` (default e.g. 2000 ms, configurable for fast tests).
   - On `close`: clear timers, remove `abort` listener, run a final `if (stopReason) killGroup("SIGKILL")` to reap any lingering member of the process group, and reject with `cancelled` / `timed out` when `stopReason` is set (or resolve `out` on `code === 0`).

### Verification & Regression Tests
- Add tests in `tests/bridge-pipeline.test.ts` using a small harmless Node/sh mock launcher script that spawns a child sleep/timer process and writes its child PID to stdout:
  - **Abort test**: abort `AbortController` mid-run; assert `runExtract` rejects and verify via `process.kill(descendantPid, 0)` that **both** launcher and descendant have already exited (`ESRCH`) before `runExtract` settles.
  - **Timeout test**: pass a short `timeoutMs` (e.g., 100 ms); assert `runExtract` rejects with timeout and both launcher and descendant have exited before settlement.
- Run: `npx vitest run tests/bridge-pipeline.test.ts`

---

## PS-036 · A completion event can overwrite a cancellation already in progress

**Medium · Confirmed · Bridge job lifecycle** — Primary: [bridge/lib.ts](../../bridge/lib.ts) (near line 960)

### Problem & Root Cause
- In `bridge/lib.ts` (`runAgent`, lines 949–1013):
  ```ts
  const stop = (reason: "cancelled" | "timeout") => {
    if (stopReason) return;
    stopReason = reason;
    killTree("SIGTERM");
    ...
  };
  const complete = () => {
    if (settled) return;
    finish({ status: "done", output: final ?? (lastText !== undefined ? cap(lastText) : visible()) });
    ...
  };
  ```
- When `child.stdout` delivers a single chunk containing both a text event and a completion event (`\n`-delimited):
  1. `handle(line1)` calls `opts.onText(visible())`.
  2. The caller (e.g., user-cancelled job) aborts `opts.signal` synchronously inside `onText` (or a timeout fires between lines).
  3. `onAbort` calls `stop("cancelled")`, setting `stopReason = "cancelled"` and sending `SIGTERM`, without settling yet.
  4. The `while ((nl = buffer.indexOf("\n")) >= 0)` loop immediately calls `handle(line2)`, which sees `u.complete && !error` and invokes `complete()`.
  5. `complete()` **never checks `stopReason`** and calls `finish({ status: "done", ... })`!
- **Impact**: A user-cancelled (or timed-out) agent run can resolve as `status: "done"` and publish a partial/abandoned answer as successful.

### Affected Callers & Edge Cases
- `runAgent` (`bridge/lib.ts`) is called by `handleJob` (chat/ask) and `handlePipelineJob` (pipeline) in `bridge/padsync-bridge.ts`, and by sub-agents in `bridge/harness.ts`.
- Edge cases:
  - **Cancellation inside `onText`, `onThinking`, `onTool`, `onLine`, or `onFirstLine`**: `stopReason` may flip to `"cancelled"` (or `"timeout"`) mid-`handle()`.
  - **Chunk trailing buffer on `close`** (line 1033): `if (buffer) handle(buffer);` runs *before* lines 1034–1035 (`if (stopReason === "cancelled") ...`)! If `buffer` contains a `u.complete` line while `stopReason` is already set, `handle(buffer)` currently calls `complete()` and resolves `"done"` before line 1034 is ever reached!
  - **Single helper for terminal status**: both `complete()` and `child.on("close")` should use the same `stopReason` check so `"cancelled"` and `"timeout"` **always** win over `"done"`.

### Implementation Plan
1. Add a helper inside `runAgent` (`bridge/lib.ts`):
   ```ts
   const finishStopped = () => {
     if (stopReason === "cancelled") { finish({ status: "cancelled", output: visible() }); return true; }
     if (stopReason === "timeout") { finish({ status: "error", output: visible(), error: `timed out after ${Math.round(opts.timeoutMs / 1000)}s` }); return true; }
     return false;
   };
   ```
2. Guard `complete()` (line 958):
   - Check `if (settled) return;` and `if (finishStopped()) return;` before calling `finish({ status: "done", ... })`.
3. Guard `handle(line)` (line 971) and the `stdout.on("data")` loop (line 1019):
   - Return early if `settled || stopReason` (and if `stopReason` became set during a callback inside `handle`, do not invoke `complete()` with `"done"`).
4. In `child.on("close")` (lines 1033–1035), check `if (finishStopped()) return;` **before** `if (buffer) handle(buffer);` (and again after, in case `handle(buffer)` triggers an abort).

### Verification & Regression Tests
- Add tests in `tests/bridge-lib.test.ts`:
  - Fake CLI emitting a text event + completion event in one stdout chunk; abort `signal` inside `onText`: assert `runAgent` resolves with `status: "cancelled"`, **not** `"done"`.
  - Analogous timeout ordering: trigger timeout before the completion event is processed (including in the final `close` buffer): assert `runAgent` resolves with `status: "error"` and `/timed out/`, **not** `"done"`.
- Run: `npx vitest run tests/bridge-lib.test.ts`

---

## PS-009 · Deduplication rebuilds word sets for each candidate pair

**Medium · Confirmed · Bridge performance** — Primary: [bridge/compose.ts](../../bridge/compose.ts) (near line 77)

### Problem & Root Cause
- In `bridge/compose.ts` (lines 69–82), `clusterUnits` deduplicates passages with `quote.length >= 60`:
  ```ts
  const same = kept.find((k) => k.kind === u.kind && k.t === undefined === (u.t === undefined) && k.quote.length >= 60 && overlap(k.quote, u.quote) >= 0.7);
  ```
- Each call to `overlap(a, b)` in `bridge/pairs.ts` (lines 49–65) rebuilds the 4-word shingle `Set<string>` for **both** `a` and `b` from scratch (`lowercase`, regex strip LaTeX commands, regex tokenize, slice/join 4-grams).
- On `N` distinct passages, `clusterUnits` performs `O(N^2)` calls to `overlap`, rebuilding each passage's shingle set up to `N` times!
- **Evidence**: Independent M5 Pro rerun (7 timed samples on 400 distinct 73-word passages): median **1,531.96 ms** with repeated tokenization vs **62.70 ms** with cached shingles (~24x speedup), with identical representative ordering and citations across 30 mixed fixtures.

### Affected Callers & Edge Cases
- `overlap` in `bridge/pairs.ts` is called by `clusterUnits` (`bridge/compose.ts` line 77) and `joinAnswers` (`bridge/pairs.ts` lines 82–83). Both can benefit from cached shingle sets!
- Edge cases:
  - **Exact behavioral parity**: preserve the exact `shingles(s, n = 4)` normalization (`s.toLowerCase().replace(/\\[a-z]+/g, " ").match(/[a-z0-9]+/g) ?? []`, fallback to single joined token when `0 < w.length < n`), exact `>= 0.7` threshold, and exact representative selection order (`sorted` by `byPriority(a, b) || b.quote.length - a.quote.length`, first matching `kept` item wins).
  - **Micro-optimization inside `shingleOverlap(x, y)`**: iterate over the *smaller* set (`const [small, large] = x.size <= y.size ? [x, y] : [y, x]`) and short-circuit early if remaining items cannot reach `threshold * small.size` when a threshold is passed (optional, easy to prove exact).
  - **Don't mutate input `PageUnit`s**: keep `kept.push({ ...u, alsoIn: undefined })` behavior intact.

### Implementation Plan
1. In `bridge/pairs.ts`:
   - Export `shingles(s: string, n = 4): Set<string>`.
   - Export `shingleOverlap(x: ReadonlySet<string>, y: ReadonlySet<string>): number` (iterating the smaller set against the larger set, returning `0` if either is empty, else `matches / Math.min(x.size, y.size)`).
   - Keep `export function overlap(a: string, b: string)` delegating to `shingleOverlap(shingles(a), shingles(b))` for backward compatibility, and cache shingles inside `joinAnswers` as well.
2. In `bridge/compose.ts` (`clusterUnits`):
   - Maintain a parallel `keptShingles: (Set<string> | null)[]` (or store `{ unit: PageUnit; sh: Set<string> | null }[]`) so each eligible passage (`quote.length >= 60`, not `figure`/`problem`/`exercise`) computes `shingles(u.quote)` **at most once**.
   - Compare `shingleOverlap(k.sh, uSh) >= 0.7` instead of `overlap(k.quote, u.quote) >= 0.7`.

### Verification & Regression Tests
- Add unit tests in `tests/bridge-course-material.test.ts` verifying:
  - `clusterUnits` produces byte-for-byte identical representatives, ordering, and `alsoIn` citations against the reference `overlap` implementation across mixed fixtures (exact duplicates, near-duplicates around the 0.7 boundary, short `< 60` quotes, figures/problems, lecture clips with `t` vs text passages without `t`).
  - Benchmark 100 / 200 / 400 distinct passages before and after and record median timings in the Handoff.
- Run: `npx vitest run tests/bridge-course-material.test.ts`

---

## Step-Wide Verification Gate

Run before marking Step 22 complete:
```bash
npm run typecheck
npx vitest run tests/bridge-pipeline.test.ts tests/bridge-lib.test.ts tests/bridge-course-material.test.ts
npm test
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/bridge-pipeline.test.ts tests/bridge-lib.test.ts tests/bridge-course-material.test.ts` ✓; `npm test` ✓ (143 files, 1,364 tests); `npm run lint` ✓.

- [x] PS-033 — Fixed. The maths transcription pool in `runPipeline` (`bridge/pipeline.ts`) stops taking batches at the first failure (or a cancel, through a local `AbortController` linked to `deps.signal`), waits with `Promise.allSettled` for every batch already started, then rethrows the first error. `readBatch` checks the stop signal before rendering pages, before transcribing, and before each page is changed or cached. Test: 16 maths pages (4 batches, 3 workers); batch 1 fails once batches 2 and 3 have started while batch 2 waits on a gate — `runPipeline` hasn't settled 50 ms later, settles after the gate opens with the file failed for batch 1's error, batch 4 was never rendered or sent, and batch 2 cached nothing ✓. Not done: `deps.agent` and `deps.pdfPages` take no signal, so a batch already inside the model runs to its end (it is awaited, and writes nothing).
- [x] PS-034 — Fixed. `loadBreakdown` returns a cached breakdown only if its `version` is `BREAKDOWN_VERSION`, its `fingerprint` matches and it has units. New breakdowns record `inputHash` (`breakdownInputHash`: SHA-256 of the version, the file's class, the approved tree's ids/labels/parents/weeks sorted by id, and the breakdown prompt's source). The process step reuses a cached breakdown only when the file wasn't named in `only` and the hash matches; otherwise it is made again from the cached text and transcriptions, the previous breakdown's concepts are touched too, and a recording keeps its Lectern link. A processed source whose cache is from an older version is left out of the pages with a warning to reprocess it. Test: a file's breakdown is reused for the same tree, made again for a tree with a new concept (touching the old concepts), made again for `only` without extracting again, and made again over a `version: -1` cache ✓. Note: breakdowns cached before this change have no `inputHash`, so each `new`/`changed`/`failed` file with one is broken down once more.
- [x] PS-035 — Fixed. `runExtract` goes through the new `runGroup`: the command runs in its own process group (`detached`), the signal isn't handed to `spawn`; a cancel or `timeoutMs` sends SIGTERM to the group, SIGKILL after `graceMs` (2 s), and the promise settles only on `close`, after a final SIGKILL to the group; an already-aborted signal starts nothing. Tests (`describe("runGroup")`, a shell that starts a `sleep` ignoring SIGTERM and writes both pids): cancelling and a 300 ms timeout each reject and leave neither the shell nor the sleep alive; an aborted signal rejects without starting ✓.
- [x] PS-036 — Fixed. In `runAgent` (`bridge/lib.ts`), once a run is stopped nothing it prints counts: `handle` returns early, `complete()` won't finish as done, and `close` ends cancelled or timed out (`finishStopped`) before and after reading the last buffered line. Tests (fake CLIs): cancelling from `onText` while a chunk holds text and the result → `cancelled`; the result arriving as the last, unterminated line after SIGTERM → `cancelled`; a timeout before the result is read → `error` "timed out" ✓. All three fail on the previous `runAgent`.
- [x] PS-009 — Fixed. `bridge/pairs.ts` exports `shingles`, `shingleOverlap` (iterating the smaller set) and `shingleCache`; `overlap` delegates to them; `clusterUnits` (`bridge/compose.ts`) and `joinAnswers` work out each quote's shingles once. Test: across 30 seeded fixtures (exact and near copies around 0.7, short quotes, figures, problems, recordings, textbook vs lecture), `clusterUnits` produces JSON-identical output to the pairwise reference ✓. Benchmark (73-word distinct passages, median of 7, M-series Mac): 100 → 89.7 ms before / 4.7 ms after; 200 → 352.6 / 17.9 ms; 400 → 974.3 / 46.9 ms.

[Previous step](21-course-scans-and-extraction.md) · [Next step](23-job-claims-and-terminal-delivery.md)
