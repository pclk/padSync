# 15 · Offline notebook and PDF storage

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step closes three storage and handoff gaps spanning offline notebook creation, local-only PDF rendering on iPad, and server-side R2 PDF finalization:
1. **PS-055** fixes offline and guest-mode notebook creation in the iPad `WKWebView` Library so newly created notebooks are immediately accessible in the native `NotebookScreen` instead of hanging forever waiting for network sync.
2. **PS-056** transfers local-only PDF bytes into native `PDFStore` storage on import so the native iPad reader can render local PDF backgrounds offline and across cold launches.
3. **PS-066** eliminates a high-severity race in the Worker PDF API where a concurrent `abort` (or `sweepPdfs`) deletes a finalized R2 object while leaving the SQLite row marked `ready = 1`.

**Sequencing context:** Builds on Step 14 ([14 · PDF share inbox delivery](14-pdf-share-inbox-delivery.md), `StoreBridge` off-main-actor binary transfer patterns and `window.padsyncNative` versioning) and Step 05 ([05 · Worker schema and routing tests](05-worker-schema-and-routing-tests.md), Worker Durable Object schema evolution). Step 16 ([16 · Native rendering and snapshot recovery](16-native-rendering-and-snapshot-recovery.md), PS-053) builds directly on `PDFStore.swift` for bounded PDF rasterization.

**Cross-cutting invariants:**
- Every notebook opened in native `NotebookScreen` must have its `notebook` and `section` rows present in native SQLite before presentation (no infinite spinner offline or in guest mode).
- Every `ready` row in Worker `notebook_pdfs` must correspond to a readable object in R2—no concurrent abort or sweep may delete it.
- Keep `StoreBridge` binary transfers off `@MainActor` and bounded in memory (chunked for large PDFs up to 100 MiB).

## Key Files & References

