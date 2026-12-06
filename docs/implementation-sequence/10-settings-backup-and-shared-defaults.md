# 10 · Settings backup and shared defaults

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step makes per-device settings backup (`device.ipad`, `device.desktop`) resilient to offline starts, restarts, and concurrent edits across web, native iOS, and the Worker, and aligns shared cross-client defaults for built-in reading prompts and the iPad tool rail:

- **Builds on**: [09 · Native sync lifecycle](09-native-sync-lifecycle.md) (reliable native sign-in/sign-out/reconnection events that can also trigger settings flush/refresh).
- **Enables**: Consistent cross-device tool, rail, and prompt behavior for [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) and later reading/chat steps.
- **Cross-cutting invariants**:
  - **Per-key LWW merge at the Worker (`device.ipad` / `device.desktop`)**: Both web (`src/lib/device-settings.ts`) and iOS (`ios/PadSync/Controls/DeviceSettings.swift`) write to `/api/prefs` under `device.ipad` or `device.desktop` with `{ [settingKey]: { v: string, at: number } }`. Merging per key on `at` at the Worker (`worker/src/api/account.ts`) ensures two clients editing different keys from the same baseline never clobber each other regardless of arrival order.
  - **Cross-client default parity**: Built-in reading prompt definitions (`READING_PROMPTS` in `src/lib/reading.ts` vs `ChatPrompt.reading` in `ios/PadSync/Controls/DeviceSettings.swift`) and rail items (`RAIL_ITEMS` in `src/lib/rail-layout.ts` vs `RailLayout.items` in `ios/PadSync/Controls/DeviceSettings.swift`) must round-trip without losing native-only capabilities (like `painter`) or diverging in prompt context.
  - **Two-device verification**: Per [AGENTS.md](../../AGENTS.md), verify synced settings changes with two signed-in clients against a local Worker (`npm run check:devices`).

Start offline, change different keys on each client, reconnect in either order and compare the restored settings on both devices.

## Key Files & References

