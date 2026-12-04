# 23 · Job claims and terminal delivery

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step closes four reliability and storage-hygiene bugs in the Worker job/chat state machine (`worker/src/api/jobs.ts`, `worker/src/api/bridge.ts`, `worker/src/api/chat.ts`) and bridge finalization (`bridge/padsync-bridge.ts`, `bridge/lib.ts`): claim-scoped leases, idempotent terminal delivery with retries, atomic validation of partial-upload regenerations, and inline replay cleanup for superseded turns.

- **Builds on**: [22 · Pipeline cache and cancellation](22-pipeline-cache-and-cancellation.md) (bridge runs now report accurate terminal statuses without cancellation races).
- **Depended on by**: [24 · Chat history and polling](24-chat-history-and-polling.md) (claim leases and clean reclaim semantics feed directly into versioned incremental chat polling in `PS-047` / `PS-048`).
- **Cross-cutting invariants & pitfalls**:
  - **Live Durable Object SQLite schema migrations**: `worker/src/index.ts` (line 102) runs `for (const statement of area.schema ?? []) sql.exec(statement)` on every cold start. SQLite throws `duplicate column name` if `ALTER TABLE jobs ADD COLUMN ...` runs unconditionally on an existing DO! Guard any new column addition (e.g., `claim_id text`) by checking `pragma table_info(jobs)` in a migration helper before executing `ALTER TABLE`.
  - **Rolling bridge compatibility**: an older Mac bridge won't send `claimId` until restarted/updated. Decide cleanly how optional `claimId` is handled during rollout (if `r.claim_id` is set and the caller sends a `claimId`, it **must** match; for updated bridges, always send `claimId` on `update`, `input`, `subtasks`, and `followUp`, and reject mismatches with HTTP 409).
  - **Test suites**: Worker Durable Object API tests live in `tests/worker-api-jobs.test.ts`, `tests/worker-api-chat.test.ts`, `tests/worker-api-bridge.test.ts`, and `tests/worker-api-bridge-e2e.test.ts` (typechecked via `tsc --noEmit -p tests/tsconfig.worker.json`).

## Key Files & References

- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — `jobs` schema (line 347), `claim` (line 441), `update` (line 487), `cancelJob` (line 295), `keepChatInputs` (line 278), `saveSubtasks` (line 408), `getInput`
- [worker/src/api/bridge.ts](../../worker/src/api/bridge.ts) — HTTP routes for `/api/bridge/claim`, `/api/bridge/jobs/:id`, `/api/bridge/jobs/:id/inputs`, `/api/bridge/jobs/:id/subtasks`, `/api/bridge/jobs/:id/followup`
- [worker/src/api/chat.ts](../../worker/src/api/chat.ts) — `pruneReplay` (line 158), `replayParts` (line 166), `regenerate` (line 335), `edit` (line 361), `followUp` (line 322)
- [worker/src/index.ts](../../worker/src/index.ts) — DO schema initialization (line 102)
- [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) — `handleSourcesJob` (line 278), `handlePipelineJob` (line 454), `handleJob` (lines 472–723)
- [bridge/lib.ts](../../bridge/lib.ts) — `ClaimedJob`, `BridgeApi.update`, `BridgeApi.input`, `BridgeApi.subtasks`, `BridgeApi.followUp`, `ApiError`
- [tests/worker-api-jobs.test.ts](../../tests/worker-api-jobs.test.ts) — existing Worker job claim/update/cancel tests
- [tests/worker-api-chat.test.ts](../../tests/worker-api-chat.test.ts) — existing Worker chat regenerate/edit/replay tests
- [tests/worker-api-bridge.test.ts](../../tests/worker-api-bridge.test.ts) — existing bridge API route tests
- [tests/worker-api-bridge-e2e.test.ts](../../tests/worker-api-bridge-e2e.test.ts) — end-to-end bridge + Worker tests

---

## PS-069 · A stale bridge execution can finish its replacement’s job

