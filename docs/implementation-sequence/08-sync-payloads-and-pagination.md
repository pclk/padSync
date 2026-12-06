# 08 · Sync payloads and pagination

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step makes sync payload sizing, memory usage, pagination, and per-row sanitization strictly bounded and accurate across the Worker (`worker/src/core.ts`), the web sync engine (`src/lib/sync.ts`), the native sync engine (`ios/PadSync/Sync/SyncEngine.swift`), and HTML page import (`src/lib/html-page.ts`):

- **Builds on**: [07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md) (valid HLCs, equal-clock conflict handling, room generation tracking, and WebSocket snapshot triggering).
- **Enables**: [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (multi-batch background drain and off-main-actor decoding of bounded pull/snapshot pages).
- **Cross-cutting invariants**:
  - **First-row forward-progress exception**: Both client push batching (`withinBytes` in `src/lib/sync.ts`, `batch.entities.prefix` in `ios/PadSync/Sync/SyncEngine.swift`) and Worker pull/snapshot pagination (`worker/src/core.ts`) MUST always include at least the first row even if that single row exceeds the batch byte budget, so a large-but-valid row never deadlocks the cursor. However, `PS-038` ensures no accepted HTML import can produce a row exceeding Cloudflare Durable Objects' 8 MB SQL row limit.
  - **True UTF-8 byte measurement**: All byte budgets (`PUSH_BYTES = 2_500_000`, `PULL_BYTES = 3_000_000`, `SNAPSHOT_BYTES = 16_000_000`) must measure UTF-8 encoded byte length (not UTF-16 `.length`) and account for JSON envelope/framing overhead.
  - **Two-device verification**: Per [AGENTS.md](../../AGENTS.md), verify that importing a large HTML fixture and editing a second notebook propagates the unrelated edit to another signed-in device against a local Worker (`npm run check:devices`).

Trace one row through both client encoders and the Worker. Mix large and small rows, conflicts and multibyte text. Verify bounded progress and eventual agreement.

## Key Files & References

- **Worker**: [worker/src/core.ts](../../worker/src/core.ts) (`PULL_LIMIT`, `PULL_BYTES`, `SNAPSHOT_BYTES`, `cleanText`, `SyncStore.upsert`, `SyncStore.sync`, `SyncStore.snapshot`), [worker/src/index.ts](../../worker/src/index.ts) (`SyncRoom.fetch`, `SyncRoom.webSocketMessage`)
- **Web client**: [src/lib/sync.ts](../../src/lib/sync.ts) (`syncOnce`, `withinBytes`, `PUSH_BYTES`), [src/lib/html-page.ts](../../src/lib/html-page.ts) (`MAX_HTML_PAGE_CHARS`, `parseHtmlPage`), [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) (HTML import caller), [src/lib/pipeline.ts](../../src/lib/pipeline.ts) (`parseHtmlPage` caller)
- **iOS client**: [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) (`syncOnce` lines 271–275 push byte sizing)
- **Existing tests & docs**: [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts), [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts), [tests/html-page.test.ts](../../tests/html-page.test.ts), [tests/performance-sync.test.ts](../../tests/performance-sync.test.ts), [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md), [scripts/two-device/README.md](../../scripts/two-device/README.md)

---

## PS-003 · Row materialization can exceed the intended response memory budget

**High · Risk · Worker sync** — Primary: [worker/src/core.ts](../../worker/src/core.ts) (near line 196)

### Problem & Root Cause

- In [worker/src/core.ts](../../worker/src/core.ts) (lines 193–196), `SyncStore.sync` executes:
  ```ts
  const rows = this.sql.exec<Row>(
    "select id, kind, notebook_id, parent_id, data, hlc, deleted, seq from entities where seq > ? order by seq limit ?",
    since, PULL_LIMIT + 1,
  ).toArray();
  ```
  calling `.toArray()` materializes up to **2,001 complete rows** (including full `data` JSON strings with base64 pasted images or large HTML pages) into JS heap memory *before* the loop at line 199 enforces `PULL_BYTES` (3 MB).
- Similarly, `SyncStore.snapshot` (lines 229–232) calls `.toArray()` on up to `PULL_LIMIT` (2,000) full rows per iteration before checking `SNAPSHOT_BYTES` (16 MB).
- In an image-heavy or HTML-heavy room (e.g., 500–2,000 rows of 200 KB–1 MB each), `.toArray()` can allocate hundreds of megabytes in a single Durable Object isolate (Cloudflare Workers isolate memory limit is 128 MB) and crash the Worker even though the response page itself would have stopped after just a few rows.

### Affected Callers & Edge Cases

- **`Sql` interface** ([worker/src/core.ts](../../worker/src/core.ts) line 88): Currently typed as `exec<T>(...): { toArray(): T[] }`. Cloudflare's `SqlStorageCursor` is iterable (`for (const row of cursor)` / `.next()`), while `tests/sync-worker.test.ts` and `tests/helpers/room.ts` wrap `node:sqlite` (`stmt.all(...)` or `stmt.iterate(...)`).
- **Two-phase or chunked SQL fetch**: Even without changing the `Sql` interface to require lazy iterators (or in addition to supporting `Symbol.iterator` on `Sql` cursors), querying in small bounded chunks (e.g., `CHUNK = 50` or `100` rows, or fetching `(seq, length(cast(data as blob)))` first and then fetching full rows only up to the byte budget) guarantees peak memory stays proportional to `PULL_BYTES` / `SNAPSHOT_BYTES` rather than `PULL_LIMIT × max_row_size`.
- **`more` flag accuracy**: In `SyncStore.sync`, `more` must still be `true` whenever at least one row exists with `seq > cursor` (even if the chunk loop stopped early at `PULL_BYTES` or `PULL_LIMIT`). Check `EXISTS(SELECT 1 FROM entities WHERE seq > ? LIMIT 1)` (an index-only lookup on `entities_seq`) instead of fetching `PULL_LIMIT + 1` full rows!
- **Snapshot `fresh` filtering**: In `SyncStore.snapshot`, when `fresh === true`, deleted ink rows (`DROPPED_WHEN_DELETED`) are skipped and do not count toward `SNAPSHOT_BYTES`. Using a SQL `WHERE` clause or small chunks avoids materializing 2,000 deleted strokes unnecessarily.

### Implementation Plan

1. **Bound row materialization in `SyncStore.sync`** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Replace the single `limit PULL_LIMIT + 1` `.toArray()` call with a bounded chunked scan (e.g., `const SCAN_CHUNK = 64` or an iterable cursor if `Sql` exposes `[Symbol.iterator]` — chunked `WHERE seq > ? ORDER BY seq LIMIT ?` works identically on both `ctx.storage.sql` and `node:sqlite` with zero interface breakage, or even better: first query lightweight metadata `SELECT id, hlc, seq, octet_length(data) ...` or `length(cast(data as blob))` / small chunks).
   - Stop fetching as soon as `page.length >= PULL_LIMIT` or the UTF-8 byte budget (`PULL_BYTES`, see `PS-007`) is exceeded (keeping the first-row exception).
   - Compute `more` via a cheap index probe `SELECT 1 FROM entities WHERE seq > ? LIMIT 1` (using `lastSeq`), or by checking if the current chunk had unread rows remaining.
2. **Bound row materialization in `SyncStore.snapshot`** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Replace `PULL_LIMIT` (2,000) in the snapshot scan loop with a smaller bounded chunk (e.g., `64` or `100` rows, or dynamic chunking based on average row size), and when `fresh` is true, filter out `deleted = 1 AND kind IN ('stroke', 'textbox', 'image')` directly in SQL so deleted ink rows are never materialized at all.
   - Keep `last` advancing to the highest scanned `seq` (including skipped deleted ink rows when `fresh: true` — note: if filtering in SQL, advance `last` cleanly using the max `seq` or `top` when `done === true`).
3. **Avoid**: Do not load `PULL_LIMIT` full rows into an array before checking byte size.

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts):
  - Instrument the test `Sql` wrapper to count total rows materialized (`exec` calls and rows returned) during `sync()` and `snapshot()`.
  - Seed 500 large image rows (e.g., 500 KB each = 250 MB total) and pull one page (`PULL_BYTES = 3_000_000`). Assert:
    - The response stops at ~6 rows (within `PULL_BYTES`) and sets `more: true`.
    - Total rows read from SQLite for that page is bounded to a small chunk (e.g., `<= 64`, NOT 500 or 2,001).
    - Repeating pulls advances the cursor cleanly through all 500 rows with no gaps or duplicates.
  - Repeat for `snapshot()` with `fresh: true` and `fresh: false`.
