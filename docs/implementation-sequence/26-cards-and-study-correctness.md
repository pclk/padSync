# 26 · Cards and study correctness

Follow the [sequence instructions](README.md). Read the repository [AGENTS.md](../../AGENTS.md) and the assigned rows in [project-issues.csv](../../project-issues.csv) (`PS-004`, `PS-005`, `PS-021`, `PS-022`) before editing.

## Overview & Sequencing

This step closes four correctness and data-integrity bugs spanning iPhone card reminders (`ios/PadSync/Cards/CardReminders.swift`), background study-record submission (`src/lib/study.ts`), and card proposal approval (`src/components/cards/CardChanges.tsx`):

- **PS-004** prevents stale iPhone notifications and app icon badges from lingering after deleting the last card.
- **PS-005** propagates the user's configured daily new-card limit (`CARD_NEW_PER_DAY_KEY`) from the web settings into native iPhone reminder planning.
- **PS-021** stops `recordQuiet` from silently dropping chat turns appended while an earlier study-record request is in flight.
- **PS-022** makes card proposal application idempotent across collapse/reopen and page reloads via an atomic persisted receipt.

**Cross-cutting invariants & sequencing:**
- Builds on [Step 25 · Chat selection and typing](25-chat-selection-and-typing.md) (`useChat.ts` feeds `noteTurn` and `Message.tsx` mounts `ReturnedFiles` → `CardChanges`).
- Must land before [Step 27 · Cards and priority performance](27-cards-and-priority-performance.md), which optimizes card queries and review state loading — `PS-004`, `PS-005`, and `PS-022` establish the exact correctness contracts for card counts, daily limits, and proposal persistence.
- Per [AGENTS.md](../../AGENTS.md), verify any cross-device behavior (e.g., deleting the last card on Mac and syncing to iPhone, or changing `newPerDay`) with two signed-in clients against a local Worker (`scripts/two-device/README.md`, `npm run check:devices`) or record any unavailable physical-device check explicitly as pending in Handoff.

## Key Files & References

- [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) — native iPhone local notification planner and badge updater (`prompts`, `waiting`, `plan`, `schedule`)
- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — calls `CardReminders.schedule(database:)` at launch (line 91) and on `.background` (line 209)
- [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) — `WKScriptMessageHandler` receiving `padsync` messages from the web view (lines 126–136)
- [ios/PadSyncTests/CardRemindersTests.swift](../../ios/PadSyncTests/CardRemindersTests.swift) — Swift Testing suite for `CardReminders`
- [src/lib/native.ts](../../src/lib/native.ts) — `window.webkit.messageHandlers.padsync` bridge from web to native iOS
- [src/lib/settings.ts](../../src/lib/settings.ts) — `CARD_NEW_PER_DAY_KEY` (`"padsync.cards.newPerDay"`), `useCardsPerDay`, `writeSetting`
- [src/lib/study.ts](../../src/lib/study.ts) — `noteTurn`, `recordQuiet`, `sendRecordJob`, `collectRecords`, `startStudyRecorder`
- [src/lib/cards.ts](../../src/lib/cards.ts) — `parseCardChanges`, `applyCardChanges`, `putCardRows`, `cardTarget`
- [src/lib/db.ts](../../src/lib/db.ts) — Dexie `db.entities` and `db.meta` tables
- [src/components/ReturnedFiles.tsx](../../src/components/ReturnedFiles.tsx) — mounts `<CardChanges>` on line 56 with `jobId` in scope
- [src/components/cards/CardChanges.tsx](../../src/components/cards/CardChanges.tsx) — proposal review UI and `apply()`
- Existing tests: [tests/study.test.ts](../../tests/study.test.ts), [tests/cards.test.ts](../../tests/cards.test.ts), [tests/card-approval.test.ts](../../tests/card-approval.test.ts), [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts)
- Related docs: [docs/developer/11-studying.md](../../docs/developer/11-studying.md), [docs/developer/11-studying.md](../../docs/developer/11-studying.md)

---

## PS-004 · Deleting the last card leaves scheduled reminders and the badge

**Medium · Confirmed · Native reminders** — Primary: [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) (near line 74)

### Problem & Root Cause

In [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) (lines 70–75):

