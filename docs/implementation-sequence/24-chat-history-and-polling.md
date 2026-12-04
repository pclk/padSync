# 24 · Chat history and polling

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step fixes three correctness bugs in Worker chat history and incremental polling (`PS-047`, `PS-048`, `PS-067`) and evaluates/optimizes three SQLite query performance bottlenecks (`PS-097`, `PS-098`, `PS-099`) across `worker/src/api/chat.ts`, `worker/src/api/jobs.ts`, `src/lib/chat-api.ts`, and `src/components/chat/useChat.ts`.

- **Builds on**: [23 · Job claims and terminal delivery](23-job-claims-and-terminal-delivery.md) (claim leases and clean reclaim behavior).
- **Depended on by**: [25 · Chat selection and typing](25-chat-selection-and-typing.md) (chat UI relies on trustworthy, complete, and non-corrupted turn polling).
- **Cross-cutting invariants & pitfalls**:
  - **Live Durable Object SQLite schema migrations**: `worker/src/index.ts` (line 102) executes `area.schema` on every cold start. Any new columns on `jobs` (e.g., `output_rev`, `thinking_rev`, `rev` / monotonic update revision) MUST be added via a guarded `pragma table_info(jobs)` migration, never an unguarded `ALTER TABLE ADD COLUMN`.
  - **Web + Native client compatibility**: `ios/PadSync/Chat/ChatClient.swift` fetches whole threads via `GET /api/chat/threads/:id` (no `since`/`from` query params) and decodes `Turn` JSON (`jobId`, `turn`, `status`, `output`, `error`). Keep all new fields on `Turn` and `ThreadResponse` additive/optional so both `ChatClient.swift` and older web tabs continue decoding cleanly, and keep `since` (ISO timestamp) working alongside any new monotonic cursor (`sinceRev` or revised `since`) during rollout.
  - **Cross-device verification (`AGENTS.md`)**: `PS-047` and `PS-048` affect live chat streaming and incremental polling across devices; verify both unit/Worker tests AND cross-device sync behavior where applicable.
  - **Measured performance decisions (`PS-097`, `PS-098`, `PS-099`)**: for `PS-098` and `PS-099` (both Low severity), explicitly measure read savings vs write/index maintenance overhead on both short and long histories before committing extra indexes; record before/after medians in the Handoff.

## Key Files & References

- [worker/src/api/chat.ts](../../worker/src/api/chat.ts) — `getTurns` (line 115), `chat.ops.list` (line 258), `chat.ops.get` (line 281), HTTP routes (lines 391–484)
- [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) — `subtasksOf` (line 328), `jobs` schema & indexes (lines 347–371), `jobs.ops.list` (line 385), `jobs.ops.claim` (line 441), `jobs.ops.update` (line 487), `TurnDelta` / `chatHint` (lines 221–233)
- [worker/src/index.ts](../../worker/src/index.ts) — Durable Object cold-start schema runner (line 102)
- [src/lib/chat-api.ts](../../src/lib/chat-api.ts) — `getThread` (line 61), `mergeTurns` (line 100), `applyTurnDelta` (line 138), `pollCursor` (line 156)
- [src/lib/chat-types.ts](../../src/lib/chat-types.ts) — `Turn`, `ThreadResponse`, `Subtask`
- [src/components/chat/useChat.ts](../../src/components/chat/useChat.ts) — incremental polling (`since`, `pollCursor`, `mergeTurns`, `applyTurnDelta`)
- [ios/PadSync/Chat/ChatClient.swift](../../ios/PadSync/Chat/ChatClient.swift) — native iOS chat client (`turns(thread:)`)
- [tests/worker-api-chat.test.ts](../../tests/worker-api-chat.test.ts) — Worker chat API & polling tests
- [tests/worker-api-jobs.test.ts](../../tests/worker-api-jobs.test.ts) — Worker job listing & subtask tests
- [tests/chat-api-merge.test.ts](../../tests/chat-api-merge.test.ts) — client `mergeTurns`, `applyTurnDelta`, `pollCursor` tests
- [tests/chat-api-regression.test.ts](../../tests/chat-api-regression.test.ts) — chat polling/API regression tests
- [tests/chat-realtime.test.ts](../../tests/chat-realtime.test.ts) — realtime `TurnDelta` frame tests

---

## PS-047 · Incremental chat polling can merge stale text after a replacement or reclaim