- Run: `npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts`

---

## PS-007 · The client and Worker count UTF-16 units against byte budgets

**Medium · Confirmed · Sync protocol** — Primary: [src/lib/sync.ts](../../src/lib/sync.ts) (near line 586)

### Problem & Root Cause

- All three JS/TS budget checks measure UTF-16 code units (`.length`) instead of UTF-8 bytes, and omit JSON framing/envelope fields:
  1. [src/lib/sync.ts](../../src/lib/sync.ts) line 586 (`withinBytes`): `used += JSON.stringify(r).length;` (ignores UTF-8 expansion and request framing).
  2. [worker/src/core.ts](../../worker/src/core.ts) line 201 (`SyncStore.sync`): `bytes += own ? 0 : r.data.length;` (measures UTF-16 length of `r.data` only, ignoring `id`, `kind`, `notebookId`, `parentId`, `hlc`, `deleted`, JSON punctuation, and UTF-8 expansion).
  3. [worker/src/core.ts](../../worker/src/core.ts) line 239 (`SyncStore.snapshot`): `bytes += text.length;` (measures UTF-16 length of serialized row string).
- A CJK character takes 1 UTF-16 unit but 3 UTF-8 bytes; an emoji takes 2 UTF-16 units and 4 UTF-8 bytes. A multilingual notebook can therefore produce serialized UTF-8 payloads up to ~3× larger than the configured `PUSH_BYTES` (2.5 MB), `PULL_BYTES` (3 MB), or `SNAPSHOT_BYTES` (16 MB) budgets.
- On iOS, [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) lines 272–275 uses `e.data.serialized().count` (which *is* UTF-8 `Data.count`), but still omits the wire envelope fields (`id`, `kind`, `notebookId`, `parentId`, `hlc`, `deleted`, JSON keys/commas) and events payload.