```swift
static func schedule(database: AppDatabase) async {
    guard let (cards, states) = try? await database.writer.read({ db in
        (try Entity.filter(sql: "kind = 'card' AND deleted = 0").fetchAll(db),
         Dictionary(try Entity.filter(sql: "kind = 'cardstate'").fetchAll(db).map { ($0.id, $0) }) { a, _ in a })
    }), !cards.isEmpty else { return }
```

Two distinct outcomes are conflated into a single `guard ... else { return }`:
1. A transient SQLite read error (`try?` returns `nil`), where preserving existing reminders is correct.
2. A **successful** read that returns `cards.isEmpty` (the user deleted their last card, locally or via sync). Because `!cards.isEmpty` fails, `schedule` returns early **before** removing pending `padsync.cards.*` notification requests (lines 78–79) and **before** resetting the icon badge to `0` (line 90). The iPhone continues advertising phantom reviews on future mornings and displays a stale badge count.

### Affected Callers & Edge Cases

- **Callers**: [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) line 91 (5 seconds after launch on iPhone) and line 209 (on `.background` after `sync.syncOnce()`).
- **First-run permission prompt**: Line 69 intentionally states *"Asks for permission only once there are cards."* On a fresh install with zero cards, clearing stale reminders must **not** trigger `center.requestAuthorization(...)`! Fortunately, `center.pendingNotificationRequests()`, `center.removePendingNotificationRequests(withIdentifiers:)`, and checking `await center.notificationSettings().authorizationStatus` do **not** prompt the user. Only call `center.setBadgeCount(0)` when there were pending `padsync.cards.*` reminders or when `authorizationStatus` is `.authorized` / `.provisional` / `.ephemeral` (or unconditionally if safe without prompting — verify on iOS simulator).
- **All cards suspended/pending/excluded**: When `cards` is non-empty, `prompts(cards:states:)` returns `[]`, `plan([], ...)` returns `[]`, and lines 78–90 already clear pending notifications and set badge to `0` — make sure empty `cards` and empty `prompts` share the same cleanup path (without prompting if never authorized).
- **Database read error**: Must still `return` early without touching pending notifications or badge.

### Implementation Plan

1. Refactor `CardReminders.schedule` in [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) to separate database error handling from the empty-deck branch:
   ```swift
   let cards: [Entity]
   let states: [String: Entity]
   do {
       (cards, states) = try await database.writer.read { db in
           (try Entity.filter(sql: "kind = 'card' AND deleted = 0").fetchAll(db),
            Dictionary(try Entity.filter(sql: "kind = 'cardstate'").fetchAll(db).map { ($0.id, $0) }) { a, _ in a })
       }
   } catch {
       return // Preserve existing reminders and badge on a database error.
   }
   ```
2. Extract a testable protocol/dependency for notification center operations (e.g., `ReminderCenter` protocol with `pendingIds()`, `removePending(_:)`, `add(_:)`, `setBadge(_:)`, `authorizationStatus()`, `requestAuthorization()`), defaulted to `UNUserNotificationCenter.current()`.
3. When `cards.isEmpty`:
   - Remove all pending requests whose identifier starts with `prefix` (`"padsync.cards."`).
   - Reset badge count to `0` if authorized (or if any `padsync.cards.*` requests were pending) without calling `requestAuthorization`.
   - Return.
4. When `!cards.isEmpty`: proceed with `requestAuthorization`, remove old `prefix` requests, add new `plan(...)` requests, and `setBadgeCount(waiting(...))`.

### Verification & Regression Tests

- Add Swift Testing unit tests in [ios/PadSyncTests/CardRemindersTests.swift](../../ios/PadSyncTests/CardRemindersTests.swift) using a mock `ReminderCenter`:
  - **Empty deck after deletion**: Seed mock center with pending `padsync.cards.0`, `padsync.cards.1`, an unrelated notification `"padsync.signing"`, and badge `5`. Run `schedule` against an empty `AppDatabase`; assert `padsync.cards.*` are removed, `"padsync.signing"` is preserved, badge is set to `0`, and `requestAuthorization` is NOT called.
  - **Database error**: Simulate a throwing reader; assert existing pending requests and badge remain untouched.
  - **Non-empty deck**: Verify reminders are scheduled and badge reflects `waiting(...)`.
