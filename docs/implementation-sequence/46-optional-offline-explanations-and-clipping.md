# 46 · Optional offline explanations and clipping

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

These rows are candidates. Check each decision in features.csv or the user’s explicit instructions. Implement only individually approved items. Record unanswered items as pending and declined items as declined.

Handle each candidate independently according to its recorded decision. Check destination identity, storage budgets, and offline-to-online delivery guarantees for any approved work.

If approved, these optional cross-device/offline capabilities build directly on:
- **Step 36** ([36-course-downloads-and-iphone-cards.md](36-course-downloads-and-iphone-cards.md)) — default offline iPhone card library (`FT-042`, keeping full lecture PDFs opt-in) and device-local course downloads (`FT-015`).
- **Step 39** ([39-cross-device-study-continuity.md](39-cross-device-study-continuity.md)) — offline request queuing (`FT-032`) and phone-to-iPad section delivery (`FT-033`).
- **Step 08** ([08-sync-payloads-and-pagination.md](08-sync-payloads-and-pagination.md)) — UTF-8 byte budgets and 8 MB Worker row limits (`PS-003`, `PS-007`, `PS-038`).

## Existing Foundations & Key Files

- [src/lib/types.ts](../../src/lib/types.ts) — `Entity`, `EntityKind`, `CardData`, `ImageData`, `SectionData`.
- [src/lib/cards.ts](../../src/lib/cards.ts) — `cardsAppStore`, `liveCards`, `cardStates`, `putCardRows`, `cardRow` (reads/writes the native SQLite store on iOS via `StoreBridge` v3).
- [src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx) and [src/components/cards/CardFace.tsx](../../src/components/cards/CardFace.tsx) — iPhone full-screen offline card review UI and offline banner.
- [src/lib/native-store.ts](../../src/lib/native-store.ts) and [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — `padsyncStore` JS↔Swift bridge (`get`, `list`, `put`, `log`, `padsync-native-change`).
- [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) and [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift) — native SQLite schema (`entity`, `event`, `meta`, `inkText`), GRDB migrations, and `Entity.Kind`.
- [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift) and [src/lib/sync.ts](../../src/lib/sync.ts) — offline-first HLC sync engines on iOS and web.
- [worker/src/core.ts](../../worker/src/core.ts) — Worker Durable Object `entity` schema (`kind` enum), `PULL_BYTES` (3 MB), `SNAPSHOT_BYTES` (16 MB).
- [src/lib/page-images.ts](../../src/lib/page-images.ts) — `encodeImage` (`MAX_IMAGE_PX = 2400`, `MAX_IMAGE_SRC = 1_100_000`), `placeImage`, `cropImage`.
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) and [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — web and native iPad page editors where clipped items are placed.
- [docs/developer/11-studying.md](../../docs/developer/11-studying.md) and [scripts/two-device/README.md](../../scripts/two-device/README.md) — iPhone offline card architecture and two-device verification harness.
- [tests/native-store.test.ts](../../tests/native-store.test.ts), [tests/page-images.test.ts](../../tests/page-images.test.ts), [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift), [ios/PadSyncTests/StoreTests.swift](../../ios/PadSyncTests/StoreTests.swift).

---

## FT-045 · Cache recent AI explanations for phone review

**Candidate — needs confirmation · Offline study** — Environment & input: Recently viewed explanations and iPhone storage | Related issues: None listed.

> **Decision gate**: Proceed only if `FT-045` is explicitly approved in [features.csv](../../features.csv) or user instructions. Otherwise mark pending or declined in Handoff and skip code changes.

### User & System Goal
Optionally cache recently viewed AI explanations on the iPhone alongside its default offline card library (`FT-042`), so the learner can open and read a linked explanation offline while reviewing a card on a train or flight—without downloading full lecture PDFs and without blowing phone storage or sync budgets.

### Codebase Integration Points
- **Opt-in setting**: Add a per-device setting (e.g., `padsync.offline.cacheExplanations`, default `false` or configurable cap such as latest 30 explanations / ≤ 5 MB) in [src/lib/settings.ts](../../src/lib/settings.ts) and the iPhone Cards **⋯** menu in [src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx).
- **Local-only device cache**: Store cached explanations **locally on device** (never triggering PDF downloads from `/api/files` or bloating synced `Entity` rows):
  - **iOS native**: Add a local-only GRDB table `explanationCache` (like `inkText` in [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift), explicitly never synced) keyed by `id` (`jobId` or explanation anchor) with `notebookId`, `sectionId`, `conceptId`, `cardIds` (JSON array), `title`, `markdown`, `viewedAt`, `bytes`, exposed via [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) and [src/lib/native-store.ts](../../src/lib/native-store.ts).
  - **Web / PWA fallback**: Store in a bounded IndexedDB store or `db.meta` / Cache API entry (`src/lib/explanation-cache.ts`) with identical LRU eviction by `viewedAt` and total byte cap.
- **Card review surface**: In [src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx) (after the answer is revealed, never before), show a **Related explanation** chip when a cached explanation matches the card’s `concept`, `sectionId`, or explicit link, opening a clean read-only Markdown+KaTeX drawer that works 100% offline.

### Architecture, Data Model & Edge Cases
- **Cache entry & eviction policy (`src/lib/explanation-cache.ts`)**:
  ```ts
  export interface CachedExplanation {
    id: string; // turn jobId
    threadId: string;
    notebookId: string;
    sectionId?: string;
    conceptId?: string;
    question: string;
    output: string; // Markdown + LaTeX only; no large binary attachments
    viewedAt: number;
    bytes: number;
  }
  ```
  - **Strict no-PDF invariant**: Caching an explanation stores *only* the text/Markdown+LaTeX turn (`question`, `output`, citation labels) and small inline metadata—never fetching or caching lecture PDFs (`PDFStore.swift` / `/api/files`).
  - **LRU budget**: Enforce both an item cap (e.g., max 50 explanations) and a UTF-8 byte cap (e.g., max 4 MB), evicting oldest `viewedAt` first and truncating abnormally huge single turns cleanly.
  - **Recording "recently viewed"**: Whenever the learner views a completed AI explanation turn in chat (or explicitly taps **Save for offline** on an explanation) while the opt-in setting is enabled, upsert it into the local cache; also support fetching the latest N viewed explanations on iPhone while online so explanations viewed on Mac can be pulled into the phone’s local cache before going offline.
- **Edge cases**:
  - *Setting turned off*: Disabling the option immediately stops new writes and offers to clear cached entries to reclaim phone storage.
  - *Cold launch offline*: Inside the iOS app, reading from GRDB `explanationCache` via `StoreBridge` survives iOS storage pressure (unlike browser IndexedDB eviction) and works immediately on cold launch with Airplane Mode enabled.
  - *Stale / deleted card or notebook*: If a card’s concept matches an explanation from a deleted notebook, filter or label it clearly; never crash when a referenced PDF is absent locally.

### Step-by-Step Implementation Plan
1. **Cache manager (`src/lib/explanation-cache.ts`)**:
   - Implement LRU storage, UTF-8 byte accounting, opt-in gate, `cacheViewedExplanation`, `explanationsForCard(card)`, and `clearExplanationCache`.
   - Wire `StoreBridge` op support (`cacheExplanation`, `listExplanations`, `clearExplanations`) in [src/lib/native-store.ts](../../src/lib/native-store.ts) with web fallback.
2. **Native iOS storage ([ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift), [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift))**:
   - Add GRDB migration for local-only `explanationCache` table and handle the new `StoreBridge` ops without touching `SyncEngine` or `PDFStore`.
3. **UI integration ([src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx), [src/components/chat/Message.tsx](../../src/components/chat/Message.tsx))**:
   - Add opt-in toggle + storage usage readout in the iPhone Cards menu.
   - Record viewed explanations when enabled; show **Related explanation** sheet on revealed cards in `PhoneCards.tsx` (rendering Markdown + KaTeX offline).
4. **Tests (`tests/explanation-cache.test.ts`, [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift))**:
   - Test LRU eviction by count and UTF-8 bytes, opt-in off behavior, card-to-explanation matching by `concept`/`sectionId`, and zero network/PDF fetch during offline read.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/explanation-cache.test.ts` (and `xcodebuild test` for `StoreBridgeTests` if native Swift changed):
  - Seed a deck of cards and a recently viewed AI explanation linked by concept/section.
  - Simulate offline mode (block `/api/*` and `/api/files/*`) → assert the card and its cached explanation render completely with zero PDF requests.
  - Assert turning the opt-in setting off prevents caching and clears storage when requested.
- **Device check**: On iPhone (or offline phone profile in `scripts/two-device/cards-phone.mjs`), enable explanation caching, view an explanation, switch to Airplane Mode / offline, cold-open `/cards`, reveal the related card, and read the cached explanation without downloading any lecture PDF.

---

## FT-046 · Cross-device clipping tray

**Candidate — needs confirmation · Device handoff** — Environment & input: Signed-in devices and captured snippets | Related issues: None listed.

> **Decision gate**: Proceed only if `FT-046` is explicitly approved in [features.csv](../../features.csv) or user instructions. Otherwise mark pending or declined in Handoff and skip code changes.

### User & System Goal
Let the learner collect snippets (figures/screenshots, equations, short text excerpts, or phone photos) on a Mac or iPhone into a synced **Clipping tray**—even while the iPad is offline—and later place any clipped item onto an iPad notebook page at a chosen position **exactly once** (with idempotent placement and clean tray state across devices).

### Codebase Integration Points
- **Entity sync model**: Choose between:
  - **Option A (preferred if zero wire-protocol churn desired)**: Store clips inside a dedicated hidden system notebook (`notebookId: "__clips__"`) using existing synced `image` (`ImageData` encoded via `encodeImage` in [src/lib/page-images.ts](../../src/lib/page-images.ts)) and `textbox` (`TextBoxData`) entities, or
  - **Option B (clean dedicated kind)**: Add `"clip"` to `EntityKind` across **all three** runtimes in lockstep: [worker/src/core.ts](../../worker/src/core.ts) (`entity` Zod enum), [src/lib/types.ts](../../src/lib/types.ts), and [ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift) (`Entity.Kind`). Remember from [docs/developer/11-studying.md](../../docs/developer/11-studying.md) that the Worker must accept any new `EntityKind` before clients push it, or the push batch is rejected whole.
- **Image sizing & encoding**: Reuse `encodeImage` ([src/lib/page-images.ts](../../src/lib/page-images.ts), capping at `MAX_IMAGE_PX = 2400` and `MAX_IMAGE_SRC = 1_100_000`) so clipped figures always fit within Worker `PULL_BYTES` (3 MB) and SQLite row budgets.
- **Placement on iPad & web**:
  - Web editor: [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) — place a clipped figure as an `ImageEntity` (`placeImage` in [src/lib/page-images.ts](../../src/lib/page-images.ts)) or clipped text as a `TextBoxEntity` at the user’s chosen `(sectionId, x, y)`.
  - Native iPad editor: [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) and [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift) — open the Clipping tray popover, tap/drag to choose a page position, and commit the placed entity + tray update atomically in one `AppDatabase.save(...)` transaction.

### Architecture, Data Model & Edge Cases
- **Clip data & exactly-once placement invariant (`src/lib/clipping-tray.ts`)**:
  ```ts
  export interface ClipData {
    kind: "image" | "text";
    /** Encoded via encodeImage (<= MAX_IMAGE_SRC) for image clips */
    src?: string;
    width?: number;
    height?: number;
    text?: string;
    sourceLabel?: string; // e.g., "Mac clipboard", "iPhone photo", "Lecture 4 p.12"
    capturedBy: string; // deviceId
    capturedAt: number;
    /** Set once placed on a page so repeated taps/reconnects never duplicate it */
    placed?: {
      notebookId: string;
      sectionId: string;
      targetEntityId: string; // deterministic: `placed-${clipId}`
      x: number;
      y: number;
      placedAt: number;
    };
  }
  ```
  - **Exactly-once guarantee**:
    1. Derive the placed `ImageEntity` / `TextBoxEntity` ID deterministically from the clip ID (`const targetId = \`clip-placed-${clip.id}\``). Even if two taps, a retry, or an offline reconnect race occurs, `putEntities` / SQLite `INSERT OR REPLACE` writes the **single** entity `clip-placed-${clip.id}`—never creating duplicate figures on the page.
    2. Write `[placedEntity, updatedClipWithPlacedMetadata]` in a **single atomic transaction** (`putEntities` on web / `AppDatabase.save` on iOS) so the clip is marked placed (removed from the active tray, optionally kept in a short "Recently placed" history) iff the target entity is committed.
