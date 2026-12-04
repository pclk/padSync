# 39 · Cross-device study continuity

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step delivers seamless **cross-device study continuity** and **offline-safe, exactly-once delivery** across iPad, Mac, and iPhone: resuming a full study session (notebook page, lecture position, chat thread, and selected passage) when switching devices (`FT-021`), queuing Ask AI requests locally while offline and delivering them once to the original section on reconnect (`FT-032`), and capturing whiteboard photos or voice notes on the phone for guaranteed single delivery to the originally chosen notebook section (`FT-033`).

- **Why grouped**: All three features operate on the same cross-device state boundary (the Durable Object sync room + `/api/chat` + `/api/jobs` + `presence` entities) and require **idempotent, destination-pinned delivery** so switching pages or reconnecting multiple times never duplicates content or drops it onto the wrong section.
- **Builds on**:
  - [Step 07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md) and [Step 09 · Native sync lifecycle](09-native-sync-lifecycle.md).
  - [Step 23 · Job claims and terminal delivery](23-job-claims-and-terminal-delivery.md) and [Step 24 · Chat history and polling](24-chat-history-and-polling.md).
  - [Step 30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md) and [Step 36 · Course downloads and iPhone cards](36-course-downloads-and-iphone-cards.md).
- **Unlocks downstream**:
  - [Step 41 · Practice from mistakes and section hints](41-practice-from-mistakes-and-section-hints.md) (reliable Ask AI and hint delivery across iPad/Mac).
  - [Step 44 · Study exports and daily sessions](44-study-exports-and-daily-sessions.md) (resumable daily study sessions across devices).

## Existing Foundations & Key Files

- **Presence, position & handoff**: [`src/lib/types.ts`](../../src/lib/types.ts) (`PresenceData`, `ImageData`, `TextBoxData`), [`src/lib/position.ts`](../../src/lib/position.ts) (`readPosition`, `writePosition`), [`src/lib/chat-handoff.ts`](../../src/lib/chat-handoff.ts) (`FOCUS_PREFIX`, `PING_PREFIX`, `publishChatFocus`, `latestChatPing`), [`src/lib/live-view.ts`](../../src/lib/live-view.ts), [`src/lib/lectern/progress.ts`](../../src/lib/lectern/progress.ts) (`resume`, `startProgressSync`).
- **Chat & Ask AI submission**: [`src/lib/chat-api.ts`](../../src/lib/chat-api.ts), [`src/lib/ask-bundle.ts`](../../src/lib/ask-bundle.ts), [`src/components/chat/useChat.ts`](../../src/components/chat/useChat.ts), [`worker/src/api/chat.ts`](../../worker/src/api/chat.ts) (`POST /api/chat/threads/:id/turns`), [`worker/src/api/jobs.ts`](../../worker/src/api/jobs.ts).
- **iOS Ask AI & native chat**: [`ios/PadSync/Chat/ChatClient.swift`](../../ios/PadSync/Chat/ChatClient.swift), [`ios/PadSync/Chat/AskBundle.swift`](../../ios/PadSync/Chat/AskBundle.swift), [`ios/PadSync/Chat/MacChat.swift`](../../ios/PadSync/Chat/MacChat.swift), [`ios/PadSync/Notebook/ReadingPosition.swift`](../../ios/PadSync/Notebook/ReadingPosition.swift).
- **Images, voice & captures**: [`src/lib/page-images.ts`](../../src/lib/page-images.ts) (`encodeImage`, `placeImage`, `MAX_IMAGE_SRC`), [`src/components/PromptRecorder.tsx`](../../src/components/PromptRecorder.tsx), [`src/lib/prompts.ts`](../../src/lib/prompts.ts), [`ios/PadSync/Store/AppDatabase.swift`](../../ios/PadSync/Store/AppDatabase.swift), [`ios/PadSync/Sync/SyncEngine.swift`](../../ios/PadSync/Sync/SyncEngine.swift).
- **Two-device verification**: [`AGENTS.md`](../../AGENTS.md), [`scripts/two-device/README.md`](../../scripts/two-device/README.md), [`scripts/two-device/devices.mjs`](../../scripts/two-device/devices.mjs), [`scripts/two-device/check.mjs`](../../scripts/two-device/check.mjs), [`scripts/two-device/live.mjs`](../../scripts/two-device/live.mjs).