- Simulator/device check: schedule a reminder, delete the final card, background the app, and inspect pending `UNUserNotificationCenter` requests and badge count.

---

## PS-005 · The phone ignores the configured daily new-card limit

**Medium · Confirmed · Native reminders** — Primary: [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) (near line 15)

### Problem & Root Cause

In [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) (line 15), the daily new-card allowance is hardcoded:

```swift
/// The web's default (src/lib/settings.ts useCardsPerDay); its setting lives in the web view.
static let newPerDay = 20
```

Both `waiting(_:at:now:calendar:)` (line 56) and `plan(_:now:calendar:)` (line 64) use this constant. Meanwhile, the web UI reads the user's configured limit from `useCardsPerDay()` in [src/lib/settings.ts](../../src/lib/settings.ts) (lines 96–100, `CARD_NEW_PER_DAY_KEY = "padsync.cards.newPerDay"`, valid integer `0..500`, default `20`). If a user sets the limit to `5` with 20 unseen cards, `CardsView` / `PhoneCards` queues 5 new cards, while iPhone notifications and badge report 20.

### Affected Callers & Edge Cases

- **Web → Native propagation**:
  - [src/lib/settings.ts](../../src/lib/settings.ts): `writeSetting(key, value)` writes to `localStorage` and notifies listeners; `useCardsPerDay()` is used in `CardsView.tsx:62` and `CardsLink.tsx:32`.
  - [src/lib/native.ts](../../src/lib/native.ts): already bridges web events to native via `window.webkit.messageHandlers.padsync.postMessage(...)`.
  - [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) (lines 126–136): `userContentController(_:didReceive:)` dispatches `"openNotebook"` and `"pageColor"`.
- **Edge cases**:
  - Limit set to `0` (review-only mode: no new cards scheduled, only due cards).
  - Limit changed on another device and synced (if `device-settings.ts` / prefs restores `CARD_NEW_PER_DAY_KEY` on the web side, the web app must also push the restored value to native).
  - Cold launch before the `WKWebView` finishes loading: `CardReminders.schedule` runs 5 s after launch (`PadSyncApp.swift:91`), so native must persist the last received limit in `UserDefaults.standard` (defaulting to `20`, clamped/validated `0...500`).
  - Changing the limit while the app is open on iPhone should trigger an immediate `CardReminders.schedule(...)` reschedule so the badge updates without waiting for a background transition.

### Implementation Plan

1. **Parameterize `CardReminders`** in [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift):
   - Keep `static let defaultNewPerDay = 20` and add persisted storage `static var storedNewPerDay: Int` backed by `UserDefaults.standard` (key `"padsync.cards.newPerDay"`, validated `0...500`, default `20`).
   - Add `newPerDay: Int = defaultNewPerDay` parameter to `waiting(_:at:now:calendar:newPerDay:)` and `plan(_:now:calendar:newPerDay:)`, and `newPerDay: Int? = nil` (falling back to `storedNewPerDay`) to `schedule(database:newPerDay:)`.
2. **Bridge the setting from web to native**:
   - In [src/lib/native.ts](../../src/lib/native.ts), add `notifyCardsNewPerDay(limit: number)` posting `{ type: "cardsNewPerDay", value: limit }` to `window.webkit.messageHandlers.padsync` when present.
   - In [src/lib/settings.ts](../../src/lib/settings.ts) (inside `writeSetting` when `key === CARD_NEW_PER_DAY_KEY`, and on initial load in `CardsView` / `ClientOnly` / `useCardsPerDay`), call `notifyCardsNewPerDay(limit)` with the effective validated integer.
   - In [ios/PadSync/Web/WebScreen.swift](../../ios/PadSync/Web/WebScreen.swift) (`userContentController`), handle `case "cardsNewPerDay":`, validate `0...500`, persist to `CardReminders.storedNewPerDay`, and invoke an `onCardsNewPerDayChange` callback wired in [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) to run `if isPhone { Task { await CardReminders.schedule(database: database) } }`.

### Verification & Regression Tests