**Medium · Confirmed · Worker job leases** — Primary: [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) (near line 489)

### Problem & Root Cause
- In `worker/src/api/jobs.ts` (`claim`, lines 460–470), when a running job goes stale (`updated_at < now - STALE_AFTER_MS`), a bridge can reclaim it — including **the same Mac bridge** using the **same `deviceId` token** (e.g., after a sleep/wake, network blip, or bridge restart).
- `claim` sets `status = 'running', claimed_by = a.deviceId, claimed_at = now, output = '', thinking = ''`, without recording any unique claim/lease ID.
- In `update` (line 489), `saveSubtasks` (line 409), `getInput`, and `chat.followUp` (line 323), ownership is checked solely by `where id = ? and claimed_by = ? [and status = 'running']`.
- **Impact**: If the original (stale) execution on the same device wakes up and posts progress or `status: "done"`, `claimed_by` still matches `a.deviceId`, so the Worker accepts the obsolete execution's output and finishes its replacement's live job!

### Affected Callers & Edge Cases
- All claim-bound bridge operations:
  1. `jobs.claim` (`worker/src/api/jobs.ts`) → returns `claimId` on `ClaimedJob`.
  2. `jobs.update` (`POST /api/bridge/jobs/:id` in `worker/src/api/bridge.ts` + `BridgeApi.update` in `bridge/lib.ts`).
  3. `jobs.getInput` (`GET /api/bridge/jobs/:id/inputs` — pass `claimId` query param or header `x-padsync-claim-id`).
  4. `jobs.saveSubtasks` (`POST /api/bridge/jobs/:id/subtasks`).
  5. `chat.followUp` (`POST /api/bridge/jobs/:id/followup`).
- Edge cases:
  - **Backward compatibility**: if an older bridge omits `claimId`, decide whether to require it or enforce whenever `claimId` is supplied (note: in `bridge/lib.ts` + `bridge/padsync-bridge.ts`, always send `job.claimId` from the claimed job; on the server, if `claim_id` is non-null on the row and `a.claimId !== r.claim_id`, reject with `not_claimed` / HTTP 409 once bridges send it — or require `claimId` strictly if bridge and worker deploy together and update all worker/bridge tests).
  - **Schema migration**: add `claim_id text` column to `jobs` safely via `pragma table_info(jobs)` guard so existing Durable Object SQLite databases upgrade cleanly on cold start.
  - **Reclaim clears prior claim**: every `claim` generates a fresh `randomId("clm_", 9)` and overwrites `claim_id`, invalidating the previous execution's lease immediately.

### Implementation Plan
1. **Add `claim_id text` to `jobs` table** (`worker/src/api/jobs.ts` + safe column migration in `worker/src/index.ts` or `jobs` init) and add `claimId?: string` to `ClaimedJob` (`worker/src/api/jobs.ts` and `bridge/lib.ts`).
2. **Generate a unique lease on every `claim`** (`worker/src/api/jobs.ts` line 467):
   - `const claimId = randomId("clm_", 9);`
   - Persist `claim_id = ?` in the `UPDATE jobs SET status = 'running', claimed_by = ?, claimed_at = ?, claim_id = ?, ...` statement and include `claimId` in the returned `ClaimedJob`.
3. **Validate `claimId` across all claim-bound ops**:
   - Accept optional `claimId` in `jobUpdateSchema`, `subtasksSchema`, `followUpSchema`, and `GET /api/bridge/jobs/:id/inputs` (`claimId` query param or header).
   - In `jobs.update`, `jobs.getInput`, `jobs.saveSubtasks`, and `chat.followUp`: reject with `{ ok: false, reason: "not_claimed" }` / `null` (HTTP 409/404) when `r.claim_id` is set and `a.claimId !== r.claim_id`.
4. **Propagate `job.claimId` in `bridge/lib.ts` and `bridge/padsync-bridge.ts`**:
   - Thread `job.claimId` into `api.update`, `api.input` (via `fetchUploads`), `api.subtasks`, and `api.followUp` (including `progressReporter` and `reportStopped`).