- **Web settings & defaults**: [src/lib/device-settings.ts](../../src/lib/device-settings.ts) (`startDeviceSettings`, `noteSettingWrite`, `mergeBackup`, `snapshotSettings`, `backup`), [src/lib/device-setting-keys.ts](../../src/lib/device-setting-keys.ts) (`DEVICE_SETTING_KEYS`), [src/lib/rail-layout.ts](../../src/lib/rail-layout.ts) (`RAIL_ITEMS`, `normalizeRail`, `moveItem`, `setHidden`, `visibleItems`), [src/lib/reading.ts](../../src/lib/reading.ts) (`READING_PROMPTS`), [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) (`normalizeRail` caller)
- **Worker prefs API**: [worker/src/api/account.ts](../../worker/src/api/account.ts) (`deviceSettings`, `PREF_SCHEMAS`, `readPrefs`, `account.ops.setPref`, `GET /api/prefs`, `PUT /api/prefs`)
- **iOS settings & defaults**: [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (`RailLayout`, `ChatPrompt.reading`, `DeviceSettingsStore`, `DeviceSettingsStore.refresh`, `DeviceSettingsStore.write`, `DeviceSettingsStore.flush`), [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) (foreground / sign-in hooks)
- **Existing tests & docs**: [tests/device-settings.test.ts](../../tests/device-settings.test.ts), [tests/worker-api-account.test.ts](../../tests/worker-api-account.test.ts), [tests/rail-layout.test.ts](../../tests/rail-layout.test.ts), [tests/prompt-menu.test.ts](../../tests/prompt-menu.test.ts), [tests/reading.test.ts](../../tests/reading.test.ts), [ios/PadSyncTests/ToolsTests.swift](../../ios/PadSyncTests/ToolsTests.swift), [docs/developer/04-web-app.md](../../docs/developer/04-web-app.md)

---

## PS-023 · A failed initial preferences fetch disables backup for the page session

**Medium · Confirmed · Device settings** — Primary: [src/lib/device-settings.ts](../../src/lib/device-settings.ts) (near line 132)

### Problem & Root Cause

- In [src/lib/device-settings.ts](../../src/lib/device-settings.ts) (lines 130–145):
  ```ts
  export async function startDeviceSettings(deviceKind: DeviceKind) {
    if (kind) return;
    kind = deviceKind;
    ...
    try {
      remote = (await getPrefs()).prefs[prefKeyFor(deviceKind)] as DeviceSettingsBackup | undefined;
    } catch {
      return;
    }
    compared = true;
  ```
- Because `kind = deviceKind` is assigned **before** `await getPrefs()` succeeds, if the initial fetch fails (device booted offline, transient network error, or 401 before sign-in), the function returns early with `kind !== null` and `compared === false`.
- Every subsequent call to `startDeviceSettings(...)` hits `if (kind) return;` and exits immediately; every `noteSettingWrite(...)` calls `scheduleBackup()`, which exits at `if (!kind || !compared) return;` (line 76).
- Furthermore, no `online` or `visibilitychange` retry listener is registered on the failure path (the `visibilitychange` listener is only attached at line 146 *after* `compared = true`). Until the user manually reloads the page, settings are never restored from the server and no local edits are ever backed up.

### Affected Callers & Edge Cases

- **Concurrent calls**: Two callers invoking `startDeviceSettings` while the first `getPrefs()` is in flight must not launch duplicate parallel fetches; track `inFlight: Promise<void> | null` separately from `compared: boolean`.
- **Backup failure after `compared === true`**: In `backup()` (lines 119–124), `putPref(...).catch(() => {})` swallows failures. If a backup PUT fails while offline, the local timestamps in `CHANGED_AT_KEY` still reflect the newer edits, so retrying on `online` / `visibilitychange` (or tracking `dirtyBackup = true`) ensures the failed backup is also retried without requiring another edit.
- **Listener deduplication**: Attach `window.addEventListener("online", ...)` and `document.addEventListener("visibilitychange", ...)` at most once per page session (guard with a boolean `listenersAttached`), not inside a retry loop.
- **Test isolation**: Export a reset helper (or rely on `vi.resetModules()`) and ensure `startDeviceSettings` works cleanly when `window`/`document` listeners are fired in JSDOM/Vitest.

### Implementation Plan

1. **Separate `activeKind`, `inFlight`, `compared`, and `needsUpload` state** in [src/lib/device-settings.ts](../../src/lib/device-settings.ts):
   - Store `targetKind = deviceKind` and attach `online` + `visibilitychange` listeners once.
   - If `compared` is already `true` (or `inFlight` is non-null), return `inFlight ?? Promise.resolve()`.
   - Run `getPrefs()` inside `try ... finally { inFlight = null; }`. Only set `compared = true` after `getPrefs()` succeeds and `mergeBackup` completes.
2. **Retry automatically on reconnect / visibility**:
   - On `window` `"online"` (and `"visibilitychange"` when `document.visibilityState === "visible"`): if `!compared`, retry `startDeviceSettings(targetKind)`; if `compared && needsUpload`, call `scheduleBackup(0)`.
   - On `"visibilitychange"` when `document.visibilityState === "hidden"`: if `timer` is pending or `needsUpload` is true (and `compared` is true), flush `backup()` immediately.
3. **Track `needsUpload` on `backup()` failure**:
   - In `noteSettingWrite`, mark `needsUpload = true` and call `scheduleBackup()` (when `compared` is true).
   - In `backup()`, clear `needsUpload = false` only when `putPref` succeeds; on failure, keep `needsUpload = true` so the next `online` event or edit retries.

### Verification & Regression Tests

- Add tests in [tests/device-settings.test.ts](../../tests/device-settings.test.ts):
  - Reject the first `getPrefs()` call, assert `compared` is false and zero `putPref` calls occur.
  - Dispatch `window` `"online"` (or call `startDeviceSettings` again) with `getPrefs()` now succeeding; assert remote settings are merged, `notifySettings()` fires, and a subsequent `noteSettingWrite` schedules and executes `putPref` without reloading.
  - Also test a failed `putPref` while offline followed by an `"online"` event retrying the upload.
- Run: `npx vitest run tests/device-settings.test.ts`

---

## PS-043 · Full settings backups can revert a newer change to another key

**Medium · Confirmed · Device settings** — Primary: [worker/src/api/account.ts](../../worker/src/api/account.ts) (near line 95)

### Problem & Root Cause

- In [worker/src/api/account.ts](../../worker/src/api/account.ts) (lines 95–102), `account.ops.setPref` unconditionally replaces the entire JSON blob stored in `user_prefs` for `(login, key)`:
  ```ts
  room.sql.exec(
    "insert into user_prefs (login, key, value, updated_at) values (?, ?, ?, ?) on conflict (login, key) do update set value = excluded.value, updated_at = excluded.updated_at",
    a.login.toLowerCase(), a.key, JSON.stringify(a.value), room.now(),
  );
  ```
- Both web ([src/lib/device-settings.ts](../../src/lib/device-settings.ts) line 123: `snapshotSettings(store)`) and native iOS ([ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) lines 575–584: read-modify-write over HTTP) send the **entire** `device.ipad` / `device.desktop` map to `PUT /api/prefs`.
- When two clients (e.g., iPad native shell and iPad web view, or two tabs/devices of the same kind) start from the same baseline and change different keys (one changes `padsync.rail`, the other changes `padsync.tool`), the second `PUT` overwrites the whole `device.ipad` map with its stale copy of the other key — silently reverting the first client's newer change!

### Affected Callers & Edge Cases

- **Explicit clear (`value === null`)**: Deleting the whole preference (`a.value === null`) must still delete the row in `user_prefs`.
- **Non-device preference keys**: `chat.defaultModel`, `ai.pipeline`, `ai.studyRecord`, `chat.disabledModels`, `ai.subagents` are atomic values, not `{ [k]: { v, at } }` maps; only `device.ipad` and `device.desktop` use per-key `{ v, at }` merging.
- **Partial patches vs full snapshots**: If the Worker merges incoming `device.*` entries per key against the existing stored `user_prefs` row inside a transaction (keeping whichever entry has the higher `at`, and keeping existing keys absent from a partial patch), it works seamlessly for **both**:
  - Legacy clients sending full `snapshotSettings(store)` maps (a stale key with older `at` cannot overwrite a newer stored key!).
  - Updated clients sending only changed/dirty per-key patches (smaller payloads, no racy GET-before-PUT needed on native!).
- **Equal-timestamp tie-breaking**: When `incoming.at >= stored.at`, accept `incoming` (or when `incoming.at > stored.at` keep incoming; `>=` allows deliberate overwrite in the same millisecond from the same client while still blocking older `incoming.at < stored.at`).
- **Response freshness**: `setPref` already returns `readPrefs(room, a.login)`, so both web and native clients can immediately inspect the merged server state returned by `PUT /api/prefs` and update their local store/cache with any newer keys from another client!

### Implementation Plan

1. **Merge `device.ipad` / `device.desktop` per key in `account.ops.setPref`** ([worker/src/api/account.ts](../../worker/src/api/account.ts)):
   - When `a.key === "device.ipad" || a.key === "device.desktop"` and `a.value !== null`:
     - Run inside `room.transaction(() => { ... })`.
     - Read the existing `value` JSON from `user_prefs` for `(login, a.key)` (if any) and parse it as `Record<string, { v: string; at: number }>`.
     - For each `[settingKey, entry]` in the incoming `a.value`:
       - Keep `entry` if `!existing[settingKey]` or `entry.at >= existing[settingKey].at`; otherwise retain `existing[settingKey]`.
     - Preserve all keys in `existing` that were not present in `a.value`.
     - Upsert the merged object into `user_prefs` and return `readPrefs(room, a.login)`.
2. **Apply returned merged prefs on clients** ([src/lib/device-settings.ts](../../src/lib/device-settings.ts), [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift)):
   - On web `backup()`: send only dirty/changed keys (or full snapshot — both are now safe!) and merge the returned `prefs[prefKey]` back via `mergeBackup` if newer keys arrived from another client.
   - On iOS `DeviceSettingsStore.flush()`: no longer needs a racy `GET /api/prefs` before `PUT /api/prefs`! Send only the pending per-key `{ v, at }` patch directly in `PUT /api/prefs`, and update local `backup` / `settings` from the merged `PUT` response!

### Verification & Regression Tests

- Add tests in [tests/worker-api-account.test.ts](../../tests/worker-api-account.test.ts):
  - Seed baseline `device.ipad` with `k1@100` and `k2@100`.
  - Send two stale full maps (and separately two partial patches) in both arrival orders: Client A updates `k1@200` (with stale `k2@100`) and Client B updates `k2@150` (with stale `k1@100`).
  - Assert that after both `PUT /api/prefs` calls in **either** order, `GET /api/prefs` contains BOTH `k1@200` and `k2@150`.
  - Verify `PUT /api/prefs` with `value: null` still clears the pref row.
- Run: `npx vitest run tests/worker-api-account.test.ts tests/device-settings.test.ts`

---

## PS-044 · Failed settings uploads leave pending edits only in memory

**Medium · Confirmed · Native settings** — Primary: [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (near line 560)

### Problem & Root Cause

- In [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (lines 513, 561–589), `DeviceSettingsStore` keeps unuploaded edits in an in-memory dictionary `private var pending: [String: JSONValue] = [:]` and does not persist `pending` (nor its edit timestamp `at`) to `UserDefaults` or disk.
- If the user changes a tool, rail layout, or section span while offline, `write(_:_:)` updates `settings` in memory and schedules `flush()` in 2 seconds. When `flush()` fails (offline or non-200), it simply returns at line 575 or line 585:
  - `UserDefaults` (`cacheKey`) is **not** updated with the local change, so quitting and relaunching the app loses the local setting completely AND discards `pending`!
  - Even without quitting, nothing automatically retries `flush()` when connectivity returns, when the app foregrounds, or after sign-in!

### Affected Callers & Edge Cases

- **Timestamp preservation**: Record `at = Int64(Date.now.timeIntervalSince1970 * 1000)` at the moment the user edits the setting (inside `write(_:_:)`), NOT later inside `flush()`. That way, if an offline edit from 10:00 AM is retried at 10:30 AM after a 10:15 AM edit on another device, `PS-043`'s per-key LWW merge uses the true edit timestamp (`10:00 AM` vs `10:15 AM`)!
- **Coalescing rapid edits**: If the user edits `tool` twice before `flush()` finishes, only clear a pending key from persisted storage if the flushed `(v, at)` still matches the current pending `(v, at)` (preserving any newer edit made while the `PUT` was in flight).
- **Triggers to retry**: Retry persisted pending patches on:
  1. `DeviceSettingsStore.init` / app launch (or first `refresh()`),
  2. Foreground / `NWPathMonitor` network restoration (`SyncEngine.onWake` / `scenePhase == .active`),
  3. Sign-in (`CookieWatcher.onSessionChange` from Step 09).
- **Local persistence on relaunch**: `DeviceSettingsStore.init` must apply persisted `pending` entries on top of `cacheKey` when constructing initial `settings`, so the offline edit is immediately visible on relaunch even while still offline.

### Implementation Plan

1. **Persist pending patches with timestamps** in [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift):
   - Add `private static let pendingKey = "padsync.native.deviceSettings.pending"`.
   - Change `pending` to `[String: PendingEntry]` where `PendingEntry` stores `{ v: String, at: Int64 }` (the exact wire format of `device.ipad` entries), serialized to `UserDefaults` on every `write(_:_:)` and every `flush()` completion.
   - In `init()`: load `backup` from `cacheKey` AND load `pending` from `pendingKey`, overlaying `pending` onto `settings` so offline edits survive process termination immediately.
2. **Make `flush()` use persisted patches + server merge** ([ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift)):
   - Send `pending` directly to `PUT /api/prefs` (taking advantage of `PS-043`'s Worker-side per-key merge — no `GET`-before-`PUT` required!).
   - On HTTP 200: remove only entries whose `(v, at)` still match what was sent, persist the updated `pending` dictionary, and update `backup` + `cacheKey` + `settings` from the merged response.
   - On failure: leave `pending` persisted in `UserDefaults` so relaunch/reconnection will retry.
3. **Trigger `flush()` on launch, reconnect, foreground, and sign-in** ([ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) and `DeviceSettingsStore.refresh()`):
   - In `DeviceSettingsStore.refresh()`: if `!pending.isEmpty`, call `await flush()` before or after fetching so any foreground/reconnect/sign-in refresh automatically delivers outstanding patches.
   - Wire `AppModel` (foreground, online wake, and sign-in) to call `Task { await DeviceSettingsStore.shared.refresh() }`.
   - Make `DeviceSettingsStore` testable by allowing injection of `UserDefaults` and a network sender closure (defaulting to `UserDefaults.standard` and `URLSession.shared`).

### Verification & Regression Tests

- Add tests in [ios/PadSyncTests/ToolsTests.swift](../../ios/PadSyncTests/ToolsTests.swift) (or a new `DeviceSettingsStoreTests.swift` in `ios/PadSyncTests/`):
  - Create a `DeviceSettingsStore` backed by an isolated `UserDefaults` suite and an offline stub transport.
  - Call `setTool(...)` / `setRail(...)` while offline. Verify the upload fails and the pending patch is persisted in `UserDefaults`.
  - Instantiate a **brand-new** `DeviceSettingsStore` against the same `UserDefaults` suite (simulating app quit & relaunch) with the transport still offline: assert `settings` retains the offline edit.
  - Switch the transport online and call `refresh()` without making another edit: assert the persisted patch is uploaded with its original `at` timestamp, `pending` clears, and `UserDefaults` cache updates.
- Run: `xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test`

---

## PS-074 · The built-in voice retell prompt selects different context on web and native

**Medium · Confirmed · Reading prompts** — Primary: [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (near line 265)

### Problem & Root Cause

- Compare the built-in `"r-retell"` prompt definition across web and native:
  - Web ([src/lib/reading.ts](../../src/lib/reading.ts) line 82):
    ```ts
    prompt({ id: "r-retell", label: "Retell (voice)", icon: "mic", voice: true, context: "section", text: "Voice retell drill: ..." })
    ```
  - Native iOS ([ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) line 265):
    ```swift
    ChatPrompt(id: "r-retell", label: "Retell (voice)", text: "Voice retell drill: ...", send: true, voice: true, context: .chat, icon: "mic")
    ```
- On native, `context: .chat` delegates context selection to whatever the chat panel currently has selected (which may be `none` or a different scope), causing the Retell voice drill to omit the passage the learner is explaining!

### Affected Callers & Edge Cases

- Check **all** built-in prompts in both `ChatPrompt.defaults` (vs [src/lib/prompts.ts](../../src/lib/prompts.ts)) and `ChatPrompt.reading` (vs [src/lib/reading.ts](../../src/lib/reading.ts)) for any other field drift (`id`, `label`, `send`, `voice`, `context`, `icon`, `text`).
- User-customized prompts stored in `padsync.prompts` / `device.ipad` are normalized by `ChatPrompt.normalize` and should remain untouched; only the built-in default table changes.

### Implementation Plan

1. Update `ChatPrompt.reading` in [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (line 265) to set `context: .section` for `id: "r-retell"`.
2. Audit all other entries in `ChatPrompt.reading` and `ChatPrompt.defaults` against [src/lib/reading.ts](../../src/lib/reading.ts) and [src/lib/prompts.ts](../../src/lib/prompts.ts) to ensure 100% parity on `id`, `context`, `voice`, `send`, and `icon`.
3. Add a cross-client parity fixture/test (e.g., in [tests/reading.test.ts](../../tests/reading.test.ts) reading `ios/PadSync/Controls/DeviceSettings.swift` or a shared JSON fixture checked by both Vitest and Swift Testing in [ios/PadSyncTests/ToolsTests.swift](../../ios/PadSyncTests/ToolsTests.swift)) that asserts every built-in prompt ID has identical `context`, `voice`, and `send` on both web and native.

### Verification & Regression Tests

- Add a test in [tests/reading.test.ts](../../tests/reading.test.ts) and [ios/PadSyncTests/ToolsTests.swift](../../ios/PadSyncTests/ToolsTests.swift) verifying `r-retell` has `context === "section"` / `.section` and that all built-in reading prompt IDs match between web and Swift.
- Run:
  ```bash
  npx vitest run tests/reading.test.ts
  xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
  ```

---

## PS-075 · Saving a web rail layout strips native Painter placement and visibility

**Medium · Confirmed · Device settings** — Primary: [src/lib/rail-layout.ts](../../src/lib/rail-layout.ts) (near line 55)

### Problem & Root Cause

- Native iPad's `RailLayout.items` ([ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) lines 131, 191–198) includes `"painter"` alongside the web items (`pen`, `highlighter`, `eraser`, `lasso`, `text`, `colors`, `sizes`, `history`, `prompts`, `dialogue`).
- On the web, [src/lib/rail-layout.ts](../../src/lib/rail-layout.ts):
  - Line 40 defines `RAIL_ITEMS` without `"painter"`.
  - Line 46 defines `const isItem = (v: unknown): v is RailItem => RAIL_ITEMS.includes(v as RailItem);`.
  - Lines 55–58 (`normalizeRail`) filter both `raw.order` and `raw.hidden` through `isItem`, **stripping `"painter"`** from both arrays!
- In [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) line 139 (`const rail = useMemo(() => normalizeRail(storedRail), [storedRail]);`), when the user edits *any* rail setting on the web (e.g., changing dock or hiding `history`), the normalized layout — now missing `"painter"` from both `order` and `hidden` — is saved back to `localStorage` and backed up to `device.ipad`. When the native iPad next refreshes `device.ipad`, its `RailLayout.init(json:)` sees `"painter"` is missing and resets it to visible, right after `"eraser"`.

### Affected Callers & Edge Cases

- **Existing test expectation**: [tests/rail-layout.test.ts](../../tests/rail-layout.test.ts) line 7 explicitly tests `normalizeRail({ order: ["text", "bogus", "text", "pen"] as never, ... })` and expects `"bogus"` to be dropped!
  - Therefore, `"painter"` should be recognized as a known native-only rail item (e.g., `NATIVE_ONLY_RAIL_ITEMS = ["painter"] as const` or `KNOWN_RAIL_ITEMS`), rather than blindly allowing arbitrary invalid strings like `"bogus"` — OR preserve native-only items cleanly in `order` and `hidden` while keeping `visibleItems` / `visibleTools` / web UI rendering restricted to web-supported `RAIL_ITEMS`!
- **Web UI consumers of `RailLayout`**: Check every consumer of `rail.order`, `rail.hidden`, `visibleItems(rail)`, `visibleTools(rail)`, `moveItem(rail, ...)`, and `setHidden(rail, ...)` (in `NotebookEditor.tsx`, tool rail components, and `tests/rail-layout.test.ts` / `tests/prompt-menu.test.ts`).
  - Web toolbars must NOT render an empty/broken button for `"painter"`, nor let `moveItem` stop on an invisible `"painter"` slot when reordering web items!
  - Specifically: `visibleItems` and `visibleTools` on the web should only return web-supported `RAIL_ITEMS` (filtering out native-only items), and `moveItem`'s default `among` predicate should skip non-web items (or pass through them cleanly) while keeping `"painter"` at its relative position in `layout.order` and keeping `"painter"` in `layout.hidden` if it was hidden!
- **Round-trip preservation**: Also check `DEFAULT_RAIL` — web should NOT inject `"painter"` if it wasn't present in `raw` (so existing `normalizeRail(undefined)` tests stay identical to `DEFAULT_RAIL`), and SHOULD preserve `"painter"` in `order` and `hidden` whenever it *was* present in `raw`.

### Implementation Plan

1. **Preserve native-only rail items (`"painter"`) during normalization** in [src/lib/rail-layout.ts](../../src/lib/rail-layout.ts):
   - Define `const NATIVE_ONLY_ITEMS = new Set<string>(["painter"]);` (exported if helpful for tests) and `const isStoredItem = (v: unknown): v is string => isItem(v) || (typeof v === "string" && NATIVE_ONLY_ITEMS.has(v));`.
   - In `normalizeRail(raw)`:
     - Keep deduplicated items matching `isStoredItem` in `order` (preserving `"painter"`'s exact index when present, while still dropping `"bogus"` and appending any missing web `RAIL_ITEMS`).
     - Keep deduplicated items matching `isStoredItem` (and `!== "pen"`) in `hidden` (preserving `"painter"`'s hidden state when present).
2. **Keep web UI helpers scoped to web-supported items**:
   - `visibleItems(layout)` returns `layout.order.filter((i): i is RailItem => isItem(i) && !layout.hidden.includes(i))`.
   - `visibleTools(layout)` continues to return only web `ToolKind` items.
   - `moveItem(layout, item, delta, among = isItem)`: defaults `among` to `isItem` so moving a web item skips past native-only items cleanly without losing `"painter"` from `order`.
   - `setHidden(layout, item, hide)`: preserves `"painter"` in `layout.hidden` when toggling another item.

### Verification & Regression Tests

- Add tests in [tests/rail-layout.test.ts](../../tests/rail-layout.test.ts):
  - Normalize a layout with `order: ["pen", "painter", "eraser", ...]` and `hidden: ["painter"]`: assert `"painter"` stays at index 1 in `order` and stays in `hidden`, while `visibleItems` and `visibleTools` omit `"painter"`.
  - Apply `moveItem`, `setHidden` (for another item like `"history"`), and dock/style changes, then re-normalize: assert `"painter"`'s placement and hidden status survive intact.
  - Assert `"bogus"` is still dropped and `normalizeRail(undefined)` still equals `DEFAULT_RAIL`.
- Run: `npx vitest run tests/rail-layout.test.ts tests/prompt-menu.test.ts`

---

## Step-Wide Verification Gate

```bash
npm run typecheck
npx vitest run tests/device-settings.test.ts tests/worker-api-account.test.ts tests/rail-layout.test.ts tests/prompt-menu.test.ts tests/reading.test.ts
npm test
xcodebuild -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' test
```

Two-device check against local Worker (`npm run serve:devices`, then):

```bash
npm run check:devices
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/device-settings.test.ts tests/worker-api-account.test.ts tests/rail-layout.test.ts tests/prompt-menu.test.ts tests/reading.test.ts` ✓; `npm test` ✓ (135 files, 1282 tests); iOS `xcodebuild … test` ✓ (161 tests; new `ios/PadSyncTests/DeviceSettingsStoreTests.swift` ×2); after `npm run build` + `npm run serve:devices`: `check` 7 ✓ (includes settings that stick), `subagents` 11 ✓, `cards` 3 ✓, `cards-phone` 5 ✓ (`live`/`ink` unchanged and not affected by this step).

- [x] PS-023 — Fixed. `src/lib/device-settings.ts` keeps `kind`, a shared `inFlight` fetch, `compared` (set only after `getPrefs()` succeeds and the merge is done) and `needsUpload`. A failed first fetch uploads nothing and is retried on `online` and when the page becomes visible (listeners attached once); a failed backup keeps `needsUpload` and is retried the same way, and leaving the page flushes pending work. `backup()` merges the room's per-key result back. Tests: a rejected first fetch puts nothing, then `online` merges the server copy (screens told) and backs up the earlier edit without a reload; a failed PUT is retried on `online`; two concurrent starts share one fetch ✓.
- [x] PS-043 — Fixed. `account.setPref` merges `device.ipad` / `device.desktop` per setting inside a transaction (`mergeDeviceSettings`: newer or equal `at` wins, stored-only settings stay); other prefs are unchanged and `null` still deletes. Tests in `tests/device-settings.test.ts` (through the real API): both arrival orders × full copies and partial patches keep `rail@200` and `tool@150`; `null` clears ✓.
- [x] PS-044 — Fixed. `DeviceSettingsStore` (injectable `UserDefaults` and sender) stamps each change when it is made, keeps `pending` in UserDefaults (`padsync.native.deviceSettings.pending`), shows pending changes over the cached copy at launch, and `flush()` PUTs only the pending entries (no GET first, relying on PS-043), clearing an entry only if it is still the one sent and taking the merged copy from the reply. `refresh()` flushes first; `AppModel` refreshes on foreground, online and sign-in (not under XCTest). Test: an offline rail change survives a new store on the same defaults, then `refresh()` sends it with its original `at`, clears `pending` and updates the cache ✓.
- [x] PS-074 — Fixed. Native `r-retell` uses `context: .section`. `tests/reading.test.ts` parses every built-in `ChatPrompt(...)` in `ios/PadSync/Controls/DeviceSettings.swift` and requires id, label, text, send, voice, context and icon to equal `DEFAULT_PROMPTS` + `READING_PROMPTS` (all 14 matched once Retell was fixed); a Swift test checks Retell's context too ✓.
- [x] PS-075 — Fixed. `src/lib/rail-layout.ts` knows the iPad's `NATIVE_ONLY_ITEMS` (`painter`): layouts store `RailSlot[]`, `normalizeRail` keeps the Painter's place and hidden state when present (still dropping unknown items and never adding one), `visibleItems`/`visibleTools` return web items only, and `moveItem` passes over native items without swapping them; `RailSettings` lists web items only. Test: Painter at index 1 and hidden survives a move, hiding another item, dock/style changes and re-normalizing; `bogus` still dropped; `normalizeRail(undefined)` equals `DEFAULT_RAIL` ✓.

[Previous step](09-native-sync-lifecycle.md) · [Next step](11-ink-persistence-and-eraser-convergence.md)