- Update [ios/PadSyncTests/CardRemindersTests.swift](../../ios/PadSyncTests/CardRemindersTests.swift):
  - With 20 unseen cards and `newPerDay: 5`, assert `waiting(...) == 5` and `plan(...)` schedules count `5` (and with 2 already introduced today, `waiting` today is `3`, tomorrow is `5`).
  - With `newPerDay: 0` and 20 unseen cards + 2 due cards, assert `waiting(...) == 2`; with 0 due cards, `plan(...)` is empty.
- Add a Vitest check (e.g. in [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts) or [tests/device-settings.test.ts](../../tests/device-settings.test.ts)) verifying that changing `CARD_NEW_PER_DAY_KEY` posts `{ type: "cardsNewPerDay", value }` to `window.webkit.messageHandlers.padsync`.
- On iPhone simulator/device: set daily new-card limit to `5` with 20 unseen cards, compare review queue count, app badge, and scheduled notification body.

---

## PS-021 · Recording an earlier batch discards turns added during the request

**Medium · Confirmed · Study recording** — Primary: [src/lib/study.ts](../../src/lib/study.ts) (near line 175)

### Problem & Root Cause

In [src/lib/study.ts](../../src/lib/study.ts) (lines 149–177), `recordQuiet` snapshots `LOCAL_PENDING` at the start, awaits async `db.entities.bulkGet` / `courseOf` / `send(...)` calls, and then overwrites `LOCAL_PENDING` with its local `keep` array:

```ts
export async function recordQuiet(now = Date.now(), force = false, send = sendRecordJob): Promise<number> {
  const pending = load<PendingTurn[]>(LOCAL_PENDING, []);
  ...
  const keep: PendingTurn[] = [];
  for (const turns of groups.values()) {
    ...
    await send(course, section, phase, turns);
  }
  store(LOCAL_PENDING, keep);
  return sent;
}
```

If `noteTurn(newTurn)` runs while `send(...)` is awaiting the network request:
1. `noteTurn` appends `newTurn.jobId` to `LOCAL_NOTED` (line 135) and appends `newTurn` to `LOCAL_PENDING` (line 136).
2. When `recordQuiet` finishes, `store(LOCAL_PENDING, keep)` overwrites `LOCAL_PENDING` with the stale `keep` list — deleting `newTurn` from `LOCAL_PENDING`.
3. Because `newTurn.jobId` is still in `LOCAL_NOTED`, future retries of `noteTurn` ignore it permanently.

Additionally, `recordQuiet` has no in-flight serialization (unlike `collectRecords`, which uses `inFlight` + `navigator.locks` at lines 214–226), so two overlapping `recordQuiet` calls (e.g. periodic 20 s timer in `startStudyRecorder` + `visibilitychange`/`pagehide` flush) can submit the same batch twice.

### Affected Callers & Edge Cases

- **Callers**:
  - `startStudyRecorder` ([src/lib/study.ts](../../src/lib/study.ts), lines 441–460), mounted by `ChatPanel.tsx:24`, which invokes `recordQuiet` on an interval and on unmount/pagehide/visibilitychange.
  - `noteTurn` ([src/lib/study.ts](../../src/lib/study.ts), line 132), called by `useChat.ts:134` whenever a turn finishes.
- **Note `collect()` already solved the analogous pattern** at `src/lib/study.ts:244-246` for `LOCAL_JOBS`, merging newly added items against current storage!
- **Edge cases**:
  - A turn added to the **same** `(notebookId, sectionId)` group during `send(...)`: only the specific `jobId`s that were successfully submitted (or determined ineligible: `!phase || !course || !section`) should be removed from the latest `LOCAL_PENDING`; the newly added turn must remain in `LOCAL_PENDING` for the next quiet window.
  - A `send(...)` failure: those turns' `jobId`s must NOT be acknowledged/removed, so they retry on the next tick.
  - Concurrent `recordQuiet` calls (same tab or multiple tabs): serialize via an in-flight promise chain (and `navigator.locks` when available, matching `collectRecords`), ensuring a `force = true` call queued behind an in-flight run still executes after it finishes rather than being silently dropped.

### Implementation Plan