**Medium · Confirmed · Chat recovery** — Primary: [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (near line 129)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`getTurns`, lines 115–155), incremental polling accepts `from="turn:outputLen[:thinkingLen]"` and slices the running turn's `r.output` and `r.thinking` by **code-point length alone**:
  ```ts
  const outputOffset = running ? Math.min(cpLength(r.output), offsets[r.turn!] ?? 0) : 0;
  const thinkingOffset = running ? Math.min(cpLength(r.thinking), thinkingOffsets[r.turn!] ?? 0) : 0;
  ```
- On the client (`src/lib/chat-api.ts` `mergeTurns`, lines 116–123), the client blindly prepends `old.output.slice(0, t.outputOffset)` to `t.output`!
- Two normal server transitions **replace** `output` or `thinking` under the same `turn` / `jobId` without preserving the old prefix:
  1. **Stale reclaim (`jobs.claim`, line 468)**: resets `output = ''`, `thinking = ''`, and the new execution streams a completely different answer. If the client still holds 50 chars from the abandoned run, it polls with `from=1:50:0`; once the new run writes 60 chars, the server returns `outputOffset: 50` + chars 50..60 of the *new* run, and the client stitches the first 50 chars of the *old* run onto the tail of the *new* run!
  2. **Full replacement mid-run (`jobs.update` with `u.output !== undefined` or `u.thinking !== undefined`, e.g., after a tool preamble moves into thinking or a failed update resends full text)**: if the realtime WebSocket replacement frame is dropped, `"old answer"` replaced by `"new answer plus"` has `cpLength >= 10`, so polling with offset 10 returns `" plus"` and the client displays `"old answer plus"`!
- **Impact**: Readers see silently corrupted answers combining text from an abandoned run or pre-replacement buffer with the new run's tail.

### Affected Callers & Edge Cases
- `worker/src/api/jobs.ts` (`claim`, `update`, `TurnDelta`, `chatHint`)
- `worker/src/api/chat.ts` (`getTurns`)
- `src/lib/chat-types.ts` (`Turn`)
- `src/lib/chat-api.ts` (`mergeTurns`, `applyTurnDelta`, `pollCursor`)
- `src/components/chat/useChat.ts`
- Edge cases:
  - **Append-only vs replacement updates in `jobs.update`**:
    - `u.append !== undefined` (when `u.output === undefined`) is an append → `output_rev` stays unchanged!
    - `u.output !== undefined`: check whether `u.output.startsWith(r.output)` (a harmless full resend that strictly extends the previous prefix) vs a true replacement (`!u.output.startsWith(r.output)`). Only bump `output_rev` on a true replacement (or on `claim`/reclaim)! Same for `thinking` (`u.thinking !== undefined && !u.thinking.startsWith(r.thinking)` → bump `thinking_rev`).
  - **Reclaim (`jobs.claim`)**: always bump both `output_rev = output_rev + 1` and `thinking_rev = thinking_rev + 1` when resetting `output = '', thinking = ''`.
  - **Legacy clients omitting revisions in `from`**: if a client sends the old 3-part format `turn:len:tlen` without revisions, either treat it conservatively (return full text when `output_rev > 0`) or accept optional 5-part `turn:len:tlen:outRev:thinkRev` where missing rev defaults to `0` (so `0 !== output_rev` cleanly forces a full text resync after any replacement/reclaim!).
  - **Realtime `TurnDelta` (`chatHint` + `applyTurnDelta`)**: include `outputRev` and `thinkingRev` on `TurnDelta`. If a non-replacement delta (`offset > 0`) arrives with `d.outputRev !== old.outputRev`, `applyTurnDelta` must return `null` so `useChat` falls back to a full fetch instead of splicing onto a stale prefix!

### Implementation Plan
1. **Add `output_rev integer not null default 0` and `thinking_rev integer not null default 0` columns to `jobs`** (`worker/src/api/jobs.ts` + guarded `pragma table_info(jobs)` migration in `worker/src/index.ts`).
2. **Increment revisions on non-prefix replacements and reclaims** (`worker/src/api/jobs.ts`):
   - In `claim`: set `output_rev = output_rev + 1, thinking_rev = thinking_rev + 1` (whenever `pick.status === 'running'` or unconditionally on claim).
   - In `update`: bump `output_rev` if `u.output !== undefined && !output.startsWith(r.output)`; bump `thinking_rev` if `u.thinking !== undefined && !thinking.startsWith(r.thinking)`.
   - Include `outputRev` and `thinkingRev` in `TurnDelta` (`chatHint`).
3. **Version-check `from` offsets in `getTurns`** (`worker/src/api/chat.ts`):
   - Parse `turn:outLen:thinkLen[:outRev[:thinkRev]]`.
   - Only apply `outputOffset` when `running && clientOutRev === r.output_rev`; otherwise set `outputOffset = 0` and return the full `r.output`. Same for `thinkingOffset` and `r.thinking_rev`.
   - Return `outputRev: r.output_rev` and `thinkingRev: r.thinking_rev` on each `Turn`.