### Verification & Regression Tests
- Add tests in `tests/worker-api-jobs.test.ts` and `tests/worker-api-bridge.test.ts`:
  - Claim job with `deviceId = "d1"` → gets `claimId = c1`. Advance clock past `STALE_AFTER_MS` and reclaim with the **same** `deviceId = "d1"` → gets `claimId = c2` (`c2 !== c1`).
  - Post `update`, `saveSubtasks`, `getInput`, and `followUp` with `(d1, c1)` → all rejected (409 / 404).
  - Post `update` with `(d1, c2)` → accepted and finishes the job cleanly.
- Run: `npx vitest run tests/worker-api-jobs.test.ts tests/worker-api-bridge.test.ts tests/worker-api-bridge-e2e.test.ts`

---

## PS-070 · Transient finalization failures can discard completed work

**Medium · Confirmed · Bridge result delivery** — Primary: [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts) (near line 454)

### Problem & Root Cause
- Three separate failure modes lose completed work on transient network/5xx errors during terminal `api.update(..., { status: "done" | "error", ... })`:
  1. **Pipeline jobs (`bridge/padsync-bridge.ts` lines 454–465)**: if `await api.update(job.id, { output, status: "done", files: [result.json] })` fails with a transient 5xx/network error, it throws into `catch (e)` at line 457, which then calls `api.update(job.id, { status: "error", error: e.message })` — actively overwriting a completed pipeline run with an error!
  2. **Chat/ask jobs (`bridge/padsync-bridge.ts` lines 693–716)**:
     - On a transient error (502/503/network timeout), `update({ ..., status: "done", files })` throws into `catch (e)` at line 706, which sends `update({ status: "error", error: e.message })`!
     - On HTTP 400 (line 698), it strips `files` (which is only meant for schema rejection of files, not transient errors).
  3. **Lost HTTP response after server commit (`worker/src/api/jobs.ts` lines 489–493)**:
     - If the Worker commits `status = 'done'` to SQLite, and the HTTP response is dropped before reaching the bridge, the bridge retries the exact same terminal `POST /api/bridge/jobs/:id`.
     - Because `jobs.update` queries `where id = ? and claimed_by = ? and status = 'running'`, the committed job is now `status = 'done'`, so the Worker returns `{ ok: false, reason: "not_claimed" }` (HTTP 409) instead of recognizing an idempotent replay for the same claim!
- **Impact**: A brief network blip at the end of a long agent or pipeline run discards the completed answer and result files, forcing the user to rerun an expensive job.

### Affected Callers & Edge Cases
- `worker/src/api/jobs.ts` (`update`) + `bridge/padsync-bridge.ts` (`handleSourcesJob`, `handlePipelineJob`, `handleJob`) + `bridge/lib.ts` (`BridgeApi.update`, `ApiError`).
- Edge cases:
  - **Idempotency key**: the claim lease (`claimId` from `PS-069`) uniquely identifies a single execution attempt!
  - If `jobs.update` receives a terminal update (`u.status === "done" || u.status === "error"`) for `(id, deviceId, claimId)` and the row is **already** in that same terminal state (`r.status === u.status`) with the **same** `claimed_by === deviceId` and `claim_id === claimId`, treat it as an idempotent success (`return { ok: true, status: r.status }`) without re-mutating `updated_at`, `trace`, or re-emitting hints!
  - If the row is `cancelled`, still return `{ ok: false, reason: "cancelled" }` so the bridge stops cleanly.
  - If a *different* claim (`claim_id !== a.claimId`) tries to finalize, still return `{ ok: false, reason: "not_claimed" }` (409).
  - **What errors should the bridge retry?**
    - Retry network errors (`TypeError`/fetch failure, timeout `AbortError` from request timeout) and transient HTTP statuses (`408`, `429`, `500`, `502`, `503`, `504`) with bounded exponential backoff (e.g., 4–5 attempts: 1s, 2s, 4s, 8s, respecting `shutdown.signal`).
    - Do **not** retry permanent client errors (`400`, `401`, `403`, `404`, `409`).
    - Never fall through from a failed terminal `status: "done"` delivery into `status: "error"`! If all retries exhaust, log the failure and leave the job alone (or let shutdown/stale reclaim handle it) rather than clobbering a possibly-committed `done` result with `error`.