1. In [src/lib/study.ts](../../src/lib/study.ts), refactor `recordQuiet`:
   - Track `handledIds = new Set<string>()` containing only `t.jobId`s from groups that either:
     - succeeded in `await send(course, section, phase, turns)`, OR
     - were confirmed non-course / non-concept sections (`!phase || !course || !section`).
   - Never overwrite `LOCAL_PENDING` with a stale `keep` array. Instead, re-read `load<PendingTurn[]>(LOCAL_PENDING, [])` after the loop (or after each group!) and write back `current.filter((t) => !handledIds.has(t.jobId))`.
   - Even better: acknowledge each group immediately after its `send(...)` succeeds (`acknowledgePending(turns.map(t => t.jobId))`), so a later crash or tab close doesn't re-send already-submitted groups.
2. Serialize concurrent consumers of `recordQuiet`:
   - Add a module-level queue/lock (`recordChain` promise serialization within the tab + `navigator.locks?.request("padsync.study.record", ...)` across tabs when available). Note: if a caller passes a custom `send` function in tests, keep it compatible with both real and fake environments (where `navigator.locks` may be undefined).

### Verification & Regression Tests

- Add tests in [tests/study.test.ts](../../tests/study.test.ts):
  - **Mid-flight append**: Pause `send` with a deferred promise, call `noteTurn(turn2)` while `recordQuiet` is awaiting `send` for `turn1`, resolve `send`, then assert:
    - `turn2` is still present in `LOCAL_PENDING`.
    - A subsequent `recordQuiet` submits `turn2` **exactly once**.
  - **Mid-flight failure**: When `send` rejects for group A while `turn2` is appended, assert both group A and `turn2` remain in `LOCAL_PENDING`.
  - **Concurrent calls**: Invoke two overlapping `recordQuiet` calls; assert each eligible turn is submitted **exactly once** (no duplicate jobs).

---

## PS-022 · Reopening returned files allows the same proposal to create duplicate cards

**Medium · Confirmed · Card proposals** — Primary: [src/components/cards/CardChanges.tsx](../../src/components/cards/CardChanges.tsx) (near line 27)

### Problem & Root Cause

In [src/components/ReturnedFiles.tsx](../../src/components/ReturnedFiles.tsx) (lines 42–58), `<CardChanges>` is conditionally mounted inside `{open && files && (...)}`, and only receives `{ text }` — not `jobId`:

```tsx
{files.some((f) => f.path === "cards.json") && <CardChanges text={files.find((f) => f.path === "cards.json")!.text ?? ""} />}
```

Inside [src/components/cards/CardChanges.tsx](../../src/components/cards/CardChanges.tsx) (line 27), `const [applied, setApplied] = useState<string | null>(null)` lives solely in React component state. When the user clicks **"Hide returned files"** (or reloads the page), `CardChanges` unmounts and `applied` resets to `null`. Reopening returned files re-parses `cards.json` and lets the user click **Apply** again; for every `"add"` proposal, `applyCardChanges` ([src/lib/cards.ts](../../src/lib/cards.ts), line 448) calls `newCard(...)` with a fresh `nanoid()`, creating duplicate cards with distinct IDs.

### Affected Callers & Edge Cases

- **Callers**: [src/components/ReturnedFiles.tsx](../../src/components/ReturnedFiles.tsx) line 56 (which already has `jobId` in props!). Check if `CardChanges` has any other callers (`grep -rn CardChanges src/ tests/`).
- **Partial approval**: A user might uncheck 2 of 5 proposals and apply 3, then later reopen returned files to apply the remaining 2 — OR the receipt can be per `(jobId, proposalKey)` (e.g., index + stable content fingerprint of the proposal) so:
  - Already-applied proposals are shown as applied (disabled/marked done) and cannot be applied a second time.
  - If all proposals were applied (or the whole batch was acknowledged), the UI shows the applied receipt summary immediately on reopen/reload.