4. **Update client cursor & merge in `src/lib/chat-api.ts` and `src/lib/chat-types.ts`**:
   - Add `outputRev?: number; thinkingRev?: number;` to `Turn` and `TurnDelta`.
   - Update `pollCursor(turns)` to emit `${t.turn}:${cpLen(t.output)}:${cpLen(t.thinking)}:${t.outputRev ?? 0}:${t.thinkingRev ?? 0}`.
   - In `mergeTurns`: if `t.outputOffset > 0` and `(old?.outputRev ?? 0) !== (t.outputRev ?? 0)`, refuse to splice stale text (skip or trigger full refresh).
   - In `applyTurnDelta`: if `d.output.offset > 0 && (old.outputRev ?? 0) !== (d.outputRev ?? 0)` (or same for thinking), return `null` to trigger a full fetch; when `offset === 0`, update `outputRev`/`thinkingRev` to the incoming delta's revision.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts` and `tests/chat-api-merge.test.ts`:
  - **Dropped replacement frame**: stream `"old answer"`, replace with `"new answer plus"` (dropping the WS frame), then poll incrementally with old offset + old rev → server returns `outputOffset: 0` with full `"new answer plus"`, client displays `"new answer plus"`.
  - **Reclaim**: stream `"abandoned run"`, advance clock and reclaim, stream `"fresh run longer text"`, poll incrementally with old offset + old rev → server returns `outputOffset: 0` with full `"fresh run longer text"`.
  - **Normal append**: verify `output_rev` does not increment on appends and incremental delta slicing still works.
- Run: `npx vitest run tests/worker-api-chat.test.ts tests/chat-api-merge.test.ts tests/chat-realtime.test.ts`

---

## PS-048 · A completion in the poll cursor’s millisecond can be missed

**Medium · Confirmed · Chat updates** — Primary: [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (near line 123)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`getTurns`, line 125 and `chat.ops.get`, lines 281–286):
  - `chat.ops.get` returns `now: iso(now)!` (millisecond resolution). The client (`src/components/chat/useChat.ts`) saves that `now` as `since.current` and passes `?since=<iso>` on the next poll.
  - `getTurns` filters with strict inequality: `updated_at > ? or status in ('uploading', 'queued', 'running')`.
- In `src/lib/chat-api.ts` (`mergeTurns`, line 104 and `applyTurnDelta`, line 141):
  - Client merges also discard updates with equal timestamps: `if (old && old.updatedAt >= t.updatedAt) continue;`!
- **Impact**: If a poll runs at millisecond `T` (observing `status: 'running'`) and the turn completes (`status: 'done'`) in that exact same millisecond `T` (common on fast completions or under deterministic/coarse clocks), the next incremental poll asks for `updated_at > T` and misses the terminal row, while `mergeTurns` would also drop an incoming turn sharing `old.updatedAt`! The UI remains stuck showing `"running"`.

### Affected Callers & Edge Cases
- `worker/src/api/jobs.ts` (every mutation to `jobs`: `insertJob`, `claim`, `update`, `cancelJob`, `saveSubtasks`, `cancelSubtask`, `putInput`, `forkThread`, `chat.delete`)
- `worker/src/api/chat.ts` (`getTurns`, `chat.ops.get`, `GET /api/chat/threads/:id`)
- `src/lib/chat-types.ts` (`Turn`, `ThreadResponse`)
- `src/lib/chat-api.ts` (`getThread`, `mergeTurns`, `applyTurnDelta`)
- `src/components/chat/useChat.ts` (`since` / `cursor` ref)
- Edge cases:
  - **Monotonic revision counter**: a room-wide or per-thread monotonic integer `rev` (stored on `jobs.rev` and advanced via a room counter table or `max(rev) + 1`, e.g., `nextJobRev(room)` backed by a single-row counter or `meta` key in SQLite) guarantees **strict total ordering** even when 100 mutations happen in the same millisecond!
  - **Every mutation to a chat turn must bump `rev`**: `insertJob`, `putInput` (when moving to `queued`), `claim`, `update`, `cancelJob`, `saveSubtasks`, `cancelSubtask`, `chat.delete` (cancelling active turns), `forkThread`.
  - **Thread-level cursor**: `chat.ops.get` returns `cursor` (or `rev`: the current max `rev` observed for the thread/room, e.g., `string` or `number`) alongside `now` (for backward compatibility). On the next poll, the client passes `sinceRev=<cursor>` (or `since` for legacy clients), and `getTurns` filters `rev > ? or status in ('uploading', 'queued', 'running')`!
  - **Client-side `mergeTurns` / `applyTurnDelta` ordering**: compare `t.rev` when both `old.rev` and `t.rev` are present (`if (old && old.rev !== undefined && t.rev !== undefined) { if (old.rev >= t.rev) continue; }`), falling back to `updatedAt` only for legacy payloads lacking `rev`!

