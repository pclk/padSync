# 14 · PDF share inbox delivery

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens the end-to-end iOS Share Extension → App Group Inbox → `WKWebView` `StoreBridge` → Web `Library` / `PdfImport` pipeline across four tightly coupled defects:
1. **PS-064** fixes filename collisions and silent partial-copy drops in `ShareViewController` when multiple PDFs share the same name within one millisecond.
2. **PS-063** ensures foregrounding with pending inbox files navigates the web view to `/` (the Library) when it was left on `/settings` or `/cards`.
3. **PS-008** replaces main-actor whole-inbox base64 batching in `StoreBridge` / `Inbox` with metadata listing + off-main-actor per-file reads.
4. **PS-001** ensures `Library` / `PdfImport` acknowledges (`clearInbox`) each inbox ID **only after** its notebook is durably committed, never dropping files when an import is busy, cancelled, or fails.

**Sequencing context:** Implement these four together in order **PS-064 → PS-008 → PS-001 → PS-063** because PS-008's per-file transfer protocol directly enables PS-001's per-file acknowledgement and PS-064's unique filename prefix must match `Inbox`'s prefix-stripping logic. Step 15 ([15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md), PS-056) builds on this import path for local-only PDF storage.

**Cross-cutting invariants:**
- Never delete an App Group inbox file until `createNotebook(...)` has succeeded for that exact file.
- Keep `window.padsyncNative` bridge changes backward-compatible (bump `version` in `WebScreen.bridgeScript` and feature-detect on the web side, or retain legacy `inbox` alongside the new per-file ops).
- Exercise two same-name shares, interrupted persistence, busy importer, and arrival from `/settings` or `/cards`.

## Key Files & References