- [src/components/Library.tsx](../../src/components/Library.tsx) — `open` and `newBlank` notebook creation/open flows (lines 294–305).
- [src/lib/store.ts](../../src/lib/store.ts) — `createNotebook`, `putEntities`, `logEvent` writing to Dexie (lines 30–81, 126–130).
- [src/lib/native.ts](../../src/lib/native.ts) — `openNotebookNative(id)` posting `{ type: "openNotebook", id }` (lines 15–21).
- [src/lib/native-store.ts](../../src/lib/native-store.ts) — `NativeStore` bridge (`get`, `put`, `log`) over `padsyncStore`.
- [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) — `importOne` local-only PDF flow (`local-${nanoid()}`, `cachePdf`, `createNotebook`, `openNotebookNative`) (lines 60–100, 126–132).
- [src/lib/pdf.ts](../../src/lib/pdf.ts) — `cachePdf` storing PDFs in browser IndexedDB.
- [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — `StoreBridge.handle`, `StoreBridgeHandler`.
- [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) — `Coordinator` URL interception for `/notebook?id=` (lines 91–107) and `bridgeScript` version.
- [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift) — `PDFStore.localFile(_:)` and `PDFStore.download(_:to:)` (lines 102–129).
- [worker/src/api/files.ts](../../worker/src/api/files.ts) — `files` area ops (`create`, `get`, `part`, `ready`, `cancel`, `unreachable`, `forget`), `sweepPdfs`, and `POST /api/pdfs` `complete`/`abort` routes (lines 74–236).
- [tests/worker-api-files.test.ts](../../tests/worker-api-files.test.ts) — existing Worker PDF API tests.
- [tests/notebook-creation-recovery.test.ts](../../tests/notebook-creation-recovery.test.ts) — existing notebook creation recovery tests.
- [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift) — existing Swift `StoreBridge` tests.

## PS-055 · Creating a notebook offline can open a native screen waiting for its own local creation

**Medium · Confirmed · Native offline library** — Primary: [src/components/Library.tsx](../../src/components/Library.tsx) (near line 302)

### Problem & Root Cause
In [src/components/Library.tsx](../../src/components/Library.tsx#L301-L305):
```ts
const newBlank = () => mutate(async () => {
  const id = await createNotebook("Untitled notebook", [], undefined, undefined, undefined, current || undefined);
  markOpened(id);
  if (!openNotebookNative(id)) router.push(`/notebook?id=${id}`);
});
```
`createNotebook` ([src/lib/store.ts](../../src/lib/store.ts#L67-L81)) writes the new `notebook` entity, its initial `section` entities, and the `notebook_create` event **only into browser Dexie**. Then `openNotebookNative(id)` ([src/lib/native.ts](../../src/lib/native.ts#L16-L21)) opens the native `NotebookScreen`, which reads exclusively from native SQLite (`AppDatabase`). The same pattern occurs in `PdfImport.tsx` line 127 (`openNotebookNative(made[0])`) and `Library.tsx` line 298 (`open(item)`).

When the iPad is offline or in guest mode, Dexie never syncs the new rows to the Worker, so native SQLite never receives them. `NotebookScreen` remains stuck waiting for the notebook indefinitely (verified in a single-device simulator fixture: still waiting after 10 s, with no native entity for the last-open ID).

### Affected Callers & Edge Cases
- **All web-to-native notebook creation/open entry points**:
  1. `Library.tsx` `newBlank()` (line 301) — blank notebook creation.
  2. `PdfImport.tsx` `importOne()` / `importBook()` / `importPage()` -> `runImport()` (line 127) — PDF, EPUB, and HTML notebook imports.
  3. `Library.tsx` `open(item)` (line 294) — reopening a notebook created earlier offline or in guest mode.
- **`WebScreen` URL interception**: [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift#L94-L100) observes `web.url` and intercepts `/notebook?id=<id>` navigations, bouncing them back to `onOpenNotebook(id)`. Therefore, simply calling `router.push("/notebook?id=...")` inside the native app will STILL trigger native `NotebookScreen` unless explicitly bypassed—which makes **direct local handoff via `StoreBridge`** the cleanest and most native-consistent fix!
- **Clock/HLC consistency**: `StoreBridge` `op: "put"` ([ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L57-L65)) accepts Dexie-shaped entities, stamps fresh HLCs with `db.device`, marks them `dirty = true`, saves them to native SQLite, and triggers `onWrite()` (`sync.requestSync`). Mirroring `[nb, ...secs]` via `store.put(...)` (and `store.log(...)` for the event) makes the notebook immediately live in native SQLite in both guest mode and signed-in offline mode.
- **Partial/offline edits on reopen**: When `open(item)` runs inside the native app and `await store.get(item.id)` returns `undefined` (a Dexie-only notebook created before this fix or during a transient handoff failure), copy the notebook and its live Dexie children (`db.entities.where("notebookId").equals(item.id)` where `!deleted`) via `store.put(...)` before calling `openNotebookNative(item.id)`.
- **Error handling**: If `store.put(...)` fails (e.g., native storage error), surface the error in `Library` instead of opening an empty native screen.

### Implementation Plan
1. Add a helper `handoffNotebookToNative(notebookId: string)` (e.g., in [src/lib/native-store.ts](../../src/lib/native-store.ts) or [src/lib/store.ts](../../src/lib/store.ts)):
   - Checks `const store = nativeStore(); if (!store) return false;`.
   - Reads the notebook and its live child entities from Dexie (`db.entities.where("notebookId").equals(notebookId).toArray()`, filtering `!e.deleted`).
   - Calls `await store.put(entities)`.
   - Returns `true`.
2. In `createNotebook` ([src/lib/store.ts](../../src/lib/store.ts#L67-L81)):
   - After the Dexie transaction commits `[nb, ...secs]` and `notebook_create` event, if `nativeStore()` is present, immediately mirror `[nb, ...secs]` via `store.put([nb, ...secs])` and log the event via `store.log([ev])` (if `store.version >= 3`).
3. In `Library.tsx` `open(item)` (lines 294–299):
   - When `nativeStore()` is present and `!newTab`, check `if (!(await store.get(item.id))) await handoffNotebookToNative(item.id);` before calling `openNotebookNative(item.id)`.
4. Verify `PdfImport.tsx` (which calls `createNotebook` then `openNotebookNative(made[0])`) automatically benefits from step 2 so imported PDFs, EPUBs, and HTML pages open natively offline too.

### Verification & Regression Tests
- Add unit tests in [tests/notebook-creation-recovery.test.ts](../../tests/notebook-creation-recovery.test.ts) and [tests/native-store.test.ts](../../tests/native-store.test.ts):
  - With a mocked `nativeStore()` (`put`, `log`, `get`), call `createNotebook(...)` and verify `store.put` receives the notebook + all initial sections with matching IDs and `notebookId`.
  - Simulate a Dexie-only notebook where `store.get(id)` returns `undefined`, invoke the open handoff, and verify all live entities for that notebook are pushed to `store.put` before `openNotebookNative(id)` is called.
- Simulator check (guest mode AND signed-in offline mode): create a blank notebook in the web Library, verify it opens immediately in native `NotebookScreen`, draw a stroke, close back to Library, and reopen it.

---

## PS-056 · Local-only PDF bytes are unavailable to the native reader

**Medium · Confirmed · Native offline PDF** — Primary: [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift) (near line 102)

### Problem & Root Cause
In [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L83-L98), importing a PDF with **Local only** checked assigns `documentId = "local-" + nanoid()`, skips `/api/pdfs` upload, calls `await cachePdf(documentId, file)` (saving the `Blob` only in browser IndexedDB `db.pdfs`), and creates the notebook with `section.data.pdf.documentId = "local-..."`.

When the native iPad reader opens that notebook, `PDFStore.localFile(_ id:)` ([ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift#L102-L110)) looks only in `Application Support/pdfs/<id>.pdf`. Finding nothing, it falls through to `Self.download(id, to: file)` (`GET /api/pdfs?id=local-...`), which fails offline or returns 404 from the server. Every PDF page opens without its background.

### Affected Callers & Edge Cases
- **Large PDFs up to 100 MiB**: `MAX_PDF_BYTES` is 100 MiB. Sending a 100 MiB PDF as a single base64 string over `WKWebView` `postMessage` would allocate ~300+ MiB across JS and Swift. Transfer in bounded chunks (e.g., 4–8 MiB slices matching `PDF_PART_BYTES`, written sequentially to a temporary file in `Application Support/pdfs/` off `@MainActor`, then atomically moved to `<safeId>.pdf` on commit, cleaning up the temp file on abort/failure).
- **PDF signature & ID validation**: Validate `id` matches `^[A-Za-z0-9_-]{1,100}$` (no path traversal) and verify the assembled file starts with `%PDF-` before moving into place in `PDFStore`.
- **Non-local (uploaded) PDFs on iPad**: Optionally also write uploaded PDFs to native `PDFStore` during import (or keep it for `local-*` first; writing both avoids a redundant download on the importing iPad right after upload!).
- **`local-` IDs from another device**: In `PDFStore.localFile(_ id:)`, if `id.hasPrefix("local-")` and the file does not exist in `Application Support/pdfs/`, immediately throw `Failure.unavailable("This PDF is stored on another device only")` without hitting `/api/pdfs`.
- **Reopening after cold launch**: Because `PDFStore.folder` is `Application Support/pdfs/` (persistent across launches), once written atomically by `StoreBridge`, cold-launching offline will find the file immediately at line 104 (`FileManager.default.fileExists`).
- **Older native builds without `savePdf`**: Gate on `store.version` (or feature flag on `window.padsyncNative`). If unavailable when `inNativeApp()` is true, surface a clear message instead of silently creating an unreadable native notebook.

### Implementation Plan
1. In [ios/PadSync/Notebook/PDFStore.swift](../../ios/PadSync/Notebook/PDFStore.swift):
   - Expose `static func fileURL(for id: String) -> URL` (sanitizing/validating `id`).
   - Add `static func save(id: String, from tempURL: URL) throws` (or chunked staging helpers `appendPdfChunk` / `commitPdf` / `discardPdf` writing to `<folder>/.staging-<id>.tmp` off the main actor, verifying `%PDF-` header, and moving atomically into `fileURL(for: id)`).
   - In `localFile(_ id:)` (line 102): after the `fileExists` check, if `id.hasPrefix("local-")`, throw `Failure.unavailable("This local-only PDF is stored on another device only")` instead of calling `Self.download`.
2. In [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift):
   - Add chunked PDF write ops (`savePdfChunk { id, offset, base64, reset? }`, `commitPdf { id, size }`, `discardPdf { id }`) handled off `@MainActor` via `Task.detached` in `StoreBridgeHandler.userContentController` (and testable via `StoreBridge.handle`).
   - Ensure `WebScreen.bridgeScript` advertises the capability (e.g., `version: 4` or `pdfStore: true`).
3. In [src/lib/native-store.ts](../../src/lib/native-store.ts):
   - Add `savePdf(id: string, blob: Blob, signal?: AbortSignal): Promise<void>` that slices `blob` into 4 MiB chunks, encodes each chunk to base64, sends `savePdfChunk`, and calls `commitPdf` at the end (calling `discardPdf` on abort/error).
4. In [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L95-L98):
   - When `local` is true (or whenever `nativeStore()` supports `savePdf`), call `await store.savePdf(documentId, file, signal)` alongside `cachePdf(documentId, file)` before `createNotebook(...)`.

### Verification & Regression Tests
- In [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift):
  - Test chunked `savePdfChunk` + `commitPdf` writes exact bytes to `PDFStore.fileURL(for: id)` and rejects non-`%PDF-` payloads or invalid IDs (`../x`).
  - Test `PDFStore.localFile("local-missing")` throws `Failure.unavailable` without making a network request.
- In [tests/native-store.test.ts](../../tests/native-store.test.ts) and [tests/pdf-import.test.ts](../../tests/pdf-import.test.ts):
  - Verify `savePdf` chunks a multi-chunk `Blob`, calls `commitPdf`, and calls `discardPdf` if aborted mid-transfer.
  - Verify local-only PDF import invokes `store.savePdf(documentId, file)` before `createNotebook`.
- Simulator regression check: import a local-only PDF on iPad, force-quit the app, turn off networking / disconnect Worker, cold-launch, open the notebook, and verify every PDF page background renders.

---

## PS-066 · Concurrent cancellation can delete a finalized PDF

**High · Confirmed · Worker PDF storage** — Primary: [worker/src/api/files.ts](../../worker/src/api/files.ts) (near line 215)

### Problem & Root Cause
In [worker/src/api/files.ts](../../worker/src/api/files.ts#L210-L231), `POST /api/pdfs` handles `action: "abort"` and `action: "complete"` with a classic check-then-act race across Durable Object SQLite and R2:
1. Both `abort` and `complete` first call `ctx.room("files", "get", { id })` (line 210) and check `if (row.ready)` (line 212).
2. If `abort` and `complete` arrive concurrently while `row.ready` is `false`, both pass line 212.
3. `complete` assembles the multipart upload in R2 (line 224), validates the `%PDF-` signature and size (lines 227–228), calls `ctx.room("files", "ready", { id })` (line 229), and returns `200 { ready: true }`.
4. `abort` then resumes at lines 214–217: calls `bucket.delete(row.key)` (**destroying the finalized R2 object**), calls `ctx.room("files", "cancel", { id })` (which returns `false` because `ready = 1`), **ignores the `false` return value**, and still returns `200 { cancelled: true }`.

The importing device keeps rendering the PDF from its local cache, while every other device (including the iPad) gets 404/storage errors when trying to download the object from R2.

The same race exists in `sweepPdfs` ([worker/src/api/files.ts](../../worker/src/api/files.ts#L74-L84)): `unreachable` reads rows without reserving them, deletes them from R2, and only afterwards calls `forget`.

### Affected Callers & Edge Cases
- **State transitions must be serialized inside the Durable Object**: Because each room Durable Object executes SQLite transactions serially, reserving an exclusive state in SQLite **before** touching R2 guarantees that `complete`, `abort`, and `sweepPdfs` can never mutate the same R2 object concurrently.
- **State encoding without breaking existing rooms**:
  - `notebook_pdfs.ready` is currently `integer not null default 0` (`0 = pending`, `1 = ready`).
  - You can either add a `status` column via Step 05's ordered schema upgrade runner OR extend `ready` / add an explicit state column:
    - `0` = `pending` (accepting parts; eligible for `beginComplete`, `beginCancel`, or `claimUnreachable` after 24 h)
    - `1` = `ready` (finalized; readable via `GET /api/pdfs`; `complete` is idempotent `200 { ready: true }`; `abort` returns `409 Conflict`)
    - `2` = `completing` (exclusive lock for `complete`; `abort` returns `409 Conflict`; `part` upload rejected; `complete` retries are idempotent and can finish validation!)
    - `3` = `deleting` (exclusive lock for `abort` / `sweepPdfs`; `complete` returns `409` or `404`; `part` upload rejected; safe to abort multipart + `bucket.delete` + `forget`)
  - Note: Check `GET /api/pdfs` (line 179) and `import` (line 168) — they check `row.ready === 1` (make sure `toPdf` maps `ready: r.ready === 1` strictly, NOT `!!r.ready`, because `!!2` and `!!3` would be truthy!!).
- **Crash recovery**:
  - If `complete` crashes in R2 while the row is in `completing` (`2`), a client retry of `action: "complete"` is allowed to re-enter and finish (just like lines 220–226 already support retrying after R2 completed). If abandoned for > 24 h (`created_at < now - DAY`), `claimUnreachable` can reclaim stuck `completing` rows too.
  - If `abort` crashes after transitioning to `deleting` (`3`) and before `forget`, `claimUnreachable` should also pick up `deleting` (`3`) rows so their R2 objects and SQLite rows are eventually cleaned up.
- **`PUT /api/pdfs/:id/parts/:n`**: Line 246 and `ops.part` (line 115) must only accept parts when state is `pending` (`ready = 0`), rejecting `completing`/`deleting`/`ready`.

### Implementation Plan
1. In [worker/src/api/files.ts](../../worker/src/api/files.ts):
   - Define explicit constants `PDF_PENDING = 0`, `PDF_READY = 1`, `PDF_COMPLETING = 2`, `PDF_DELETING = 3` (or a migrated `state` column; if using `ready` integers, ensure `toPdf` checks `r.ready === PDF_READY` and also exposes `state`).
   - Add atomic room ops inside `files.ops`:
     - `beginComplete(room, { id })`: in a transaction, reads row; if missing -> `{ status: "missing" }`; if `PDF_READY` -> `{ status: "ready", row }`; if `PDF_DELETING` -> `{ status: "conflict" }`; if `PDF_PENDING` or `PDF_COMPLETING` -> updates to `PDF_COMPLETING` and returns `{ status: "completing", row }`.
     - `ready(room, { id })`: updates `ready = PDF_READY` ONLY `where id = ? and ready = PDF_COMPLETING` (returns boolean); deletes `notebook_pdf_parts`.
     - `beginCancel(room, { id })`: in a transaction, reads row; if missing -> `{ status: "missing" }`; if `PDF_PENDING` or `PDF_DELETING` -> updates to `PDF_DELETING` and returns `{ status: "deleting", row }`; if `PDF_READY` or `PDF_COMPLETING` -> returns `{ status: "conflict" }`.
     - `claimUnreachable(room, { limit })`: in a transaction, selects unreachable rows (including stuck `PDF_DELETING` rows, `PDF_PENDING`/`PDF_COMPLETING` older than 24 h, or rows for deleted/missing notebooks) and transitions them to `PDF_DELETING` before returning them.
     - `forget(room, { ids })`: deletes `notebook_pdf_parts` and `notebook_pdfs` ONLY `where id = ? and ready = PDF_DELETING`.
   - Update `POST /api/pdfs` (lines 208–230):
     - For `action: "abort"`: call `beginCancel` FIRST. Return `404` on `missing`, `409` on `conflict`. Only after `beginCancel` succeeds, abort R2 multipart upload, call `bucket.delete(row.key)`, and call `forget([row.id])`.
     - For `action: "complete"`: call `beginComplete` FIRST. Return `404` on `missing`, `200 { ready: true }` on `ready`, `409` on `conflict`. Only after `beginComplete` succeeds, assemble/validate in R2 and call `ready`. If R2 validation fails (bad signature/size/incomplete parts), consider transitioning back `PDF_COMPLETING -> PDF_PENDING` (or leave `PDF_COMPLETING` if parts are incomplete? Better: check parts count/sizes before `beginComplete` or revert `PDF_COMPLETING -> PDF_PENDING` on 400 incomplete-parts so the client can still upload remaining parts or abort!).
   - Update `sweepPdfs` (lines 74–84) to call `claimUnreachable` instead of `unreachable`, then delete from R2, then call `forget`.

### Verification & Regression Tests
- Expand [tests/worker-api-files.test.ts](../../tests/worker-api-files.test.ts) with deterministic interleaving tests using a stubbed `R2Bucket` with controllable deferred promises:
  - **Interleaving 1 (`abort` starts, pauses before R2, `complete` runs)**: verify `abort` wins `beginCancel`, `complete` gets `409` (or `404`) and does not mark `ready`, and R2 object is deleted.
  - **Interleaving 2 (`complete` starts, pauses during R2 `complete()`/`head()`, `abort` arrives)**: verify `complete` wins `beginComplete`, `abort` immediately gets `409` without calling `bucket.delete`, and after `complete` finishes, `GET /api/pdfs` returns the URL and R2 object is readable.
  - **Interleaving 3 (`complete` fails with incomplete parts, then client retries or aborts)**: verify `completing -> pending` rollback allows subsequent `abort` or completion to succeed.
  - **Sweep race**: verify `sweepPdfs` claims rows atomically via `claimUnreachable` and never deletes a row that transitioned to `completing` or `ready`.
- Run: `npx vitest run tests/worker-api-files.test.ts`.

## Step-Wide Verification Gate

Before marking Step 15 complete, run:
```bash
npm run typecheck
npx vitest run tests/worker-api-files.test.ts tests/notebook-creation-recovery.test.ts tests/native-store.test.ts tests/pdf-import.test.ts
xcodebuild test -project ios/padSync.xcodeproj -scheme padSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' -only-testing:PadSyncTests/StoreBridgeTests
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/worker-api-files.test.ts tests/notebook-creation-recovery.test.ts tests/native-store.test.ts tests/pdf-import.test.ts tests/native-handoff.test.ts` ✓; `npm test` ✓ (140 files, 1310 tests); iOS `xcodebuild … test` ✓ (175 tests; new `ios/PadSyncTests/NativePdfTests.swift` ×3).

- [ ] PS-055 — Fixed in code. `createNotebook` (`src/lib/store.ts`) puts the new notebook and its sections into the app's store through the bridge as soon as they're saved, and logs its `notebook_create` event there (version ≥ 3); a failure surfaces to the caller. `handoffNotebookToNative(id)` copies a notebook that only this browser store has (and its live rows) into the app's store; `Library.open` runs it before `openNotebookNative`, inside `mutate` so an error shows in the Library. Blank notebooks, PDF/EPUB/HTML imports (all `createNotebook`) are covered. Tests (`tests/native-handoff.test.ts`): a new notebook's `put` carries the notebook and both sections with its id, plus the event; a browser-only notebook's live rows (not the deleted section) are put before opening, and one the app already has isn't copied ✓. **Pending:** simulator check in guest mode and signed-in offline (create, open natively, draw, reopen).
- [ ] PS-056 — Fixed in code. Bridge version 5: `savePdfChunk` / `commitPdf` / `discardPdf` (handled off the main thread) append base64 chunks in order to a staging file in `Application Support/pdfs/`, then check size and `%PDF-` and move it into place (`PDFStore.stagePdfChunk`/`commitPdf`/`discardPdf`, ids limited to `[A-Za-z0-9_-]{1,100}`). `nativeStore().savePdf` sends 4 MiB chunks and discards on failure or abort; `importOne` calls it after `cachePdf` (Local only and uploaded PDFs both), and an older app refuses a Local only import with an explicit message instead of making an unreadable notebook. `PDFStore.localFile` reports a missing `local-…` PDF as "stored on another device only" without asking the server. Tests: web — three in-order chunks then commit; an abort discards; iOS — chunks written, checked and moved into place byte for byte; a non-PDF, a short file, an out-of-order chunk and bad ids (`../x`, `a/b`, `.hidden`, empty) refused; a missing `local-…` PDF throws the "another device" error ✓. **Pending:** the simulator cold-launch check (Local only import, force-quit, offline, reopen, pages render).
- [x] PS-066 — Fixed. `notebook_pdfs.ready` now holds a state — 0 pending, 1 ready, 2 completing, 3 deleting — and `toPdf` maps `ready` strictly (`=== 1`) plus a `state`. Each transition happens inside the room before R2 is touched: `beginComplete` (idempotent for a ready PDF, refuses a deleting one), `endComplete` (an incomplete upload goes back to pending), `ready` (only from completing), `beginCancel` (refuses ready or completing), `claimUnreachable` (the sweep marks what it will delete first) and `forget` (only rows marked deleting). Parts are accepted only while pending. Schema v3 (`worker/src/schema.ts`) adds `state_at`, so a complete stuck for a day or a delete stuck for ten minutes is swept, but one under way isn't. Tests (`tests/worker-api-files.test.ts`, gated fake R2): an abort paused before R2 makes a concurrent complete get 409 and leaves nothing; a complete paused in R2 makes a concurrent abort get 409 without deleting, then finishes readable; an incomplete upload returns to pending and can then be finished, or aborted; a sweep takes only what it can claim and leaves a complete under way alone; the existing sweep and file tests still pass ✓.

[Previous step](14-pdf-share-inbox-delivery.md) · [Next step](16-native-rendering-and-snapshot-recovery.md)