- **Atomicity**: Card writes (`db.entities`) and receipt writes (`db.meta`) must happen in a **single Dexie transaction** (`db.transaction("rw", db.entities, db.meta, ...)`) so a crash or error cannot create cards without recording the receipt (or record a receipt without creating cards).
- **Native iOS store (`cardsAppStore()`)**: Remember `putCardRows` in [src/lib/cards.ts](../../src/lib/cards.ts) (line 89) routes to `cardsAppStore()` when inside the iOS WebView! When `cardsAppStore()` is active, `db.entities` is not used — handle that path cleanly (e.g., deterministic card IDs derived from `(jobId, proposalIndex)` or persisting the receipt in `db.meta` / `localStorage` + idempotent card IDs so even a native-store retry overwrites the same card ID instead of creating a duplicate!). Deterministic IDs for `"add"` proposals from a given `jobId` + atomic receipt in `db.meta` give **defense-in-depth** across both Dexie and native store!
- **Update/delete proposals**: If a proposal updates or deletes an existing card ID and was already applied, the receipt prevents re-applying stale diffs or reporting false missing-card errors on reopen.

### Implementation Plan

1. **Pass `jobId` to `CardChanges`**:
   - Update [src/components/ReturnedFiles.tsx](../../src/components/ReturnedFiles.tsx) line 56 to pass `jobId={jobId}` to `<CardChanges jobId={jobId} text={...} />`.
2. **Persist receipts atomically in [src/lib/cards.ts](../../src/lib/cards.ts)**:
   - Define a receipt key helper `cardProposalReceiptKey(jobId: string)` (e.g., `"cards.proposal." + jobId`) stored in `db.meta` (`{ applied: Record<number, { cardId?: string; kind: CardChange["kind"]; at: number }> }`).
   - Add `readProposalReceipt(jobId: string)` and `applyCardProposals(jobId: string, indexedChanges: { index: number; change: CardChange }[], notebookId: string, sectionId?: string)`:
     - On Dexie (`!cardsAppStore()`): run a single `db.transaction("rw", db.entities, db.meta, async () => { ... })` that reads the existing receipt inside the transaction, filters out any `index` already recorded in the receipt, writes the new/updated/deleted card rows (with deterministic IDs for `"add"`, or standard IDs guarded by the transactional receipt), and writes the updated receipt to `db.meta` in the same transaction.
     - On native store (`cardsAppStore()`): read receipt, skip already-applied indices, use deterministic IDs (e.g. derived from `jobId` + `index`) for `"add"` so even a crash before receipt write is idempotent on retry, `await putCardRows(out)`, then save the receipt.
   - Keep `applyCardChanges(...)` working for existing callers/tests.
3. **Hydrate receipt state in [src/components/cards/CardChanges.tsx](../../src/components/cards/CardChanges.tsx)**:
   - Load `readProposalReceipt(jobId)` alongside `liveCards()` in `CardChanges`.
   - Exclude already-applied proposal indices from `ticked` and disable/badge them as `"Applied"` (and if all proposals in the file are already applied, display the applied summary state immediately, preventing re-application via both the checklist button and the `"Review proposals"` modal / phone remote).

### Verification & Regression Tests

- Add tests in [tests/cards.test.ts](../../tests/cards.test.ts) and [tests/cards-ui.test.ts](../../tests/cards-ui.test.ts):
  - **Idempotent backend apply**: Call `applyCardProposals(jobId, ...)` twice with the same `"add"` proposal; assert only **1** card exists in `db.entities`, the second call returns `0`, and `readProposalReceipt(jobId)` records the applied index.
  - **Partial apply**: Apply proposal 0 of `[0, 1]`, reopen, apply proposal 1; assert 2 distinct cards total (0 not duplicated).
  - **UI hide/reopen + remount**: Render `<CardChanges jobId="job-1" text={...} />`, click Apply, unmount and remount `<CardChanges jobId="job-1" text={...} />` (simulating Hide → Show and page reload); verify the already-applied proposal cannot be re-applied and only 1 card exists.

---

## Step-Wide Verification Gate

Run all of the following before marking items complete:

```bash
npm test
npm run typecheck
npm run lint
```

Targeted fast loops:
```bash
npx vitest run tests/study.test.ts tests/cards.test.ts tests/cards-ui.test.ts tests/card-approval.test.ts
```

For iOS (`PS-004`, `PS-005`), run Swift tests in Xcode / `xcodebuild`:
```bash
xcodebuild test -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPhone 16' -only-testing:PadSyncTests/CardRemindersTests
```
*(Adjust simulator name to an installed iPhone simulator via `xcrun simctl list devices available`.)*