### Implementation Plan
1. **Make terminal `jobs.update` idempotent per `(id, deviceId, claimId)` in `worker/src/api/jobs.ts`**:
   - When the `status = 'running'` lookup misses (line 490), check `select status, claimed_by, claim_id from jobs where id = ?`:
     - If `cur.claimed_by === a.deviceId && (!cur.claim_id || cur.claim_id === a.claimId)`:
       - If `cur.status === "cancelled"`, return `{ ok: false, reason: "cancelled" }`.
       - If `u.status !== undefined && cur.status === u.status`, return `{ ok: true, status: cur.status }` (idempotent replay of committed terminal update!).
     - Otherwise return `{ ok: false, reason: "not_claimed" }`.
2. **Add a shared `deliverTerminalUpdate` retry helper in `bridge/padsync-bridge.ts` (or `bridge/lib.ts`)**:
   - Retries the exact same terminal payload (preserving `output`, `thinking`, `files`, `sessionId`, `trace`, `claimId`) on network/timeout/408/429/5xx errors with exponential backoff (e.g., up to 5 attempts).
   - Use it in `handleSourcesJob` (line 298), `handlePipelineJob` (line 454), and `handleJob` (lines 693–702).
   - Separate the "execute work" `try/catch` from the "deliver terminal result" step so a terminal delivery failure never triggers `update({ status: "error" })`.

### Verification & Regression Tests
- Add tests in `tests/worker-api-jobs.test.ts` and `tests/bridge-lib.test.ts` (or `tests/worker-api-bridge-e2e.test.ts`):
  - **Dropped request before commit**: fail the first 2 terminal POSTs with HTTP 503 / network error, succeed on the 3rd → verify identical `output` and `resultFiles` are saved without rerunning the agent, and `status: "error"` is never sent.
  - **Dropped response after commit**: commit `status: "done"` on the Worker, then replay the exact same terminal POST with the same `(deviceId, claimId)` → Worker returns `{ ok: true, status: "done" }` (HTTP 200) instead of 409, and `output`/`resultFiles` remain intact.
  - **Stale claim replay**: replay with an old `claimId` after reclaim → still returns 409.
- Run: `npx vitest run tests/worker-api-jobs.test.ts tests/worker-api-bridge.test.ts tests/bridge-lib.test.ts`

---

## PS-068 · Regenerating a partial upload blocks later messages in the thread

**Medium · Confirmed · Chat regeneration** — Primary: [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (near line 340)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`regenerate`, lines 335–356):
  ```ts
  const parts = keep(replayParts(room, a.id, a.turn));
  const uploads = keep(parse<UploadSpec[]>(r.uploads, []));
  const created = createTurn(room, a.id, { question: r.question, files: keep(...), uploads, ... }, a.turn);
  if (!created) return null;
  if (uploads.length) {
    copyParts(room, created.jobId, parts);
    queueCopied(room, created.jobId);
    wakeBridge(room);
  }
  ```
- Compare this with `edit` right below it (lines 364–371), which **does** validate completeness before creating a turn (`parts.length !== (uploads ?? []).reduce((sum, u) => sum + u.parts, 0)`).
- `regenerate` skips that validation! If the last turn was cancelled or failed mid-upload (e.g., 1 of 2 parts uploaded), `regenerate`:
  1. Creates a brand-new turn with `status = 'uploading'` and copies only the 1 available part.
  2. `queueCopied` sees `r.n (1) !== expected (2)` and leaves the new turn permanently stuck in `status = 'uploading'` (the UI never re-uploads parts on regenerate).
  3. Because `jobs.claim` (line 459) enforces strict turn ordering (`not exists (select 1 from jobs earlier where earlier.thread_id = j.thread_id and earlier.turn < j.turn and earlier.status in ('uploading', 'queued', 'running'))`), **every later message submitted to the thread is permanently unclaimable**!