- **Offline delivery**:
  - Capturing on Mac/phone offline writes the clip entity locally with `dirty = 1` (Dexie or GRDB).
  - When the capturing device reconnects, `SyncEngine` / `src/lib/sync.ts` pushes it to the Worker; when the iPad later reconnects (even hours later), its pull/socket catch-up delivers the clip to the iPad’s tray automatically.
- **Edge cases**:
  - *Oversized clipboard image*: If `encodeImage` returns `null` (cannot compress under `MAX_IMAGE_SRC`), show an explicit size error at capture time instead of queuing an unsyncable row (`PS-038`).
  - *Guest mode*: Disable/hide cross-device sync claims in guest mode (explain that sign-in is required to sync clips across devices).
  - *Deleting a clip before placement*: Soft-delete (`deleted = 1`) syncs so cancelled clips disappear from the iPad’s tray cleanly.

### Step-by-Step Implementation Plan
1. **Sync schema & tray logic (`src/lib/clipping-tray.ts`, plus `worker/src/core.ts` & `ios/PadSync/Store/Records.swift` if adding `"clip"` kind)**:
   - Implement `captureImageClip(blob, sourceLabel)`, `captureTextClip(text, sourceLabel)`, `activeClips()`, `placeClipOnSection(clipId, notebookId, sectionId, x, y)` (atomic write with deterministic `clip-placed-${clip.id}`), and `dismissClip(clipId)`.