---

## FT-021 · Resume a study session across devices

**After issue fixes · Device handoff** — Environment & input: Signed-in iPad and Mac against a local Worker | Related issues: None listed.

### User & System Goal

Let a learner switch mid-session from iPad to Mac (or Mac to iPad) and restore their complete active study context—**notebook + section/offset**, **lecture recording + timestamp**, **active chat thread**, and **selected passage/range**—in one action, while gracefully handling any source that is missing or unreachable on the receiving device without losing the rest of the session.

### Codebase Integration Points

- **Existing presence & handoff rows**:
  - `PresenceData` in [`src/lib/types.ts`](../../src/lib/types.ts) already syncs `{ device, deviceKind, sectionId, offsetY, view, at }` per device.
  - [`src/lib/chat-handoff.ts`](../../src/lib/chat-handoff.ts) already syncs `chatfocus-<device>` (`chatThreadId`) via `kind: "presence"`.
  - [`src/lib/lectern/progress.ts`](../../src/lib/lectern/progress.ts) tracks lecture resume timestamps (`<module>/<id> → { t, at }`).
- **Notebook & side panel restoration**: [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx), [`src/components/SidePanel.tsx`](../../src/components/SidePanel.tsx), [`src/components/lecture/LecturePanel.tsx`](../../src/components/lecture/LecturePanel.tsx), [`src/components/Library.tsx`](../../src/components/Library.tsx) (Continue / Resume banner).
- **iOS presence**: [`ios/PadSync/Notebook/ReadingPosition.swift`](../../ios/PadSync/Notebook/ReadingPosition.swift) and [`ios/PadSync/Notebook/NotebookViewController.swift`](../../ios/PadSync/Notebook/NotebookViewController.swift).

### Architecture, Data Model & Edge Cases

1. **Unified synced session snapshot (`StudySessionSnapshot` in `presence` row `session-<device>`)**:
   - Store a lightweight, HLC-synced `Entity<"presence", StudySessionData>` with id `session-<deviceId>` (using `deviceKind: "session"` so existing scroll-follow queries filtering on `"ipad" | "desktop"` ignore it, just like `chatfocus-` uses `"chat"`):
     ```ts
     export interface StudySessionData {
       device: string;
       deviceKind: "session";
       sourceDeviceKind: "ipad" | "desktop" | "phone";
       notebookId: string;
       sectionId: string | null;
       offsetY: number;
       chatThreadId?: string | null;
       lecture?: { module: string; id: string; t: number; title?: string } | null;
       selectedPassage?: { sectionId: string; text?: string; box?: { minX: number; minY: number; maxX: number; maxY: number } } | null;
       at: number;
     }
     ```
   - Throttle writes (e.g., on section/thread/lecture/selection change or every few seconds while active, plus on visibility hidden/background).