- Furthermore, `createTurn`, `copyParts`, and `queueCopied` are **not** in a single transaction, so a crash or concurrent `claim` could observe an intermediate state.

### Affected Callers & Edge Cases
- `worker/src/api/chat.ts` (`regenerate` op and `POST /api/chat/threads/:id/turns/:turn/regenerate` route, lines 466–472) and `src/lib/chat-api.ts` (`regenerateTurn`, line 80) → `src/components/chat/useChat.ts`.
- Edge cases:
  - **Voice message already transcribed (`r.transcribed === 1`)**: `keep = withoutVoice` drops the voice upload from both `uploads` and `parts`. Validate completeness on the *kept* `uploads` and *kept* `parts` (checking every `(u.path, partIdx)` in `0..u.parts - 1` exists in `parts`, not just total count!).
  - **Missing inline `chat_files`**: just like `edit` (line 368), if `chatFiles === null` while non-upload attachments existed, return a clear conflict error telling the user to re-attach files.
  - **Structured return type**: change `regenerate` to return `{ turn: Turn } | { conflict: string } | null` (matching `EditResult` in `chat.ts` line 237), and in the HTTP route (line 466) return `409` with `{ error: r.conflict }` when a conflict occurs (so the UI displays the actionable message instead of `"Only the last turn can be regenerated"`).
  - **Atomic commit**: perform `createTurn` + `copyParts` + `status = 'queued'` inside a **single `room.transaction`** so a regenerated turn with complete uploads is created directly as `'queued'` (never transiently `'uploading'`) and `wakeBridge(room)` fires after commit.

### Implementation Plan
1. **Validate all required replay inputs before mutating state in `chat.ops.regenerate`** (`worker/src/api/chat.ts`):
   - Compute `keptUploads = keep(parse<UploadSpec[]>(r.uploads, []))`, `keptParts = keep(replayParts(room, a.id, a.turn))`, and `chatFiles = parse<JobFile[] | null>(r.chat_files, null)`.
   - Verify every `(u.path, i)` for `u` in `keptUploads` and `0 <= i < u.parts` is present in `keptParts` (and check `chatFiles !== null` if inline attachments were present).
   - If any part or inline file is missing, return `{ conflict: "Some attached files from that message are incomplete or no longer available. Re-attach the files and resend." }` **without** creating any new turn.
2. **Commit complete replays atomically**:
   - Wrap turn creation + `copyParts` + `status = 'queued'` in one `room.transaction(...)` (or pass `parts` directly into `createTurn` so `status` is set to `'queued'` in the same transaction once all parts are inserted).
   - Call `wakeBridge(room)` and `chatHint(room, a.id)` after the transaction commits.