2. **Capture UI (Mac & Phone)**:
   - Add **Save to clipping tray** from clipboard paste / lasso selection / phone capture sheet, with immediate local confirmation and offline-queued indicator when `!navigator.onLine`.
3. **Placement UI (Web & Native iPad)**:
   - Add a **Clipping tray** button (with unplaced count badge) in the editor toolbar ([src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) and [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift)).
   - Selecting a clip enters "Tap to place" mode on the active section, placing the figure/text at the chosen `(x, y)` via `placeClipOnSection` and clearing it from the active tray.
4. **Tests (`tests/clipping-tray.test.ts` + two-device script)**:
   - Unit tests: image compression cap, deterministic `clip-placed-${clip.id}` idempotency (calling `placeClipOnSection` twice yields exactly 1 `ImageEntity`), soft-delete sync.
   - Two-device check (`scripts/two-device/`): clip a figure on Mac while iPad is offline, reconnect iPad against the local Worker, place the figure at `(x, y)` on iPad, reconnect/reopen both devices, and assert exactly one `ImageEntity` at the chosen coordinates in both stores.

### Acceptance & Verification Plan
- **Automated unit test**: `npx vitest run tests/clipping-tray.test.ts`:
  - Assert `captureImageClip` encodes under `MAX_IMAGE_SRC` and creates a dirty entity.
  - Assert repeated `placeClipOnSection` calls for the same clip ID produce exactly one placed entity at the chosen `(x, y)` and mark the clip placed atomically.