- [ios/PadSyncShare/ShareViewController.swift](../../ios/PadSyncShare/ShareViewController.swift) — Share Extension PDF staging into `AppGroup.inbox` (lines 27–52).
- [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — `StoreBridge.handle`, `Inbox.files`/`list`/`remove`, `StoreBridgeHandler` (lines 76–166).
- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — `AppModel.openWeb`, `AppModel.checkInbox`, `scenePhaseChanged` (lines 105–109, 165–197).
- [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) — `WebScreen.bridgeScript` (`window.padsyncNative`), `updateUIView`, `Coordinator` (lines 48–125).
- [src/lib/native-store.ts](../../src/lib/native-store.ts) — `NativeStore` interface and `padsyncStore` `postMessage` wrapper (lines 18–99).
- [src/components/Library.tsx](../../src/components/Library.tsx) — `NATIVE_INBOX_EVENT` listener and `take()` consumer (lines 120–142).
- [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) — `PdfImportHandle`, `importOne`, `runImport`, module-level `state`/`cancel` (lines 29–155).
- [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift) — existing Swift tests for `StoreBridge`.
- [tests/native-store.test.ts](../../tests/native-store.test.ts) — existing web tests for `nativeStore`.
- [tests/pdf-import.test.ts](../../tests/pdf-import.test.ts) — existing web tests for PDF import.
- [docs/pdf-import-2026-11-17.md](../pdf-import-2026-11-17.md) — PDF import design notes.

## PS-001 · Shared PDFs leave the inbox before the notebook is saved

**High · Confirmed · iOS / web import** — Primary: [src/components/Library.tsx](../../src/components/Library.tsx) (near line 132)

### Problem & Root Cause
In [src/components/Library.tsx](../../src/components/Library.tsx#L125-L138):
```ts
const waiting = await store.inbox();
if (!waiting.length || !pdf.current) return;
pdf.current.importFiles(waiting.map((f) => new File(...)), "");
await store.clearInbox(waiting.map((f) => f.id));
```
Three bugs combine here to cause permanent loss of shared PDFs:
1. `PdfImportHandle.importFiles` ([src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L30), line 154) discards the promise returned by `run(...)` and returns `void`.
2. `Library.tsx` immediately calls `store.clearInbox(waiting.map((f) => f.id))` without waiting for `runImport` to even start, let alone commit notebooks.
3. `runImport` ([src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L109-L111)) checks `if (!files.length || cancel) return;` and silently ignores the new batch when another import is already running.

If another import is active, or the user taps Cancel, or an upload/parse fails, or the app terminates mid-import, the pending PDF copies have already been deleted from `AppGroup.inbox` with no notebook created.

### Affected Callers & Edge Cases
- **Busy importer**: A user shares PDFs while an existing manual or inbox import is running. The inbox items must stay on disk and be picked up automatically once the active import finishes (subscribe to `PdfImport` busy completion or re-run `take()` when `busy` becomes `false`).
- **Partial batch failure / cancellation**: If file 1 commits (`createNotebook` succeeds) and file 2 fails (e.g., offline without Local only, or user taps Cancel), file 1's inbox ID must be acknowledged and removed so it is not imported twice on reopen, while file 2's inbox ID remains in the inbox.
- **Re-entrancy**: `NATIVE_INBOX_EVENT` can fire while `take()` is already processing a batch. The `taking` guard in `Library.tsx` must either re-check after the current loop finishes (`needsRecheck` flag) so newly arrived shares aren't missed until the next foreground.
- **Unmounting `Library`**: Because `runImport` runs at module level in `PdfImport.tsx` (lines 35–47) and outlives `Library` navigation, the per-file `clearInbox([id])` acknowledgement should run from the import completion callback even if the user navigates away from `Library` mid-import.

### Implementation Plan
1. In [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx):
   - Define an explicit result type for `runImport` (e.g., `ImportFileResult = { name: string; ok: boolean; notebookId?: string; error?: string }` and `ImportBatchResult = { started: boolean; cancelled: boolean; results: ImportFileResult[] }`).
   - Add an optional `onCommitted?: (index: number, notebookId: string) => void | Promise<void>` callback (or accept tagged items `{ file: File; onCommitted?: (notebookId: string) => Promise<void> }`) in `runImport`, called right after `importOne` resolves (i.e., after `createNotebook` commits).
   - Update `PdfImportHandle.importFiles` to return `Promise<ImportBatchResult>` (or expose a dedicated `importInboxFile` / `onImportIdle` subscription so `Library` knows when a busy importer frees up).
   - When `cancel` is non-null, return `{ started: false, cancelled: false, results: [] }` so callers know the batch was not started.
2. In [src/components/Library.tsx](../../src/components/Library.tsx#L121-L142):
   - Rewrite `take()` to work with PS-008's per-file flow: list metadata, and for each item fetch its bytes, pass that single file (or tagged batch) to `pdf.current.importFiles(...)`, and call `await store.clearInbox([item.id])` **only** if that file committed (`ok: true`).
   - If `started === false` (importer busy), stop without clearing any IDs and schedule a retry when `PdfImport` transitions from `busy: true` to `busy: false`.
   - If `cancelled === true`, break out of the inbox loop immediately without clearing the cancelled or remaining files.
   - Track a `recheck` boolean if `NATIVE_INBOX_EVENT` arrives while `taking` is true, and loop once `taking` finishes.

### Verification & Regression Tests
- Add unit tests in [tests/pdf-import.test.ts](../../tests/pdf-import.test.ts) and [tests/native-store.test.ts](../../tests/native-store.test.ts):
  - Start an active import, trigger `take()` with 2 inbox files while busy -> assert `clearInbox` is not called, and once the first import finishes, the 2 inbox files are imported and acknowledged individually.
  - Share 2 PDFs where file 1 succeeds and file 2 fails (rejected upload or cancelled mid-flight) -> assert `clearInbox` is called **only** with `[id1]`, leaving `id2` in the inbox for reopen.
  - Verify `NATIVE_INBOX_EVENT` arriving during an active inbox drain triggers a follow-up check for newly arrived files.
- Run: `npx vitest run tests/pdf-import.test.ts tests/native-store.test.ts`.

---

## PS-008 · Reading the inbox encodes every PDF on the main actor

**Medium · Confirmed · Native share performance** — Primary: [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) (near line 117)

### Problem & Root Cause
In [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L115-L122), `Inbox.list(in:)` reads every PDF in `AppGroup.inbox` with `Data(contentsOf: url)` and base64-encodes all of them into one array:
```swift
static func list(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, base64: String)] {
    files(in: folder).compactMap { url in
        guard let data = try? Data(contentsOf: url) else { return nil }
        ...
        return (id, name, data.base64EncodedString())
    }
}
```
`StoreBridgeHandler.userContentController(_:didReceive:)` ([ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L134-L165)) is `@MainActor` and invokes `StoreBridge.handle` synchronously. For a multi-file share (e.g., three 30–50 MiB PDFs), this:
1. Blocks the iPad main actor during disk reads and base64 encoding of all files.
2. Holds raw `Data` + ~1.33× base64 strings for **every** file simultaneously in Swift, serializes the whole array across the WKWebView IPC bridge, and then in [src/components/Library.tsx](../../src/components/Library.tsx#L131) decodes every file with `atob` + `Uint8Array.from` before starting the first import.

### Affected Callers & Edge Cases
- **Protocol versioning / mixed builds**: The web app is deployed independently of TestFlight/App Store native builds. Bump `window.padsyncNative` in [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift#L59) from `version: 3` to `version: 4`. Keep legacy `op: "inbox"` working in Swift for older cached web bundles, and add `op: "inboxList"` (metadata only) and `op: "inboxRead"` (single file by `id`). On the web side ([src/lib/native-store.ts](../../src/lib/native-store.ts)), use `inboxList` + `inboxRead` when `version >= 4`, falling back to `inbox` on older native builds.
- **Path traversal validation**: `Inbox.read(id:in:)` must enforce the exact same path guard as `Inbox.remove` (`!id.contains("/") && !id.hasPrefix(".")`) before reading `folder.appendingPathComponent(id)`.
- **Missing/deleted file race**: If a file disappears between `inboxList` and `inboxRead`, return `NSNull()` (mapped to `null` in TS) and skip cleanly rather than failing the whole queue.
- **Swift 6 concurrency**: `WKScriptMessageHandlerWithReply`'s `userContentController(_:didReceive:) async -> (Any?, String?)` is already `async`! Extract `op` and `id` (both `Sendable` `String`s) on the main actor, then run the file read and base64 encoding inside `Task.detached(priority: .userInitiated)` so zero file I/O or base64 CPU runs on `@MainActor`.

### Implementation Plan
1. In [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift):
   - Add `Inbox.entries(in folder: URL? = AppGroup.inbox) -> [(id: String, name: String, size: Int)]` that lists `.pdf` files and reads only `URLResourceKey.fileSizeKey` (no file contents) and parses `name` using a shared helper `Inbox.displayName(for id: String)` compatible with PS-064's unique prefix.
   - Add `Inbox.read(_ id: String, in folder: URL? = AppGroup.inbox) -> (id: String, name: String, base64: String)?` with path-safety validation (`!id.contains("/") && !id.hasPrefix(".")`).
   - Add `case "inboxList":` to `StoreBridge.handle` (returns `[[id, name, size]]`).
   - In `StoreBridgeHandler.userContentController(_:didReceive:)`: detect `op == "inboxRead"` with `id: String` and execute `Inbox.read(id)` inside `await Task.detached(priority: .userInitiated) { ... }.value` before returning the dictionary (or `NSNull()`). Also support `case "inboxRead":` in `StoreBridge.handle` for direct unit testing.
2. In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift#L59):
   - Update `window.padsyncNative = Object.freeze({ version: 4, store: true });`.
3. In [src/lib/native-store.ts](../../src/lib/native-store.ts):
   - Add `InboxEntry { id: string; name: string; size?: number }` and methods `inboxList(): Promise<InboxEntry[]>` and `inboxRead(id: string): Promise<InboxFile | null>` to `NativeStore`.
4. In [src/components/Library.tsx](../../src/components/Library.tsx#L121-L142):
   - When `store.version >= 4`, call `store.inboxList()`, then iterate entries one by one: call `store.inboxRead(entry.id)`, decode that single `base64` string into a `File`, import it, call `store.clearInbox([entry.id])` on commit (PS-001), and drop references before proceeding to the next entry.

### Verification & Regression Tests
- In [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift):
  - Test `Inbox.entries(in:)` returns metadata without reading file contents and parses display names correctly (including PS-064 unique prefixes and hyphens inside original filenames).
  - Test `Inbox.read(_:in:)` returns exact base64 for a valid ID, returns `nil` for missing files, and rejects path traversal (`../secret.pdf`, `.hidden.pdf`, `a/b.pdf`).
- In [tests/native-store.test.ts](../../tests/native-store.test.ts):
  - Verify `inboxList()` and `inboxRead(id)` invoke the expected `padsyncStore` ops and handle `null` replies.
- Device profiling: import 3+ large PDFs (e.g., 20–50 MiB each) on iPad and verify main-thread frame times remain responsive and peak memory reflects one PDF at a time instead of N.

---

## PS-063 · Pending PDF shares can strand the app on Settings or Cards

**Medium · Confirmed · Native share navigation** — Primary: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (near line 169)

### Problem & Root Cause
In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift#L165-L171):
```swift
@discardableResult
func checkInbox() -> Bool {
    guard !Inbox.files().isEmpty else { return false }
    openNotebook = nil
    // The web view may still be loading; the library also checks when it mounts.
    NotificationCenter.default.post(name: Inbox.waiting, object: nil)
    return true
}
```
When the app returns to `.active` (line 191) with pending PDFs in `AppGroup.inbox`, `checkInbox()` clears `openNotebook` and posts `Inbox.waiting`, which runs `window.dispatchEvent(new CustomEvent('padsync-inbox'))` on the current `WKWebView` page. However, if the web view was last on `/settings` or `/cards` (or any non-Library route), `Library.tsx` is not mounted and nothing listens to `padsync-inbox`. The user is stranded on Settings or Cards until they manually navigate to `/`.

### Affected Callers & Edge Cases
- **Already on `/` (Library)**: Do **not** blindly reload `/` via `web.load(URLRequest(url: Server.baseURL))` when the web view is already on the Library route—reloading would wipe an in-progress import or Library UI state. Instead, only navigate to `/` when the current web path is not `/` (e.g., `/settings`, `/cards`, `/books` if Library isn't mounted there).
- **Navigating from `/settings` or `/cards` to `/`**: When `WebScreen` loads `/`, `Library.tsx` mounts and calls `void take()` in its `useEffect` (line 139). Also re-posting `Inbox.waiting` on `webView(_:didFinish:)` if inbox files are present (or relying on `Library`'s mount `take()`) guarantees delivery even if the initial `NotificationCenter` post fired before navigation finished.
- **Interaction with `resumeNotebook`**: `scenePhaseChanged(.active)` (line 191) and `resumeNotebook` (lines 127, 144) already check `checkInbox()` to avoid re-opening a native notebook over incoming shares. Setting `routedAt = .now` (as `openWeb` does) also prevents any in-flight `openLatestNotebook` task from overriding the Library route.
- **Note on Step 03 (PS-112)**: Step 03 already touches Library routing from `NotebookScreen`; make sure `checkInbox()` uses the same clean `openWeb("/")` / conditional-navigation mechanism without fighting `WebScreen.Coordinator.loadedRoute`.

### Implementation Plan
1. In [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift#L164-L171):
   - Update `checkInbox()` to set `routedAt = .now` and `openNotebook = nil`, and request routing to `"/"` if not already on the Library (e.g., `openWeb("/")` or a dedicated `ensureLibraryRoute()` flag/helper passed into `WebScreen`).
2. In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift#L48-L54):
   - When handling a Library route (or `WebRoute(path: "/", reloadIfCurrent: false)`), inspect `container.web.url?.path`. If it is already `"/"` (or `""`), skip `container.web.load(...)` and let `Inbox.waiting` trigger `take()` in place; if it is `/settings`, `/cards`, etc., load `Server.baseURL` so `Library` mounts and drains the inbox.
3. Keep `NotificationCenter.default.post(name: Inbox.waiting, object: nil)` for the already-on-`/` case.

### Verification & Regression Tests
- Add a Swift unit test (e.g., in [ios/PadSyncTests/NativeExtrasTests.swift](../../ios/PadSyncTests/NativeExtrasTests.swift) or [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift)) verifying that:
  - `checkInbox()` sets `openNotebook = nil` and sets `webRoute?.path == "/"` when inbox files exist, and returns `false` without altering `webRoute` when the inbox is empty.
  - Helper logic deciding whether to reload a `WKWebView` returns `true` for `/settings` and `/cards`, and `false` when already on `/`.
- Simulator/device regression check: navigate to Settings (and separately Cards), stage a PDF into the App Group inbox, foreground the app, and verify it navigates to Library and starts importing automatically.

---

## PS-064 · Identical share names within one millisecond can collide

**Low · Risk · Native share storage** — Primary: [ios/PadSyncShare/ShareViewController.swift](../../ios/PadSyncShare/ShareViewController.swift) (near line 48)

### Problem & Root Cause
In [ios/PadSyncShare/ShareViewController.swift](../../ios/PadSyncShare/ShareViewController.swift#L42-L52):
```swift
let name = provider.suggestedName.map { $0.hasSuffix(".pdf") ? $0 : $0 + ".pdf" } ?? url.lastPathComponent
let target = inbox.appendingPathComponent("\(Int(Date.now.timeIntervalSince1970 * 1000))-\(name)")
done.resume(returning: (try? FileManager.default.copyItem(at: url, to: target)) != nil)
```
Two defects exist here:
1. **Collision**: When a user shares two distinct PDFs with the same name (e.g. `notes.pdf` from two folders) and both copies execute within the same millisecond, `target` is identical. `FileManager.default.copyItem` fails with `NSFileWriteFileExistsError` on the second file, silently dropping it.
2. **Silent partial failure**: In `save()` (lines 29–38), `saved` counts only successful copies without tracking `attempted` PDF attachments. If 2 PDFs were shared and 1 failed, the sheet displays `"Saved the PDF. Open padSync..."` with no indication that the other file failed.

### Affected Callers & Edge Cases
- **Filename prefix parsing in `Inbox`**: [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift#L119) strips the prefix using `id.firstIndex(of: "-")`. **Do NOT put raw `UUID().uuidString` (which contains hyphens) before `-`**, or `firstIndex(of: "-")` will leave part of the UUID inside the notebook title! Instead, use a hyphen-free unique token before the single `-` delimiter, e.g. `"\(ms)_\(uuidHex)-\(safeName)"` where `uuidHex = UUID().uuidString.replacingOccurrences(of: "-", with: "")` (32 hex chars, zero hyphens). That preserves lexicographical time ordering in `Inbox.files()` AND keeps `firstIndex(of: "-")` exact for both old `<ms>-<name>` and new `<ms>_<uuid>-<name>` files!
- **Unsafe characters in `suggestedName`**: If `suggestedName` contains `/` or starts with `.`, `appendingPathComponent` or `Inbox.remove` (which skips names containing `/` or starting with `.`) could fail. Sanitize `name` by taking its last path component, replacing `/` with `-`, stripping leading dots, and falling back to `"document.pdf"`.
- **Case-insensitive `.pdf` check**: `suggestedName` might end in `.PDF` — use `lowercased().hasSuffix(".pdf")` instead of `hasSuffix(".pdf")` so `Scan.PDF` doesn't become `Scan.PDF.pdf`.

### Implementation Plan
1. Extract a pure helper (shared between `PadSyncShare` and `PadSyncTests`, or in a shared file in `ios/PadSync/Shared/` included in both targets) for inbox filename construction:
   - `makeInboxFilename(suggestedName: String?, fallbackFilename: String, timestampMs: Int64, uniqueId: String) -> String`
   - Produces `"\(timestampMs)_\(cleanUniqueId)-\(sanitizedName)"` with zero hyphens in `cleanUniqueId` and sanitized `sanitizedName` (always ending in `.pdf`, no `/`, no leading `.`).
2. Update [ios/PadSyncShare/ShareViewController.swift](../../ios/PadSyncShare/ShareViewController.swift#L27-L52):
   - Count both `attempted` and `saved` PDF providers.
   - Use the unique filename helper in `copy(_:into:)`.
   - Update `label.text` to report partial failures explicitly (e.g., when `saved > 0 && saved < attempted`: `"Saved \(saved) of \(attempted) PDFs (\(attempted - saved) couldn't be copied). Open padSync to import them."`).
3. Verify `Inbox.displayName(for:)` in [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) strips up to the first `"-"` so both legacy `<ms>-notes.pdf` and new `<ms>_<uuid32>-notes.pdf` resolve to `"notes.pdf"` (even when the original name itself contains hyphens, like `"lecture-01-notes.pdf"`).

### Verification & Regression Tests
- Add unit tests in [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift):
  - Stage two distinct PDFs with identical `suggestedName = "notes.pdf"` under a fixed `timestampMs`, verify two distinct files are written, both bytes match their respective sources, and `Inbox.entries(in:)` returns display name `"notes.pdf"` for both.
  - Test filenames with hyphens (`"lec-1-final.pdf"`), uppercase `.PDF`, slashes (`"a/b"`), and leading dots (`".hidden"`).
  - Test partial-failure status text formatting (`saved = 1, attempted = 2` vs `saved = 2, attempted = 2` vs `saved = 0, attempted = 2`).

## Step-Wide Verification Gate

Before marking Step 14 complete, run:
```bash
npm run typecheck
npx vitest run tests/pdf-import.test.ts tests/native-store.test.ts
xcodebuild test -project ios/padSync.xcodeproj -scheme padSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' -only-testing:PadSyncTests/StoreBridgeTests
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/pdf-import.test.ts tests/native-store.test.ts tests/share-inbox.test.ts` ✓ (14); `npm test` ✓ (139 files, 1302 tests); iOS `xcodebuild … test` ✓ (172 tests, the Share extension included; new `ios/PadSyncTests/ShareInboxTests.swift` ×4).

- [x] PS-001 — Fixed. `runImport` (`src/components/PdfImport.tsx`) returns `{ started, cancelled, results }` (not started while another import runs), takes `File`s or lazily loaded items, and calls `hooks.onCommitted(index, notebookId)` right after each notebook is saved; `importBusy` / `whenImportIdle` tell when an import is running. The inbox drain (`inboxDrain` in new `src/lib/inbox.ts`, used by `Library`) clears a shared PDF only from its file's `onCommitted` (module level, so it survives leaving the Library), waits for a busy importer and tries again, stops on a cancel leaving the rest, and runs again for a share that arrived mid-drain. Tests (`tests/share-inbox.test.ts`): file 1 saved and file 2 failing leaves only file 2 in the inbox; shares taken while another import runs wait, then import and are cleared one by one; a share arriving mid-drain is imported straight after; a second batch while one runs reports `started: false` ✓.
- [ ] PS-008 — Fixed in code. Bridge version 4 (`WebScreen.bridgeScript`): `inboxList` returns ids, names and sizes without reading any file (`Inbox.entries`), and `inboxRead` reads and base64-encodes one file by id in `Task.detached(priority: .userInitiated)` (`Inbox.read`, which refuses ids that are paths or start with a dot, and returns null for a missing file); the old `inbox` op still answers older cached web apps. The web side lists, then reads each PDF only when its turn comes in the import (`inboxItems`), so one PDF is in memory at a time; with an older app it falls back to `inbox`. Tests: `inboxList`/`inboxRead` messages and a null reply (web); entries without reading, exact bytes, missing file and `../secret.pdf`, `.hidden.pdf`, `a/b.pdf`, empty id refused (iOS) ✓. **Pending:** profiling a share of 3+ large PDFs on an iPad (main-thread frames, peak memory).
- [ ] PS-063 — Fixed in code. `AppModel.checkInbox(waiting:)` sets `routedAt`, closes the notebook and routes the web view to `/` with `reloadIfCurrent: false` (Step 03's `WebRoute.needsLoad`): from Settings or Cards it loads the Library, which drains the inbox when it mounts; already on `/` it isn't reloaded and the posted event starts the import in place. Test: with no files nothing changes; with one, the notebook closes and the route is `/`, loading from `/settings` and `/cards` but not from `/` ✓. **Pending:** the simulator walkthrough (stage a PDF in the App Group inbox from Settings and from Cards, foreground, watch it import).
- [x] PS-064 — Fixed. New `ios/Shared/InboxNames.swift` (in both the app and the extension): `<ms>_<UUID without hyphens>-<sanitized name>` so the first hyphen still ends the prefix; `sanitized` takes the last path component, strips leading dots, keeps an existing `.pdf`/`.PDF`, and falls back to `document.pdf`; `displayName` reads old and new names; `status(saved:attempted:)` reports partial failures. `ShareViewController` counts attempted and saved shares and uses both helpers. Tests: two `notes.pdf` in one millisecond get different names, both land with their own bytes and both display as `notes.pdf`; `lec-1-final.pdf`, `Scan.PDF`, `a/b`, `.hidden`, empty; the three status messages ✓.

[Previous step](13-ink-rendering-and-live-statistics.md) · [Next step](15-offline-notebook-and-pdf-storage.md)