### Affected Callers & Edge Cases

- **Intentional first-row exception**: `withinBytes` (web), `batch.entities.prefix` (iOS), `SyncStore.sync`, and `SyncStore.snapshot` MUST still allow the first row through even if that single row exceeds `max` bytes (preventing starvation).
- **Framing overhead**: Account for fixed JSON wrapper overhead (`{"since":...,"changes":[...],"events":[...]}` or `{"changes":[...],"cursor":...,"more":...,"head":...}`) and per-row comma + wire-envelope fields so the total serialized UTF-8 byte count never exceeds the budget for multi-row batches.
- **Performance**: Reuse a single module-level `const utf8 = new TextEncoder();` (or `Buffer.byteLength` in Node — use `TextEncoder` so it works identically in browsers, Cloudflare Workers, and Node without polyfills). Do not allocate a new `TextEncoder` per row.

### Implementation Plan

1. **Web client (`src/lib/sync.ts`)**:
   - Add a module-level `const encoder = new TextEncoder();` and `const utf8Bytes = (s: string) => encoder.encode(s).byteLength;`.
   - Update `withinBytes(rows, max, overhead = 0)` to serialize each wire row (or measure `utf8Bytes(JSON.stringify(row)) + (out.length ? 1 : 0)` for the comma), starting from `used = overhead` (e.g., request wrapper + serialized events bytes), retaining `if (out.length && used > max) break;`.
   - Also update `uploadBytes` in `updateSyncDebugRequest` (line 325) to report `utf8Bytes(payload)` rather than `payload.length`.
2. **Worker (`worker/src/core.ts`)**:
   - Add a module-level `const encoder = new TextEncoder();` and `utf8Bytes(s: string)`.
   - In `SyncStore.sync`: compute each non-own row's serialized wire byte size (including envelope keys/fields and comma) using `utf8Bytes`, plus fixed response envelope overhead, and break before exceeding `PULL_BYTES` (retaining `if (page.length && bytes > PULL_BYTES) break;`).
   - In `SyncStore.snapshot`: measure `utf8Bytes(text) + (parts.length ? 1 : 0)` against `SNAPSHOT_BYTES` (starting from fixed wrapper overhead), retaining the first-row exception so a single row > `SNAPSHOT_BYTES` still makes progress.