- **Two-device offline verification** (required by [AGENTS.md](../../AGENTS.md) and [scripts/two-device/README.md](../../scripts/two-device/README.md)):
  - Against `npm run serve:devices`, clip a figure on signed-in Mac/phone while signed-in iPad is offline, reconnect iPad, place the figure at a chosen position on an iPad section, cold-reopen both clients, and verify the figure appears **exactly once** at the chosen position and is cleared from the active tray.

---

## Step-Wide Verification Gate

Only run checks for individually approved items (if neither candidate is approved, verify no source files were changed and record statuses in Handoff):
```bash
npm run typecheck
npm run lint
npm test
```
If **FT-045** is approved: run `npx vitest run tests/explanation-cache.test.ts` (and `xcodebuild test` if iOS Swift files changed).
If **FT-046** is approved: run `npx vitest run tests/clipping-tray.test.ts`, `npm run build`, and two-device verification (`npm run check:devices` against `npm run serve:devices`).

## Handoff

- [ ] FT-045 — **Decision: pending** (2026-12-05) — `features.csv` still lists it as "Candidate — needs confirmation" and no approval was given, so nothing was built. Approve it (in `features.csv` or by asking) to have it implemented.
- [ ] FT-046 — **Decision: pending** (2026-12-05) — `features.csv` still lists it as "Candidate — needs confirmation" and no approval was given, so nothing was built. Approve it (in `features.csv` or by asking) to have it implemented.

[Previous step](45-optional-recall-and-dialogue.md) · [Return to the queue](README.md)