## Handoff

Verification run (2026-12-04): `npm test` ✓ except one run of `tests/worker-api-files.test.ts` ("uploads parts… serves the PDF with ranges"), which passed 3 of 3 reruns on its own (a timing flake, not touched here); `npm run typecheck` ✓; `npm run lint` ✓; `cd ios && xcodegen && xcodebuild … test` ✓ (191 tests in 54 suites). New: `tests/card-proposals.test.ts`, `tests/cards-native-limit.test.ts`; `CardReminderSchedulingTests` and `countsNewCardsWithTheDailyLimit` in `ios/PadSyncTests/CardRemindersTests.swift`; three tests in `tests/study.test.ts`.

- [ ] PS-004 — Fixed in code (pending: the iPhone simulator/device check — schedule a reminder, delete the last card, background the app, look at pending requests and the badge). `CardReminders.schedule` (`ios/PadSync/Cards/CardReminders.swift`) now tells a store it couldn't read (returns, changing nothing) from an empty deck: with no cards it removes this app's `padsync.cards.*` requests (others stay) and sets the badge to 0 when it had reminders pending or is already allowed to notify, without asking for permission. The notification center is behind `ReminderCenter` (`SystemReminderCenter` by default). Tests with a fake center: an empty store clears `padsync.cards.0/1`, keeps `padsync.signing`, sets the badge from 5 to 0 and never asks; a store whose `entity` table is gone leaves requests and badge alone; a 20-card store asks once and schedules with the badge ✓.
- [ ] PS-005 — Fixed in code (pending: the same on an iPhone — limit 5 with 20 unseen cards; queue, badge and notification text agree). `waiting` and `plan` take `newPerDay`; `schedule` uses `CardReminders.storedNewPerDay` (UserDefaults, 0–500, default 20). The web app sends the limit to the app (`notifyCardsNewPerDay` in `src/lib/native.ts`, posted by `startCardsPerDayBridge` in `src/lib/settings.ts` at start and on every settings change, which includes a restore from another device; started from `ClientOnly`). `WebScreen` handles `cardsNewPerDay`, and `AppModel.cardsNewPerDay` stores it and, on the iPhone, reschedules at once. Tests: 20 unseen + 2 due with limit 5 → 7 waiting, limit 0 → 2; two introduced today → 3 more today, 5 tomorrow; limit 0 with nothing due → no reminders; the scheduler's badge and each reminder count 5 with the limit; the bridge posts 20 at start, then 5, 0, and 20 for an invalid value, nothing for other settings, and is a no-op outside the app ✓.
- [x] PS-021 — Fixed. `recordQuiet` (`src/lib/study.ts`) runs one at a time (a promise chain, plus a `navigator.locks` lock across tabs when there is one), each queued run still happening after the one before; after each group it takes out of the pending list, as stored at that moment, only the turns that group sent or found not to be about a course concept. A failed send keeps its turns; a turn noted meanwhile stays. Tests: a turn noted while the first batch is sending is still pending afterwards and sent exactly once by the next run; a failed send keeps its turn and the one noted meanwhile; two overlapping runs send the group once ✓.
- [x] PS-022 — Fixed. `applyCardProposals(jobId, …)` (`src/lib/cards.ts`) skips proposals in the job's receipt (`db.meta` `cards.proposal.<jobId>`, kept on this device), gives each added card the id `card-<jobId>-<index>` (so even a retry after a crash between the cards and the receipt rewrites the same card, in the web store or the app's), and then records the receipt. `ReturnedFiles` passes `jobId` to `CardChanges`, which loads the receipt with the cards, leaves applied proposals unticked, disabled and marked "Applied", applies only the rest, and shows "These card changes were applied." when all were. A Dexie transaction across cards and receipt wasn't used: inside the app the cards live in the native store, and the deterministic ids make the apply idempotent in both stores. Tests: applying twice adds 2 cards then 0; applying the rest later adds only the second; losing the receipt still adds no duplicate; in the UI, apply one, hide/show (remount) → it is disabled and marked, apply the other, reload → the applied summary and no Apply button, 2 cards in all ✓.

[Previous step](25-chat-selection-and-typing.md) · [Next step](27-cards-and-priority-performance.md)