3. **iOS client (`ios/PadSync/Sync/SyncEngine.swift`)**:
   - Account for wire envelope overhead per entity (e.g., `e.data.serialized().count + e.id.utf8.count + e.hlc.utf8.count + e.notebookId.utf8.count + e.parentId.utf8.count + 96` or actual JSON framing) when slicing `batch.entities` against `Self.pushBytes`, keeping the first-row exception.

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts) and [tests/sync-snapshot.test.ts](../../tests/sync-snapshot.test.ts):
  - Create mixed ASCII, CJK (`"漢".repeat(...)`), and emoji (`"🧪".repeat(...)`) rows where UTF-16 `.length` is well under the budget but UTF-8 byte length exceeds it.
  - Assert that `withinBytes`, `SyncStore.sync` (pull), and `SyncStore.snapshot` all produce serialized JSON whose `new TextEncoder().encode(json).byteLength <= budget` whenever more than one row is included, while a single oversized row still passes through via the first-row exception.
- Run: `npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts tests/performance-sync.test.ts`

---

## PS-038 · Accepted HTML can produce a section too large to sync

**High · Confirmed · Sync storage** — Primary: [src/lib/html-page.ts](../../src/lib/html-page.ts) (near line 210)

### Problem & Root Cause

- In [src/lib/html-page.ts](../../src/lib/html-page.ts) line 18, `MAX_HTML_PAGE_CHARS = 4_000_000` (4 million UTF-16 chars). A 3,000,046-character multilingual HTML page passes `parseHtmlPage` (line 211) and produces a single `section` entity whose UTF-8 serialized `data` is ~9,000,140 bytes (especially when there are no `<section data-concept>` elements, or when a single concept section contains large inline base64 images or CJK text).
- Both clients allow an oversized first row in `withinBytes` / `SyncEngine.syncOnce`.
- Cloudflare Durable Objects enforce an **8 MB SQLite row limit** (and Worker WebSocket/request size limits). When the client tries to push that >8 MB section, the Worker fails/rejects the entire sync batch (`SyncStore.sync` commits batches atomically), leaving that section permanently `dirty = 1`.
- Because `syncOnce` reads `db.entities.where("dirty").equals(1).limit(ENTITY_BATCH)` and always tries to send the oversized row (often blocking the batch or causing the whole `POST /api/sync` / WS `sync` to fail with 400/500), **one permanently dirty oversized section halts sync for all unrelated notebooks and edits on that device**.

### Affected Callers & Edge Cases