3. **Update the `/regenerate` route handler** (`worker/src/api/chat.ts` lines 466–472) to return `409` with `r.conflict` when `"conflict" in r`, `201` with `{ turn: r.turn }` on success, and `409` `"Only the last turn can be regenerated"` on `null`.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts`:
  - Create a turn with a 2-part upload, upload only part 0, cancel the turn, call `regenerate`:
    - Assert HTTP 409 with a clear reattachment message.
    - Assert no new `uploading` turn was created in `jobs`.
    - Submit a new ordinary message in the same thread and assert `jobs.claim` claims it immediately!
  - Create a turn with a complete 2-part upload, finish it, call `regenerate`:
    - Assert HTTP 201, new turn has `status: "queued"`, both parts exist in `job_inputs`, and `jobs.claim` claims it.
- Run: `npx vitest run tests/worker-api-chat.test.ts`

---

## PS-071 · Finishing an older turn can leave its inline replay attachments in storage

**Medium · Confirmed · Chat attachment retention** — Primary: [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) (near line 532)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`pruneReplay`, lines 158–163):
  ```ts
  const older = `select id from jobs where thread_id = ? and (? or turn < (select max(turn) from jobs where thread_id = ?))`;
  room.sql.exec(`update jobs set chat_files = null where chat_files is not null and status not in ${ACTIVE_SQL} and id in (${older})`, ...);
  ```
- When turn 2 is created while turn 1 is still `'running'` (or `'queued'`):
  1. `createTurn` calls `pruneReplay(room, threadId)`.
  2. `pruneReplay` intentionally skips clearing turn 1's `chat_files` because turn 1 is still in `ACTIVE_SQL` (the bridge might still need to read `chat_files`).
  3. Later, turn 1 finishes (`jobs.update` line 532) or is cancelled (`cancelJob` line 300). Both call `keepChatInputs(room, r)` (which only copies `job_inputs` if `r.turn === max(turn)`) and `delete from job_inputs where job_id = ?` — **but neither clears `chat_files` on turn 1**!
- **Impact**: Turn 1 is no longer the latest turn (so it can never be regenerated), yet its potentially large inline `chat_files` (images, context bundles) remain stored in the Durable Object's SQLite database until a future turn is created or the DO cold-starts and runs schema housekeeping (lines 249–251 of `worker/src/api/chat.ts`).

### Affected Callers & Edge Cases
- `worker/src/api/jobs.ts`:
  - `jobs.update` (lines 532–535, when `finishing` is true — `status` becomes `'done'` or `'error'`).
  - `cancelJob` (lines 299–303, when `status` becomes `'cancelled'`).
- Edge cases:
  - **Latest turn finishes**: if turn 2 is the latest turn (`r.turn === max(turn)`), its `chat_files` **MUST be preserved** so the user can regenerate or edit turn 2!
  - **Older turn finishes while newer turn exists**: if `r.turn < (select max(turn) from jobs where thread_id = r.thread_id)` (or the thread is soft-deleted), `chat_files` on `r.id` (and any other finished superseded turns in that thread) MUST be set to `null` and any stray `chat_input_parts` for `r.id` deleted.
  - **Standalone (non-chat) jobs (`r.thread_id == null`)**: `chat_files` is already `null`; no-op.
  - **Regenerating the latest turn after older turn finishes**: must continue to succeed with all inline `chat_files` and `chat_input_parts` intact.

### Implementation Plan
1. **Add a shared cleanup helper in `worker/src/api/jobs.ts`** (e.g., `pruneFinishedChatFiles(room, r)` or export/share `pruneReplay` logic):
   - When `r.thread_id != null`, inside the same transaction as `keepChatInputs(room, r)` and `delete from job_inputs where job_id = ?`:
     ```sql
     update jobs set chat_files = null
     where id = ? and chat_files is not null
       and (not exists (select 1 from chat_threads where id = ? and deleted_at is null)
            or turn < (select max(turn) from jobs where thread_id = ?))
     ```
     and delete any `chat_input_parts` for `id` under the same condition.
2. **Call it in both terminal paths in `worker/src/api/jobs.ts`**:
   - `jobs.ops.update` when `finishing` is true (right beside `keepChatInputs(room, r)` at line 533).
   - `cancelJob` (right beside `keepChatInputs(room, r)` at line 301).

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts` (or `tests/worker-api-jobs.test.ts`):
  - Queue turn 1 with inline `files`, claim turn 1 (status `'running'`), queue turn 2 with inline `files` in the same thread.
  - Finish turn 1 (and in a second test, cancel turn 1):
    - Query SQLite directly: assert turn 1's `chat_files` is `null` and `chat_input_parts` has 0 rows for turn 1.
    - Assert turn 2's `chat_files` is still present.
    - Finish turn 2 and call `regenerate` on turn 2 → succeeds with turn 2's attachments intact.
- Run: `npx vitest run tests/worker-api-chat.test.ts tests/worker-api-jobs.test.ts`

---