2. **Resuming on another signed-in device**:
   - Query the newest `session-*` row from another device (`r.data.device !== deviceId()`). Show a **Resume from iPad / Mac** banner in [`src/components/Library.tsx`](../../src/components/Library.tsx) and in the notebook header if a newer remote session exists.
   - Clicking **Resume** performs a coordinated restore:
     1. Opens `/notebook?id=<notebookId>` and scrolls to `{ sectionId, offsetY }` (via `writePosition` in [`src/lib/position.ts`](../../src/lib/position.ts)).
     2. Opens the side panel to `chatThreadId` (if present and not deleted).
     3. Restores the lecture player target `{ module, id, t }` in `LecturePanel` (paused at `t` so audio doesn't blare unexpectedly).
     4. Highlights or focuses `selectedPassage` (text range or selection indicator) in the section.
3. **Graceful partial-restore when a source is missing**:
   - If any component is unavailable on the receiving device (e.g., the lecture recording isn't reachable because the Mac bridge is offline, or the PDF background isn't uploaded/cached yet, or the chat thread was deleted):
     - **Never abort the whole resume**. Restore every available piece (notebook, section, chat thread, selected passage) and display a compact, non-blocking notice naming only the missing source (e.g., *"Lecture recording unavailable on this device — notebook, chat, and passage restored"*).
4. **Edge cases**:
   - **Deleted notebook or section**: If `sectionId` was deleted, fall back to the notebook's first live section and inform the user; if `notebookId` was deleted, keep the user in Library with a clear message.
   - **Clock skew**: Use HLC / `at` with sanity clamping so a slightly skewed device clock doesn't hide a fresh handoff.

### Step-by-Step Implementation Plan

1. **Session snapshot module (`src/lib/study-session.ts`)**:
   - Implement `publishStudySession`, `latestRemoteSession`, and `resolveSessionRestore(snapshot, localStore)` returning per-component restore actions plus a `missing[]` list.
2. **Web & iOS publishers (`src/components/NotebookEditor.tsx`, `src/components/SidePanel.tsx`, `ios/PadSync/Notebook/ReadingPosition.swift`)**:
   - Publish `session-<device>` whenever notebook position, active chat thread, lecture timestamp, or selected passage changes.
3. **Resume UI (`src/components/Library.tsx`, `src/components/NotebookEditor.tsx`, `src/components/SidePanel.tsx`)**:
   - Show the **Resume from `<device>`** control and apply the coordinated restore with partial-restore notices for any missing source.
4. **Two-device & unit tests (`tests/study-session.test.ts`, `scripts/two-device/`)**:
   - Unit test full restore and missing-source partial restore.
   - Two-device Playwright test against `npm run serve:devices`: Device A opens a notebook section, sets lecture timestamp, opens a chat thread, and selects a passage; Device B resumes and verifies all 4 restore; repeat with an unavailable lecture/PDF source and verify the rest of the session restores cleanly.

### Acceptance & Verification Plan

- **CSV criteria**: *"Switch devices mid-session, resume all available context and verify a missing source is handled without losing the rest of the session."*
- **Automated checks**:
  - `npx vitest run tests/study-session.test.ts`
  - Two-device check against a local Worker (`npm run serve:devices`) proving signed-in Device A → Device B handoff for both complete and missing-source sessions.

---

## FT-032 · Queue Ask AI requests while offline

**After issue fixes · Offline study** — Environment & input: Offline iPad or phone and an authorized Mac bridge | Related issues: None listed.

### User & System Goal

Allow a learner on an offline iPad or phone to submit an Ask AI request (question + selected passage/lasso crop/section context) locally. Even if they navigate away to another section and reconnect multiple times, the queued request is delivered to the Mac bridge **exactly once** and the resulting answer is attached to its **original section and thread**.

### Codebase Integration Points

- **Web Ask AI & chat**: [`src/lib/ask-bundle.ts`](../../src/lib/ask-bundle.ts), [`src/lib/context.ts`](../../src/lib/context.ts), [`src/lib/chat-api.ts`](../../src/lib/chat-api.ts), [`src/components/chat/useChat.ts`](../../src/components/chat/useChat.ts), [`src/lib/db.ts`](../../src/lib/db.ts) (`db.meta` for durable offline queue).
- **iOS Ask AI**: [`ios/PadSync/Chat/ChatClient.swift`](../../ios/PadSync/Chat/ChatClient.swift), [`ios/PadSync/Chat/AskBundle.swift`](../../ios/PadSync/Chat/AskBundle.swift), [`ios/PadSync/Store/AppDatabase.swift`](../../ios/PadSync/Store/AppDatabase.swift), [`ios/PadSync/Sync/SyncEngine.swift`](../../ios/PadSync/Sync/SyncEngine.swift).
- **Worker chat turns endpoint**: [`worker/src/api/chat.ts`](../../worker/src/api/chat.ts) (`POST /api/chat/threads/:id/turns` and `POST /api/chat/threads`) — currently creates a fresh `jobId = newId()` on every POST without deduplication!

### Architecture, Data Model & Edge Cases

1. **Server-side idempotency key (`worker/src/api/chat.ts`)**:
   - Add an optional `clientRequestId: string` (UUID/nanoid, max 80 chars) to `POST /api/chat/threads/:id/turns` (and `POST /api/chat/threads`).
   - Store `client_request_id` (unique per thread/room or indexed in `jobs` / `chat_threads` via a safe schema migration in `worker/src/api/migrate.ts`).
   - If a retry arrives with the same `clientRequestId` (e.g., because the first response dropped mid-reconnect or the client reconnected twice), return the **existing** `Turn` / `Thread` with HTTP `200` instead of enqueueing a second job!
2. **Durable local outbox (Web Dexie + iOS SQLite)**:
   - When submitting an Ask AI turn while offline (or on network failure before server ack), persist a `QueuedAskRequest` locally:
     ```ts
     export interface QueuedAskRequest {
       clientRequestId: string; // idempotency key
       notebookId: string;
       sectionId: string; // pinned original destination!
       threadId: string | null; // null if new thread needs creation
       threadClientId?: string; // idempotency key for thread creation
       question: string;
       files: BundleFile[]; // frozen snapshot of selected text/crop/section at ask time
       context: ChatContextSummary;
       createdAt: number;
       status: "queued" | "sending" | "sent" | "failed";
       error?: string;
     }
     ```
   - Crucially, **freeze `sectionId`, `notebookId`, and `files` at capture time** so leaving the section or editing another page before reconnect never shifts where the answer attaches or what context the bridge receives.
3. **Reconnect drainer with single-flight lock**:
   - Trigger drain on `window` `"online"` event, sync socket reconnect, and app foreground (`SyncEngine.swift` `onWake` on iOS).
   - Guard drain with a single-flight mutex (and Web Lock on web) so simultaneous reconnect events cannot race; even if a network flap causes two POSTs, the Worker's `clientRequestId` guarantees **exactly one** job and one answer.
   - Once the turn is accepted (`200/201`) and returns `{ jobId, threadId }`, remove it from the local outbox (or mark `sent`) and link the returned turn to the pinned `sectionId` (and ping Mac chat handoff if applicable).
4. **UI visibility**:
   - Show a **Queued (offline)** bubble/badge in the originating section's chat thread so the learner sees their pending question immediately, can cancel it before delivery, and sees it transition to `Sending → Running → Done` upon reconnect.

### Step-by-Step Implementation Plan

1. **Worker idempotency (`worker/src/api/chat.ts`, `worker/src/api/migrate.ts`)**:
   - Add `client_request_id` column/index to `jobs` and `chat_threads`; deduplicate `POST /api/chat/threads` and `POST /api/chat/threads/:id/turns` by `clientRequestId`.
   - Add Worker API unit tests in `tests/worker-api-chat.test.ts` verifying repeated POSTs with the same `clientRequestId` return the same `jobId` and create exactly one turn.
2. **Web offline outbox (`src/lib/offline-ask.ts`, `src/lib/chat-api.ts`, `src/components/chat/useChat.ts`)**:
   - Persist `QueuedAskRequest` in `db.meta` (`ask-outbox:<clientRequestId>`), freeze bundle + `sectionId` on capture, and drain on reconnect.
3. **iOS offline outbox (`ios/PadSync/Chat/ChatClient.swift`, `ios/PadSync/Store/AppDatabase.swift`, `ios/PadSync/Sync/SyncEngine.swift`)**:
   - Add a `pending_ask` table in `AppDatabase` migration, enqueue failed/offline `ChatClient.ask` / `sendTurn` requests with `clientRequestId`, and drain on `SyncEngine` reconnect.
4. **Tests (`tests/offline-ask.test.ts`, `tests/worker-api-chat.test.ts`)**:
   - Queue a question offline on section A, navigate to section B, simulate **two** reconnect/drain cycles (including one simulated dropped-response retry), and assert exactly one job/turn exists in the Worker and the answer attaches to section A.

### Acceptance & Verification Plan

- **CSV criteria**: *"Queue a question, leave the section, reconnect twice and confirm exactly one answer appears at the original location."*
- **Automated checks**:
  - `npx vitest run tests/worker-api-chat.test.ts tests/offline-ask.test.ts` — proves Worker `clientRequestId` deduplication, pinned `sectionId` preservation after navigation, and exactly-once delivery across double reconnects.
  - Two-device / local Worker check with a mock or real bridge confirming the answer lands once on the original section.

---

## FT-033 · Send phone captures to the active notebook section

**After issue fixes · Device handoff** — Environment & input: Phone camera or microphone and signed-in receiving device | Related issues: None listed.

### User & System Goal

Let a learner capture a **whiteboard photo** or **voice note** on their iPhone and send it directly to the active notebook section (as seen on the iPad/Mac, or explicitly chosen on the phone), including when captured offline—guaranteeing that even if the iPad switches pages before the phone reconnects, the captured item lands **exactly once** in the **originally chosen section**.

### Codebase Integration Points

- **Active section discovery**: `PresenceData` rows (`kind: "presence"`, `deviceKind: "ipad" | "desktop"`) in [`src/lib/types.ts`](../../src/lib/types.ts) report the receiving device's current `{ notebookId, sectionId, offsetY, at }`.
- **Page image placement**: [`src/lib/page-images.ts`](../../src/lib/page-images.ts) (`encodeImage`, `placeImage`, `MAX_IMAGE_PX`, `MAX_IMAGE_SRC`) and `ImageEntity` (`kind: "image"`, `notebookId`, `parentId: sectionId`).
- **Voice capture & transcription**: [`src/components/PromptRecorder.tsx`](../../src/components/PromptRecorder.tsx) (MediaRecorder audio capture) and [`bridge/speech.ts`](../../bridge/speech.ts) / [`bridge/transcribe.py`](../../bridge/transcribe.py) (or audio attachment + transcript `TextBoxEntity`).
- **Offline sync**: `putEntities` in [`src/lib/store.ts`](../../src/lib/store.ts) and `AppDatabase.save` + `SyncEngine.swift` on iOS.

### Architecture, Data Model & Edge Cases

1. **Pinning the target section at capture time**:
   - When the phone opens its **Quick Capture** UI (accessible from Library / PhoneCards menu / iOS shortcut), resolve the default destination from the newest remote `presence` row (`notebookId`, `sectionId`, plus human-readable notebook + section title), while letting the user override the target notebook/section if desired.
   - **Critical invariant**: Lock `(targetNotebookId, targetSectionId)` **when the capture is created**, NOT when the phone reconnects. If the iPad later navigates to another page while the phone is offline, the capture still targets the originally pinned `targetSectionId`.
2. **Deterministic entity IDs for exactly-once delivery**:
   - **Whiteboard photo**: Encode via `encodeImage(blob)` ([`src/lib/page-images.ts`](../../src/lib/page-images.ts)) to stay within `MAX_IMAGE_SRC`, compute non-overlapping placement coordinates in the pinned section, and write a single `ImageEntity` with a **deterministic capture ID** (e.g., `capture-img-<clientCaptureId>`) directly to the local store (`db.entities` / GRDB `AppDatabase`, `dirty = 1`).
   - **Voice note**: Store a `TextBoxEntity` (or dedicated audio/note entity/block with deterministic ID `capture-voice-<clientCaptureId>`) attached to `parentId = targetSectionId`, carrying the local audio blob in the offline outbox until uploaded/transcribed (showing `"Voice note captured — transcribing on reconnect…"`), then updating the **same** entity ID once transcription completes (or attaching the audio link).
   - Because sync uses HLC + primary-key upsert (`insert ... on conflict (id) do update` in [`worker/src/core.ts`](../../worker/src/core.ts)), retrying sync across multiple reconnects can **never** create a duplicate image or voice note.
3. **Edge cases**:
   - **Target section deleted before reconnect**: If `targetSectionId` was soft-deleted while the phone was offline, detect it on the receiving device (or during sync) and surface a recoverable toast/tray item rather than silently stranding the capture.
   - **Large camera photos (12MP HEIC/JPEG)**: Downscale and compress on-device (`MAX_IMAGE_PX = 2400`, `MAX_IMAGE_SRC = 1_100_000`) before persisting to SQLite/IndexedDB so sync payload limits (`worker/src/core.ts`) are never exceeded.
   - **Camera / microphone permission denied**: Show a clear, recoverable prompt directing to Settings (aligning with `FT-009`).

### Step-by-Step Implementation Plan

1. **Capture target resolver & capture queue (`src/lib/phone-capture.ts`)**:
   - Implement `resolveActiveSectionTarget()` reading remote `presence` rows (`ipad` / `desktop`), `createPhotoCapture(blob, target)` producing a deterministic `ImageEntity`, and `createVoiceCapture(audioBlob, target)` creating a deterministic `TextBoxEntity` + outbox transcription job.
2. **Phone capture UI (`src/components/PhoneCapture.tsx`, wired into `src/components/Library.tsx` & `src/components/cards/PhoneCards.tsx`)**:
   - Show the pinned destination banner (`"Sending to: <Notebook> · <Section>"` with a picker to change it), Camera/Photo input (`accept="image/*" capture="environment"`), and Voice note recorder (reusing `PromptRecorder`).
   - Display pending offline captures and their delivery status.
3. **Two-device & unit tests (`tests/phone-capture.test.ts`, `scripts/two-device/`)**:
   - Unit test target pinning, image downscaling within `MAX_IMAGE_SRC`, deterministic entity IDs, and idempotent re-delivery.
   - Two-device check against `npm run serve:devices`: iPad opens Section 1; Phone resolves Section 1, goes offline, captures a whiteboard image + voice note; iPad switches to Section 2; Phone reconnects; assert exactly one capture lands in Section 1 on iPad and zero appear in Section 2.

### Acceptance & Verification Plan

- **CSV criteria**: *"Capture offline, switch pages on iPad and reconnect. Verify the item lands once in the originally chosen section."*
- **Automated checks**:
  - `npx vitest run tests/phone-capture.test.ts`
  - Two-device script against `npm run serve:devices` verifying offline phone capture + iPad page switch + reconnect → exactly one entity in the original section on both devices.

---

## Step-Wide Verification Gate

Run all of the following before marking Step 39 done:

```bash
npm run typecheck
npm test
npm run build
# In a separate terminal: npm run serve:devices
npm run check:devices
```

For iOS changes, run `xcodebuild test` on the `PadSync` scheme and verify offline Ask AI queue + phone capture on simulator/device.

## Handoff

Verification run (2026-12-05): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (172 files, 1,575 tests, 1 skipped); `npm run build` ✓; `npm run check:ios-renderer` ✓; `npm run serve:devices` + `npm run check:devices` ✓ (49 checks, now including `resume.mjs` and `capture.mjs`); `xcodegen` + `xcodebuild test` ✓ (213 tests in 61 suites).

- [x] FT-021 — Done for the web; the iPad app is resumable through the place it already reports. `src/lib/study-session.ts`: a synced `session-<device>` presence row (`deviceKind: "session"`) with notebook, section, offset, the chat open beside it, the lecture and time played in the last half hour, and the lasso selection, written at most every 2 s (and on page hide) from `NotebookEditor` as the position is saved or the selection changes; `latestRemoteSession` (another device's session within 12 h, or an iPad app's presence row with the chat it pinged); `resolveSessionRestore` (restores each part that's there: a deleted page opens at the first page, a deleted notebook stays in the Library, a chat or lecture this device can't reach is dropped) and `restoreNotice`. UI: **Continue where you were on your iPad / Mac** in the Library (`src/components/ResumeBanner.tsx`), which opens the notebook at that place; the chat (`useChat`), the lecture at its time (`SidePanel` → `LecturePanel`) and the selection come back, and a notice names what didn't. `tests/study-session.test.ts` 5 ✓; `scripts/two-device/resume.mjs` ✓ (the Mac resumes the iPad's page 6; with an unreachable lecture and a deleted chat the page still opens and the notice names both). Limits: the native iPad app doesn't write session rows, so from it only the notebook, page, offset and the chat it last asked in come over (not a lecture or selection); a restored lecture opens playing at its time rather than paused.
- [x] FT-032 — Done (web and iPad). Worker: `clientRequestId` on `POST /api/chat/threads` and `/turns`; the thread's or job's id is derived from it (`requestId` in `worker/src/api/chat.ts`, no schema change), so a repeat returns what the first made. `tests/worker-api-chat.test.ts` ✓ (same thread and turn on repeats, a new key is a new turn, per-thread scope, bad keys refused). Web: `src/lib/offline-ask.ts` — a turn that can't reach the server (offline, or the connection failing on send) is kept in `db.meta` frozen as asked (question, context files, section, chat) with the request key the first attempt already carried, shown in the chat as **Queued (offline)** with Cancel (`src/components/chat/QueuedAsks.tsx`), and drained on `online`, page show and mount with one drain at a time (Web Locks across tabs); attachments that need uploading can't wait and say so. `tests/offline-ask.test.ts` 2 ✓ (queued on section A; offline drain sends nothing; a reply lost after the server took it; two drains at once; one turn, in section A's context; a refused one kept as failed with its reason; cancel). iPad: `ios/PadSync/Chat/AskOutbox.swift` (in the store's `meta` table), used by `PromptSender.send` when finding the chat or sending the turn fails for the connection, drained when sync wakes online or in the foreground; `AskOutboxTests` 2 ✓ (offline, a lost reply, two more drains: one turn, one chat; a refused one kept with its reason).
- [x] FT-033 — Done for the web (phone browser). `src/lib/phone-capture.ts`: the target is the page the iPad or Mac is on (`resolveActiveSectionTarget`) or one picked, fixed when the capture is made; a photo is downscaled to fit sync and placed below what's on the page as `capture-img-<id>`, a voice note becomes a note `capture-voice-<id>` with its recording (`TextBoxData.audio`, played in the note on the web), both written locally at once, so sync delivers them once whenever the phone reconnects. UI: **Capture** in the Library on a phone-width screen (`src/components/PhoneCapture.tsx`: "Sending to …", Change, Take a photo, Record a voice note, how many wait to send). `tests/phone-capture.test.ts` 4 ✓; `scripts/two-device/capture.mjs` ✓ (iPhone offline makes a photo and a voice note for the iPad's page 2; the iPad turns to page 4; back online, exactly one of each lands on page 2, none on page 4, still two after more syncs). Limits: not offered inside the native iPhone app's web screens; the native editor shows a voice note's text but not its player, and editing that note natively may drop the recording; voice notes aren't transcribed.

[Previous step](38-course-revisions-and-annotation-migration.md) · [Next step](40-writable-problem-sheets-and-weekly-references.md)