- **HTML import callers**: [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) line 104 (`importHtml`) and [src/lib/pipeline.ts](../../src/lib/pipeline.ts) line 232 (bridge-generated study pages).
- **Per-section CSS duplication**: Notice [src/lib/html-page.ts](../../src/lib/html-page.ts) line 217 copies the entire document `<style>` (`css`) into *every* section's `HtmlSide`. A large stylesheet or embedded data URI in `<style>` can also inflate every section.
- **Legacy oversized rows already in IndexedDB / SQLite**: Even after `parseHtmlPage` enforces a safe per-section UTF-8 byte ceiling (well below Cloudflare's 8 MB SQL row limit — e.g., ≤ 2 MB per section to also stay comfortably inside `PUSH_BYTES = 2.5 MB` and `PULL_BYTES = 3 MB`), a device may *already* have a legacy oversized dirty row in IndexedDB.
- **Per-row isolation on sync failure**: If a sync push fails because one row exceeds the server's max row size (e.g., Worker returns a structured error identifying offending row IDs or `413` / `row_too_large`), the sync engine must not let that single un-syncable row permanently block unrelated dirty rows in other notebooks.

### Implementation Plan

1. **Enforce UTF-8 byte limits and safe splitting in `parseHtmlPage`** ([src/lib/html-page.ts](../../src/lib/html-page.ts)):
   - Define `MAX_HTML_SECTION_BYTES` (e.g., `2_000_000` UTF-8 bytes — safely under `PUSH_BYTES = 2.5 MB` and Cloudflare's 8 MB SQL row limit) and validate total UTF-8 byte size in addition to char count.
   - When a document has no `<section data-concept>` (or a single section exceeds `MAX_HTML_SECTION_BYTES`), automatically split it at safe top-level block boundaries (e.g., child elements / headings / paragraphs) into multiple sections that each fit within `MAX_HTML_SECTION_BYTES`, preserving CSS and adding a clear warning to `warnings`.
   - If a single atomic element (e.g., one 9 MB inline base64 image) cannot be split below `MAX_HTML_SECTION_BYTES`, reject the import with an actionable error message (or externalize/strip oversized embedded data) *before* committing to Dexie, rather than creating an un-syncable row.
2. **Validate row size explicitly in the Worker** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Define `MAX_ROW_BYTES` (e.g., `6_000_000` UTF-8 bytes, safely under Durable Object SQLite's 8 MB row limit).
   - Check serialized row size before SQLite `upsert` so an oversized row returns a structured `413` / `400` error containing the offending `id`s (or rejects only the oversized row with an explicit per-row error list) instead of crashing the Durable Object transaction.
3. **Quarantine / isolate permanently oversized legacy rows in the sync client** ([src/lib/sync.ts](../../src/lib/sync.ts) and [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift)):
   - If a local dirty row exceeds `MAX_ROW_BYTES` (legacy data) or is explicitly rejected by the server as `row_too_large`, quarantine it (e.g., record its ID in `meta` or mark an error state surfaced to the user with a recovery/export option) and exclude it from subsequent `pendingBatch` queries so unrelated edits in other notebooks continue syncing uninterrupted.

### Verification & Regression Tests

- Add tests in [tests/html-page.test.ts](../../tests/html-page.test.ts):
  - Pass a 3,000,046-character CJK/multibyte HTML fixture (9 MB UTF-8) to `parseHtmlPage`. Assert every resulting section's UTF-8 serialized `SectionData` is well under `MAX_HTML_SECTION_BYTES` (or rejected cleanly if unsplittable).
- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts) and [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts):
  - Seed a legacy oversized dirty row in IndexedDB alongside a normal dirty edit in a second notebook. Run sync and assert the normal edit in the second notebook reaches the Worker and another client, while the oversized row is reported/quarantined without blocking sync.
- Two-device verification: Import the large HTML fixture on one signed-in device, edit a second notebook, and verify the unrelated edit reaches the second signed-in device via the local Worker.
- Run: `npx vitest run tests/html-page.test.ts tests/sync-worker.test.ts tests/sync-socket-engine.test.ts`

---

## PS-046 · Conflict winners appended after pagination bypass the response budget

**Medium · Confirmed · Worker sync** — Primary: [worker/src/core.ts](../../worker/src/core.ts) (near line 207)

### Problem & Root Cause

- In [worker/src/core.ts](../../worker/src/core.ts) (lines 206–211), after `page` has already filled up to `PULL_BYTES` (3,000,000 bytes), `SyncStore.sync` unconditionally appends every `lostIds` conflict winner to `out`:
  ```ts
  const inPage = new Set(out.map(r => r.id));
  for (const id of lostIds) {
    if (inPage.has(id)) continue;
    const r = this.sql.exec<Row>("select ... where id = ?", id).toArray()[0];
    if (r) out.push(toWire(r));
  }
  ```
- These appended conflict rows are **never counted against `PULL_BYTES`**. As confirmed in the CSV fixture, pushing two stale large rows returned 4,000,316 bytes against a 3,000,000-byte budget; in a conflict-heavy reconnect (e.g., 50 stale image/HTML rows), a single reply can easily blow past WebSocket frame and memory limits.
- Furthermore, if a client marks a pushed row `dirty = 0` on receiving the reply *without* receiving its conflict winner in that same reply, the client would keep its stale local payload forever unless conflict acknowledgment is coupled to winner delivery!

### Affected Callers & Edge Cases

- **Critical convergence invariant**: In [src/lib/sync.ts](../../src/lib/sync.ts) (line 386) and [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (line 158), the client clears `dirty = 0` for *every* entity in `sent.entities` whose local `hlc` still matches `sent.hlc`.
  - If the Worker omits a conflict winner from `result.changes` to stay within `PULL_BYTES`, AND the client clears `dirty = 0` for that stale row anyway, the client will **never** re-push it and will **never** receive the winner (because the winner's `seq` may be `<= since`)!
  - Therefore, any conflict winner deferred beyond `PULL_BYTES` MUST either:
    1. Keep the losing row unacknowledged (`dirty = 1`) on the client (e.g., Worker returns `deferredIds?: string[]` or `unackedIds?: string[]` — or `ackedIds` — and sets `more: true`, so the client leaves those IDs `dirty = 1` and re-sends them on the next round, receiving their winners within budget), OR
    2. Be delivered on subsequent pull pages via a server-tracked cursor/pagination mechanism.
  - Option (1) (`deferred` / `unacked` IDs + `more: true`) is completely stateless on the server, preserves Durable Object simplicity, and guarantees that each conflict is acknowledged on the client *only after* its winning row has actually been delivered!
- **First-row exception**: If a single conflict winner alone exceeds `PULL_BYTES` and `out` is empty, deliver that one winner so the client always makes forward progress.

### Implementation Plan

1. **Budget conflict winners inside `PULL_BYTES` in `SyncStore.sync`** ([worker/src/core.ts](../../worker/src/core.ts)):
   - Track remaining UTF-8 byte budget (`bytes`) across both the `seq > since` page AND the `lostIds` loop.
   - For each `id` in `lostIds` not already in `inPage`:
     - Fetch the winning row and compute its UTF-8 serialized wire byte size.
     - If `out.length > 0 && bytes + rowBytes > PULL_BYTES`, do **not** append it; add `id` to `deferred: string[]` and set `more = true`.
     - Otherwise append it to `out` and add `rowBytes` to `bytes`.
   - Include `deferred?: string[]` (only when non-empty, for backward compatibility) in `SyncResult` (and forward it through `SyncReply` in [src/lib/sync-socket.ts](../../src/lib/sync-socket.ts)).
2. **Respect `deferred` on Web and iOS clients**:
   - In [src/lib/sync.ts](../../src/lib/sync.ts) (`syncOnce` line 386): exclude any ID in `reply.deferred` from `acked`, so those rows stay `dirty = 1` and are re-submitted on the next `runSync` loop iteration (`reply.more` is `true`), receiving their conflict winners cleanly within budget.
   - In [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) (`applySync` line 157) and [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift): parse optional `deferred` IDs from the reply JSON and skip clearing `dirty = 0` for those IDs.
3. **Avoid**: Do not silently drop `lostIds` without telling the client to keep them dirty, and do not re-allocate new `seq` numbers for existing winning rows just to force them into `seq > since` (which would churn `head` and spam broadcasts to all other devices).

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts):
  - Store 3 large winning rows (~1.8 MB each) at `seq` 1–3. Reconnect a stale client at `since = 3` pushing 3 stale versions of those same IDs.
  - Assert the first reply's serialized UTF-8 byte size is `<= PULL_BYTES` (or holds only 1 row if a single row exceeds it), `result.more === true`, and `result.deferred` lists the undelivered conflict IDs.
  - Simulate the client applying the reply (leaving `deferred` rows dirty) and syncing again until `more === false` and `deferred` is empty. Assert all 3 conflict winners arrive across bounded replies and the client converges completely.
- Add client-side tests in [tests/sync-socket-engine.test.ts](../../tests/sync-socket-engine.test.ts) and [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift) verifying `deferred` IDs remain `dirty = 1` until their winners arrive.
- Run: `npx vitest run tests/sync-worker.test.ts tests/sync-socket-engine.test.ts`

---

## PS-093 · Accepted stroke data is recursively sanitized twice per push

**Medium · Confirmed · Worker sync performance** — Primary: [worker/src/core.ts](../../worker/src/core.ts) (near line 214)

### Problem & Root Cause

- In [worker/src/core.ts](../../worker/src/core.ts):
  - Line 147 (`SyncStore.upsert`): calls `JSON.stringify(cleanText(c.data))` when storing each accepted entity.
  - Line 214 (`SyncStore.sync` return): calls `accepted.map(c => ({ ...c, data: cleanText(c.data) as Record<string, unknown> }))` to construct `broadcast.changes`.
- `cleanText` (lines 116–121) recursively walks every array element and object property, calling `v.map(cleanText)` on `pts` arrays containing thousands of numbers (e.g., 1,800 numbers per stroke) and allocating brand-new arrays and objects on **both** passes even though numbers never need sanitization.
- In the CSV benchmark (1,000 strokes × 1,800 numbers), this double pass took 24.1 ms and allocated 2,000 unnecessary point arrays.

### Affected Callers & Edge Cases

- **All entity kinds**: `cleanText` is still required for strings (stripping `\u0000` and fixing unpaired surrogates via `.toWellFormed()`) in `textbox`, `section`, `notebook`, `card`, `stroke` metadata (`color`, `device`, `tool`), and `events`.
- **Fast-path for numeric arrays / unchanged values**: Even in a single pass, if `cleanText` avoids allocating a new array/object when no child changed (or specifically fast-paths arrays of primitives where no element is a string/object), bulk ink pushes save both the duplicate pass AND the unnecessary point-array clone.
- **No mutation of caller input**: Keep `cleanText` pure (do not mutate `c.data` in place), and store the single cleaned copy on the accepted `WireEntity` object so both `upsert` (SQLite) and `broadcast` reuse the exact same cleaned `data` object.

### Implementation Plan

1. **Sanitize once per accepted row** in [worker/src/core.ts](../../worker/src/core.ts):
   - In `SyncStore.sync` (lines 179–180): sanitize `c.data` once when a row is accepted:
     ```ts
     const cleaned: WireEntity = { ...c, data: cleanText(c.data) as Record<string, unknown> };
     this.upsert(cleaned, ++seq);
     accepted.push(cleaned);
     ```
   - Update `upsert` to take already-cleaned data (or pass pre-serialized JSON / keep `cleanText` in `importRows` before calling `upsert`), and construct `broadcast` directly from `accepted` without calling `cleanText` a second time.
2. **Optimize `cleanText` to avoid copying unchanged numeric arrays** (optional, high-leverage bonus):
   - In `cleanText(v)`: for arrays, iterate with an index loop; only allocate a copy if an element's cleaned value `!==` the original element. For stroke `pts` (pure `number[]`), zero new arrays are allocated! Do the same for plain objects if no key or value changed.
   - Preserve exact behavior for strings containing `\0` or unpaired surrogates (`\uD800`–`\uDFFF`) in both keys and nested values.

### Verification & Regression Tests

- Add tests in [tests/sync-worker.test.ts](../../tests/sync-worker.test.ts):
  - Verify strings with `\0` and unpaired surrogates in nested object keys and values are sanitized identically in both stored SQLite rows and `broadcast.changes`.
  - Verify stroke `pts` numeric arrays are preserved with identical coordinates in both storage and broadcast.
  - Run a microbenchmark comparing 1,000 strokes × 1,800 numbers before and after, and record the comparable timings in the Handoff section.
- Run: `npx vitest run tests/sync-worker.test.ts tests/performance-sync.test.ts`

---

## Step-Wide Verification Gate

```bash
npm run typecheck
npx vitest run tests/sync-worker.test.ts tests/sync-snapshot.test.ts tests/sync-socket-engine.test.ts tests/html-page.test.ts tests/performance-sync.test.ts
npm test
```

If iOS files (`SyncEngine.swift`, `AppDatabase.swift`) were modified:

```bash
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
```

Two-device check against local Worker (`npm run serve:devices`, then):

```bash
npm run check:devices
```

## Handoff

Verification run (2026-12-04, Apple M5 Pro, Node 26.6): `npm run typecheck` ✓; `npm test` ✓ (135 files, 1272 tests; includes `tests/sync-worker.test.ts`, `sync-snapshot`, `sync-socket-engine`, `html-page`, `performance-sync`, `sync-recovery`); iOS `xcodebuild … test` ✓ (152 tests; new `SyncBudgetTests` ×3). After `npm run build` and `npm run serve:devices`: `check` 7 ✓, `subagents` 11 ✓, `cards` 3 ✓, `cards-phone` 5 ✓, `native-web` 5 ✓; `ink.mjs` 3 ✓ / 3 ✗ (the PS-002 eraser checks, unchanged, Step 11). One existing snapshot test used 8 MB rows, now over the row limit; it uses three 5.3 MB rows instead.

- [x] PS-003 — Fixed. `SyncStore.sync` reads row sizes first (`length(cast(data as blob))` plus the other fields, 256 at a time, no data) and then only the rows that go out, 32 at a time (`rowsAt`); `more` is an index probe past the last row taken. `snapshot` reads seqs in batches of 32 and skips deleted ink for a fresh device in SQL. Test (instrumented `Sql`, counting rows read with their data): 500 rows of 500 KB — the first page holds 5 rows within 3 MB, reads no more rows than it sends, pages through all 500 with no gap or repeat; snapshots read under 40 rows fresh or not; a fresh snapshot over 300 deleted strokes reads only the one live row ✓.
- [x] PS-007 — Fixed. Budgets are UTF-8 bytes of what is sent: `utf8Bytes` (one shared `TextEncoder`) in `worker/src/core.ts` and `src/lib/sync.ts`. The pull counts each row's full wire size and the reply envelope; the snapshot counts each row's text and comma; `withinBytes(rows, max, overhead)` counts each wire row, the comma, and the request's own bytes including its events, and the debug `uploadBytes` is UTF-8. iOS counts `SyncEngine.wireBytes` (data, fields, framing) after the request's own bytes and events. The first-row exception stays everywhere. Tests: CJK/emoji rows whose UTF-16 length fits but UTF-8 doesn't stay within the 3 MB page; a single oversized row still goes alone; `withinBytes` with CJK/emoji, overhead and the first-row case; iOS `countsTheEnvelopeAndUTF8` ✓.
- [x] PS-038 — Fixed. `parseHtmlPage` keeps every section's synced data under `MAX_HTML_SECTION_BYTES` (2 MB): a section too large is cut between its child blocks (recursively, keeping the wrapper element on every part; the first part keeps the concept, later ones get `<concept>~n`), styles over 1 MB or a single block too large on its own are refused before anything is stored, and the result still respects `MAX_HTML_SECTIONS`. The Worker refuses rows over `MAX_ROW_BYTES` (6 MB) by id in `rejected`, storing the rest of the push. Clients set such rows aside in meta `quarantine` (id → stamp) before pushing or when the room refuses them, read past them so they never take a batch's places, and retry once the row is edited again; the web sync badge and the iPad's `SyncBadge` show how many are held. Tests: a 3.0 M-character CJK page (~9 MB) becomes sections each ≤ 2 MB whose bodies join back to the page; a 3.2 MB emoji concept section splits with its concept and wrapper; a 3 MB single paragraph is refused; a 6.3 MB legacy dirty section is held while another notebook's edit reaches the room, later edits keep flowing, and the shrunken row goes; the Worker refuses only the huge row; iOS holds and later releases a huge row ✓. **Not done:** the two-device run with an imported large HTML page (covered by the unit and client-to-room tests above); a "recover/export" action for held rows beyond the badge's explanation.
- [x] PS-046 — Fixed. Conflict winners not already in the page are budgeted in the same bytes; those that don't fit are listed in `deferred` with `more: true` (the first goes even if large). Web (`syncOnce`) and iOS (`applySync(unacked:)`) leave `deferred` and `rejected` rows dirty, so the next round sends them again and gets their winners. Tests: three 1.8 MB winners against a stale device arrive across bounded replies with `deferred` steering the retries; the web client converges with all three rows clean; iOS keeps deferred and rejected rows dirty ✓. `deferred`/`rejected` are forwarded by the socket decoder too.
- [x] PS-093 — Fixed. Each accepted row is cleaned once; the same object is stored (its JSON computed once, reused for the same-stamp comparison) and broadcast. `cleanText` returns its input when nothing changed, so number arrays aren't copied. Test: `\0` and unpaired surrogates in keys and nested values come out the same in storage and broadcast, and the broadcast `pts` is the very array pushed ✓. Benchmark (1,000 strokes × 1,800 numbers, 15 runs after 3 warm-ups, same process): before (clean for storage + clean again for broadcast) median 41.4 ms, min 41.1 ms; after (one pass, shared) median 23.0 ms, min 22.7 ms; point arrays copied after: 0 of 1,000.

[Previous step](07-sync-clocks-and-room-recovery.md) · [Next step](09-native-sync-lifecycle.md)