## Step-Wide Verification Gate

Run before marking Step 23 complete:
```bash
npm run typecheck
npx vitest run tests/worker-api-jobs.test.ts tests/worker-api-chat.test.ts tests/worker-api-bridge.test.ts tests/worker-api-bridge-e2e.test.ts tests/bridge-lib.test.ts
npm test
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓ (includes `tsc -p worker` and `tests/tsconfig.worker.json`); `npx vitest run tests/worker-api-jobs.test.ts tests/worker-api-chat.test.ts tests/worker-api-bridge.test.ts tests/worker-api-bridge-e2e.test.ts tests/bridge-lib.test.ts` ✓; `npm test` ✓ (143 files, 1,375 tests); `npm run lint` ✓.

- [x] PS-069 — Fixed. Room migration 4 (`worker/src/schema.ts`, "job claim lease") adds `jobs.claim_id`; every `claim` (`worker/src/api/jobs.ts`) stores a fresh `clm_…` lease and returns it as `claimId`. `holdsClaim` checks it in `update`, `getInput` (`?claimId=`), `saveSubtasks` and `chat.followUp`: a call naming a lease must name the job's latest one. A bridge from before leases names none and is still matched by device (the rollout rule; once every Mac runs this bridge it can be made strict). `BridgeApi` (`bridge/lib.ts`) remembers each claimed job's lease and sends it with `update`, `input`, `subtasks` and `followUp`, so no caller had to change. Tests: the same Mac reclaims a stale job and gets a new lease; the old lease's update, input and subtasks are refused (409/404/409), the new lease's input and finish are accepted; a malformed lease is a 400; `BridgeApi` attaches the lease to every call for that job and not to others ✓.
- [x] PS-070 — Fixed. `jobs.update` answers a finish repeated by the same run (same device and lease, job already in that status) with `{ ok: true }` and changes nothing; a cancelled job still says cancelled; another lease, another status or another device is still 409. The bridge sends every finish through `deliverFinal`, which retries network errors, timeouts and 408/429/5xx with the same payload (1, 2, 4, 8 s; 5 attempts; stops on shutdown) and never retries a refusal. In `handleSourcesJob`, `handlePipelineJob` and `handleJob`, delivering the finish is separate from the work: if it still fails it is logged and the job left to go stale, never reported as an error (the 400-without-files fallback is kept). Tests: a repeated finish keeps the saved output and result file; the real bridge process against the Worker, with the test server losing the first finish before the Worker (503) and the second after it saved (502), ends `done` with the full answer after 3 identical finishes carrying one lease and nothing logged as undelivered; `deliverFinal` retries 503/network/502 and stops at a 409 or after its attempts ✓.
- [x] PS-068 — Fixed. `chat.regenerate` (`worker/src/api/chat.ts`) checks every part of every kept upload (`replayGap`, by path and part, not a count) and inline files before creating anything, and returns `{ conflict }` → HTTP 409 with "Re-attach the files and resend" when something is missing. A complete replay goes into `createTurn` with its parts, which inserts them and queues the turn in the same transaction (never left "uploading"); `edit` uses the same path. Tests: a 2-part upload with only part 0, cancelled, can't be regenerated (409, no uploading turn) and the next message in the thread is claimed at once; a complete 2-part upload regenerates straight to `queued` with both parts and is claimed ✓.
- [x] PS-071 — Fixed. `dropSupersededReplay` (`worker/src/api/jobs.ts`) clears `chat_files` and `chat_input_parts` of a turn that ends (finish in `update`, or `cancelJob`) when a newer turn exists or its chat was deleted, in the same transaction as `keepChatInputs`; the latest turn keeps its copy. Tests (finish and cancel): turn 1 running while turn 2 is sent, then ends — its `chat_files` is null and its parts gone, turn 2's files stay, and regenerating turn 2 after it finishes hands the bridge turn 2's file ✓.

[Previous step](22-pipeline-cache-and-cancellation.md) · [Next step](24-chat-history-and-polling.md)