### Implementation Plan
1. **Add monotonic `rev integer not null default 0` to `jobs`** (`worker/src/api/jobs.ts` + guarded migration in `worker/src/index.ts`, plus a single-row sequence or `pragma`/meta counter `nextJobRev(room)` that increments strictly on every `jobs` mutation).
2. **Stamp `rev = nextJobRev(room)` on every `jobs` insert/update** (`insertJob`, `claim`, `update`, `cancelJob`, `saveSubtasks`, `cancelSubtask`, `putInput` queue transition, `chat.delete`, `forkThread`, `queueCopied`) and include `rev` on `Turn` and `TurnDelta`.
3. **Support monotonic cursor in `GET /api/chat/threads/:id`** (`worker/src/api/chat.ts`):
   - Accept optional `sinceRev` query param (non-negative integer).
   - Return `rev: maxRev` (the thread's/room's current monotonic revision at read time) in `chat.ops.get`.
   - In `getTurns`, when `sinceRev !== undefined`, filter `rev > ? or status in ('uploading', 'queued', 'running')` (keeping legacy `since` timestamp support for older clients, optionally changing `updated_at >= ?` as an extra safety net for legacy callers).
4. **Adopt `sinceRev` and `rev`-based merge on the web client**:
   - Update `src/lib/chat-types.ts`, `src/lib/chat-api.ts` (`getThread`, `mergeTurns`, `applyTurnDelta`), and `src/components/chat/useChat.ts` to store and send `sinceRev` and compare `rev` in `mergeTurns` / `applyTurnDelta`.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts` and `tests/chat-api-merge.test.ts`:
  - Fix `room.now()` to a constant timestamp `T`: poll while turn is `running` (returns `rev = R1`), complete the turn at the **exact same timestamp `T`** (bumps `rev = R2 > R1`), then poll with `sinceRev = R1` → assert the completed `done` turn is returned and `mergeTurns` updates status to `"done"`.
  - Test `applyTurnDelta` with equal `updatedAt` but higher `rev` → assert delta is applied.
- Run: `npx vitest run tests/worker-api-chat.test.ts tests/chat-api-merge.test.ts tests/chat-api-regression.test.ts`

---

## PS-067 · Opening a thread with 101 turns exceeds the SQL bind limit

**High · Confirmed · Chat history** — Primary: [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) (near line 332)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (line 128), `getTurns` calls `subtasksOf(room, rows.map((r) => r.id))` passing **every** returned turn ID.
- In `worker/src/api/jobs.ts` (lines 328–335):
  ```ts
  export function subtasksOf(room: RoomContext, jobIds: string[]): Map<string, Subtask[]> {
    const out = new Map<string, Subtask[]>();
    if (!jobIds.length) return out;
    const rows = room.sql.exec<{ job_id: string; data: string; cancel: number }>(
      `select job_id, data, cancel from job_subtasks where job_id in (${jobIds.map(() => "?").join(", ")}) order by job_id, cast(substr(id, 2) as integer)`,
      ...jobIds,
    ).toArray();
  ```
- Cloudflare Durable Objects SQLite (`workerd`) enforces a strict **100 bound parameters per SQL statement** limit (confirmed by probe: 100 accepted, 101 rejected!).
- **Impact**: Opening any chat thread with 101+ turns — even if it has zero subtasks — throws a SQLite bind-limit error and makes the entire thread unreadable on both web and native iOS clients!

### Affected Callers & Edge Cases
- `subtasksOf` in `worker/src/api/jobs.ts` is called by `getTurns` in `worker/src/api/chat.ts` (line 128). Check for any other `in (${...map(() => "?")})` queries across `worker/src/` (`jobs.claim` uses `a.agents` and `a.busy`, which are small; verify no other unbounded `IN (...)` exists).
- Edge cases:
  - **Full thread fetch (`since === undefined && jobId === undefined`)**: joining `job_subtasks s join jobs j on j.id = s.job_id where j.thread_id = ?` uses only **1** bound parameter regardless of whether the thread has 100 or 10,000 turns!
  - **General `subtasksOf(room, jobIds)` batching**: even for incremental fetches or arbitrary `jobIds` arrays (e.g., 150 active/updated turns), chunk `jobIds` into slices of at most `50` (well under the 100-param limit) inside `subtasksOf` so `subtasksOf` itself can **never** exceed the bind limit!
  - **Ordering preservation**: preserve `order by job_id, cast(substr(id, 2) as integer)` for every job's subtask list regardless of chunking or join strategy.

### Implementation Plan
1. **Batch `jobIds` inside `subtasksOf` (`worker/src/api/jobs.ts` lines 328–343)**:
   - Chunk `jobIds` into batches of `MAX_SQL_BINDS = 50` (or `80`), executing the `SELECT` per batch and merging into `out`.
2. **Optional fast-path for whole-thread reads (`subtasksForThread(room, threadId)`)**:
   - When `getTurns` fetches a full thread (no `since`/`sinceRev` and no `jobId`), use a single 1-bind query:
     ```sql
     select s.job_id, s.data, s.cancel
     from job_subtasks s
     join jobs j on j.id = s.job_id
     where j.thread_id = ?
     order by s.job_id, cast(substr(s.id, 2) as integer)
     ```
   - For incremental or single-job fetches, use the batched `subtasksOf(room, jobIds)`.
3. **Audit `worker/src/api/`** for any other dynamic `IN (?, ?, ...)` queries that could exceed 100 parameters.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts` (and/or `tests/worker-api-jobs.test.ts`):
  - Open threads with **100, 101, and 500 turns** — both with no subtasks and with subtasks on turns 1, 101, and 500 — through both full and incremental (`sinceRev`) fetches.
  - Assert every turn and subtask is returned in exact turn and subtask ID order with zero bind-limit errors.
  - Also test `subtasksOf(room, ids)` directly with 250 `jobIds` to verify batching.
- Run: `npx vitest run tests/worker-api-chat.test.ts tests/worker-api-jobs.test.ts`

---

## PS-097 · Substring search reads old answers across all candidate threads

**Medium · Confirmed · Worker chat search** — Primary: [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (near line 263)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`chat.ops.list`, lines 258–269):
  ```sql
  select ${COLS} from chat_threads t
  where deleted_at is null and archived = ? and (? is null or notebook_id = ?)
    and (? = '' or title like ? or exists (select 1 from jobs j where j.thread_id = t.id and (question like ? or output like ?)))
  order by pinned desc, last_message_at desc nulls last, created_at desc limit 50
  ```
- Because `%q%` is a leading-wildcard `LIKE`, SQLite cannot use a B-tree index and performs a full scan over every turn's `question` and `output` text across every candidate thread — especially expensive on **no-match** queries where it reads every historical answer in the room!
- **Evidence**: Local SQLite 31-trial no-match medians grew linearly from 3.77 ms (50 threads × 50 4 KB answers) to 37.89 ms (500 threads × 50 4 KB answers).

### Affected Callers & Edge Cases
- `chat.ops.list` (`GET /api/chat/threads?q=...&notebookId=...&archived=...`).
- **Critical constraints to preserve**:
  1. **Partial-word / substring matching**: `LIKE '%foo%'` matches inside words (e.g., `"graph"` matches `"subgraph"`), NOT just word prefixes! Standard FTS5 `unicode61` only indexes whole tokens/prefixes, whereas SQLite **FTS5 `trigram` tokenizer** (`tokenize='trigram'`) supports arbitrary case-insensitive substring queries for `q.length >= 3`!
  2. **Short queries (`q.length < 3`)**: FTS5 `trigram` cannot index 1–2 character substrings; fall back cleanly to the existing `LIKE` scan (or handle `q.length < 3` with `LIKE` while using FTS5 trigram for `q.length >= 3`).
  3. **Verify FTS5 availability in `workerd` Durable Object SQLite**: test whether `create virtual table ... using fts5(..., tokenize='trigram')` is compiled into the installed Cloudflare `workerd` SQLite runtime before committing to it!
  4. **Exact semantics parity**: preserve `notebook_id` filter, `archived` filter, `deleted_at is null`, `pinned desc, last_message_at desc nulls last, created_at desc limit 50` ordering, case-insensitivity, and special characters (`%`, `_`, quotes in `q` — escape FTS5 phrase queries with `"..."` and double internal quotes `""`!).
  5. **Write-cost control**: do **not** update the FTS index on every streaming `jobs.update` chunk! Index `question` on `insertJob` (and transcript update), `title` on thread create/patch, and `output` only when a turn finishes (`finishing` / terminal `status`) — plus fallback `LIKE` check on the tiny number of currently `running` turns (`status = 'running'`) so in-progress answers remain searchable with near-zero streaming write overhead!

### Implementation Plan
1. **Verify FTS5 `trigram` support in the Worker test runtime** (`worker` / `workerd` SQLite).
2. **Design & benchmark the search index** (if FTS5 `trigram` is supported):
   - Create an FTS5 trigram table (e.g., `chat_search_fts`) indexing `(thread_id unindexed, job_id unindexed, text)` with `tokenize='trigram'`, backfilled idempotently on migration for existing rows.
   - Maintain entries on thread title create/patch, job insert/transcript, job finish (`output`), and thread delete (never on mid-stream `running` deltas).
   - In `chat.ops.list`, for `q.length >= 3`: match threads via `t.id in (select thread_id from chat_search_fts where text match ?)` (escaping `q` as a double-quoted FTS5 phrase, plus checking any `status = 'running'` turns with `LIKE`) and verify with `LIKE` if needed for exact SQLite ASCII-case parity.
   - If FTS5 `trigram` is unavailable in `workerd`, document the probe result and evaluate an alternative (e.g., trigram inverted index table or bounded search) with measurements.
3. **Measure before/after**: record no-match latency on 50 and 500 threads (50 × 4 KB answers each), hit-set/order parity, and index write cost during job completion.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts`:
  - Verify exact hit set and ordering (`pinned`, `last_message_at`, `created_at`) for: substring inside a word (`"sub"` in `"subgraph"`), 1–2 char queries, case-insensitive matches, quotes/`%`/`_` characters in `q`, `notebookId` and `archived` filters, matches in `title`, `question`, old `output`, currently `running` `output`, and soft-deleted threads excluded.
  - Record before/after benchmark numbers in the Handoff.

---

## PS-098 · Incremental chat queries scan historical turns to return a single active turn

**Low · Confirmed · Worker chat polling** — Primary: [worker/src/api/chat.ts](../../worker/src/api/chat.ts) (near line 123)

### Problem & Root Cause
- In `worker/src/api/chat.ts` (`getTurns`, lines 123–127):
  ```sql
  select * from jobs where thread_id = ? and (? is null or id = ?)
    and (? is null or updated_at > ? or status in ('uploading', 'queued', 'running')) order by turn
  ```
- Because of the `OR status in (...)` predicate (and `(? is null or ...)`), SQLite scans all historical turns of the thread on every incremental poll even when only 1 active turn exists.
- **Evidence**: At 1,000 turns, 31-trial local SQLite medians were 0.162 ms current vs 0.052 ms for disjoint queries + partial active-status index; at 80 turns, the current single query was slightly faster.
- **Note**: Under `PS-048`, incremental polling moves from `updated_at > ?` to monotonic `rev > ?`. Coordinate any index here (`jobs(thread_id, rev)` and/or partial index `jobs(thread_id, turn) where thread_id is not null and status in ('uploading', 'queued', 'running')`) directly with `PS-048` so you don't create redundant indexes!

### Affected Callers & Edge Cases
- `getTurns` in `worker/src/api/chat.ts`.
- Edge cases:
  - Must return identical rows and `order by turn` whether a turn is active (`uploading`, `queued`, `running`) or just transitioned to terminal (`done`, `error`, `cancelled`) with `rev > sinceRev`.
  - If splitting into two disjoint branches (`UNION` / two indexed queries: `where thread_id = ? and rev > ?` + `where thread_id = ? and status in ('uploading', 'queued', 'running')`), deduplicate by `id` and sort by `turn`.
  - **Cost/benefit check**: if the extra partial index's write overhead is negligible (a partial index `where thread_id is not null and status in ('uploading', 'queued', 'running')` only contains active turns — typically 0–2 rows!), it has near-zero write cost while making long-thread polls `O(1)`. Measure both 80-turn and 1,000-turn cases and record the decision and numbers in the Handoff.

### Implementation Plan
1. Coordinate with `PS-048`: add `create index if not exists jobs_thread_rev_idx on jobs(thread_id, rev) where thread_id is not null` and evaluate `create index if not exists jobs_thread_active_idx on jobs(thread_id, turn) where thread_id is not null and status in ('uploading', 'queued', 'running')`.
2. In `getTurns` (`worker/src/api/chat.ts`), branch cleanly on the three distinct query shapes instead of `(? is null or ...)`:
   - Single job (`jobId` given): `select * from jobs where thread_id = ? and id = ?`
   - Full fetch (no `sinceRev`/`since`): `select * from jobs where thread_id = ? order by turn`
   - Incremental fetch (`sinceRev` given): `UNION` (or two indexed queries deduplicated by `id`, sorted by `turn`) covering `rev > ?` and active statuses.
3. Verify `EXPLAIN QUERY PLAN` uses the indexes and benchmark 80-turn vs 1,000-turn threads + write cost.

### Verification & Regression Tests
- Add tests in `tests/worker-api-chat.test.ts` verifying identical results and ordering across active, newly-finished, equal-timestamp, and 1,000-turn threads.
- Record 80-turn and 1,000-turn before/after medians and write-cost measurements in the Handoff.

---

## PS-099 · Listing standalone notebook jobs traverses newer chat turns it will discard

**Low · Confirmed · Worker job history** — Primary: [worker/src/api/jobs.ts](../../worker/src/api/jobs.ts) (near line 387)

### Problem & Root Cause
- In `worker/src/api/jobs.ts` (`jobs.ops.list`, lines 385–389):
  ```ts
  const [col, value] = f.sectionId ? ["section_id", f.sectionId] : ["notebook_id", f.notebookId ?? ""];
  const rows = room.sql.exec<JobRow>(
    `select * from jobs where thread_id is null and ${col} = ? order by created_at desc, rowid desc limit ?`,
    value, f.limit ?? 20,
  ).toArray();
  ```
- The existing index (line 360) is `create index if not exists jobs_notebook_idx on jobs(notebook_id, created_at)` — which indexes **both** standalone jobs (`thread_id is null`) AND chat turns (`thread_id is not null`)!
- In a notebook with heavy chat activity, SQLite walks backwards through potentially thousands of newer chat turns on `jobs_notebook_idx` only to discard every one of them via `thread_id is null`.
- **Evidence**: With 10,000 newer chat turns, local SQLite medians were 0.884 ms current vs 0.086 ms using a partial index `on jobs(notebook_id, created_at) where thread_id is null`, with all 20 results and tie ordering matching (and 0.086 ms for both on sparse notebooks).

### Affected Callers & Edge Cases
- `jobs.ops.list` (`GET /api/jobs?notebookId=...` and `GET /api/jobs?sectionId=...`).
- Edge cases:
  - A partial index `create index if not exists jobs_standalone_notebook_idx on jobs(notebook_id, created_at) where thread_id is null` is **not** maintained at all for chat turns (`thread_id is not null`), so chat writes pay **zero** index maintenance cost!
  - Check whether `jobs_notebook_idx` (line 360) is used by any other query; if not, keeping or replacing it cleanly avoids redundant index maintenance.
  - Tie-breaking: `order by created_at desc, rowid desc limit ?` must produce identical row order when multiple standalone jobs share the same `created_at` millisecond.

### Implementation Plan
1. Check all queries referencing `notebook_id` in `worker/src/api/jobs.ts` and `worker/src/api/chat.ts`.
2. Add partial index `create index if not exists jobs_standalone_notebook_idx on jobs(notebook_id, created_at) where thread_id is null` to `jobs.schema` in `worker/src/api/jobs.ts`.
3. Verify via `EXPLAIN QUERY PLAN` that `jobs.ops.list` with `notebookId` uses `jobs_standalone_notebook_idx` and preserves exact `created_at desc, rowid desc` tie ordering.

### Verification & Regression Tests
- Add a test in `tests/worker-api-jobs.test.ts`:
  - Seed standalone jobs (including equal `created_at` ties) plus many newer chat turns in the same `notebook_id`.
  - Assert `jobs.list({ notebookId })` returns the exact standalone jobs in `created_at desc, rowid desc` order and excludes all chat turns.
  - Record sparse vs chat-heavy before/after medians in the Handoff.

---

## Step-Wide Verification Gate

Run before marking Step 24 complete:
```bash
npm run typecheck
npx vitest run tests/worker-api-chat.test.ts tests/worker-api-jobs.test.ts tests/chat-api-merge.test.ts tests/chat-api-regression.test.ts tests/chat-realtime.test.ts
npm test
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/worker-api-chat.test.ts tests/worker-api-jobs.test.ts tests/chat-*.test.ts tests/worker-*.test.ts` ✓; `npm test` ✓ except one run of `tests/ink-tile-warm.test.ts` (a timing budget, failed once while the local Worker was still shutting down; 3 reruns pass, unrelated to this step); `npm run lint` ✓. Two devices against a local Worker in real workerd (`npm run build`, `npm run serve:devices`, then `check.mjs`, `subagents.mjs`, `ink.mjs`, `cards.mjs`, `cards-phone.mjs`, `live.mjs`): all pass, with migration 5 applied to the local room. Probe in workerd's Durable Object SQLite (a throwaway worker run with the repo's `workerd`): FTS5 with the trigram tokenizer, triggers and `RETURNING` work; 101 bound values fail with "too many SQL variables".

- [x] PS-047 — Fixed. Migration 5 (`worker/src/schema.ts`) adds `jobs.output_rev` / `thinking_rev`. A reclaim of a running job bumps both (a first claim has no text yet); `jobs.update` bumps one when its text is replaced rather than extended (a full resend that only extends keeps it). `getTurns` (`worker/src/api/chat.ts`) reads cursors `turn:len:tlen:outputRev:thinkingRev` and sends a delta only for the revision the device has (older cursors without revisions count as 0: whole text after any replacement); turns carry `outputRev`/`thinkingRev`, and realtime `TurnDelta`s carry them too. On the web (`src/lib/chat-api.ts`), `pollCursor` sends the revisions, and `mergeTurns` / `applyTurnDelta` never splice a delta onto another revision (`applyTurnDelta` returns null, so `useChat` fetches). Tests: appends and extending resends keep the revision and get deltas; a replacement (frame lost) polled with the old revision returns the whole new text and merges to it, while a stale-revision delta is never spliced; a reclaimed turn's new run comes back whole ✓.
- [x] PS-048 — Fixed. Every insert or change of a job takes the next number of a room-wide sequence (`jobs.rev`, set by two triggers from `job_rev`, so no write path can forget it). `GET /api/chat/threads/:id` takes `sinceRev` and returns `rev`; turns carry `rev`. `useChat` polls with `sinceRev` once the server has sent one (else `since`, for older servers), and `mergeTurns` / `applyTurnDelta` order by `rev` when both sides have it. The legacy time filter is now `>=`. Tests: with the clock fixed, a turn finished in the same millisecond as the previous poll comes back with `sinceRev` and merges to done; a realtime delta with the same time but a later rev applies, an equal rev doesn't; `sinceRev=-1` is a 400 ✓.
- [x] PS-067 — Fixed. `subtasksOf` asks `MAX_SQL_BINDS` (50) jobs at a time; a whole-thread read uses `subtasksOfThread` (one bound value). Tests: threads of 100, 101 and 500 turns, with sub-agent cards on turns 1, 101 and 500, open whole and incrementally with every turn and card in order, and no statement binds more than 100 values (node:sqlite allows more, so the test counts them; 101 and 500 fail on the previous code); `subtasksOf` with 250 jobs ✓. Other dynamic `in (…)` lists in `worker/src/api` are a bridge's agents and busy courses (a handful).
- [x] PS-097 — Fixed. Migration 5 adds `chat_search`, an FTS5 trigram index of each turn's question and, once finished, its answer, keyed by the job's rowid and kept by triggers that fire on insert, on a change of question or status, and on delete — never on streamed chunks. `chat.list`: under 3 characters, the old scan; otherwise the index finds candidate turns and `like` confirms them (same matching as before), plus a `like` on the few active turns (not indexed until they finish). `%` and `_` in a query are now literal (escaped), not wildcards. Tests: substrings inside words, ASCII case, 1–2 character queries, `%`, `_`, quotes, notebook and archive filters, titles, questions, old answers, a running answer (found before it's indexed and after), deleted chats left out ✓. Benchmark (node:sqlite, same queries; 50 turns per thread with 4 KB answers; no-match, median): 50 threads 3.62 → 0.23 ms; 500 threads 36.79 → 7.75 ms. Index cost: two statements per new turn and per status change.
- [x] PS-098 — Fixed. `getTurns` has three plain shapes: one job; the whole thread; or `rev > ?` (`jobs_thread_rev_idx`) plus active turns (`jobs_thread_active_idx`, a partial index holding only unfinished turns), merged by id and sorted by turn. Tests: `EXPLAIN QUERY PLAN` uses both indexes on a 1,000-turn thread, and an incremental poll returns just the new turn ✓. Benchmark (one running turn, median of 31): 80 turns 0.014 → 0.002 ms; 1,000 turns 0.062 → 0.002 ms.
- [x] PS-099 — Fixed. Migration 5 adds `jobs_standalone_notebook_idx on jobs(notebook_id, created_at) where thread_id is null`; `jobs.list` uses it (`jobs_notebook_idx` stays: `claim`'s notebook filter can use it). Test: three standalone jobs at the same millisecond listed newest first by insertion past 300 newer chat turns, and the plan uses the partial index ✓.

[Previous step](23-job-claims-and-terminal-delivery.md) · [Next step](25-chat-selection-and-typing.md)
