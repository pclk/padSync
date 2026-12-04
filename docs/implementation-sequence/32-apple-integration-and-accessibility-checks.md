# 32 · Apple integration and accessibility checks

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 32 validates padSync's **OS-level Apple platform integrations** (Share Sheet extension, WidgetKit recent-notebooks widget, local `UserNotifications` card reminders, and microphone permissions/voice retell) alongside **end-to-end accessibility and study workflow usability** (VoiceOver, keyboard navigation, and the iPhone card remote).

These three features are grouped together because they all cross system permission or OS extension boundaries where automated scripts must seed state and inspect durable outputs while a human operator drives real system surfaces (Files Share Sheet, Home Screen Widget, iOS permission prompts, physical microphone, and VoiceOver):
- **FT-008** tests the Share Sheet -> App Group inbox -> Library PDF import pipeline, recent-notebook widget deep-linking, and card reminder scheduling/clearing across denied and granted notification permissions.
- **FT-009** tests microphone permission transitions, interrupted voice recording, and voice retell playback + reading-context attachment accuracy.
- **FT-013** exercises the complete study loop (import lesson -> write & erase -> Ask AI about a passage -> review cards) with automated label/focus checks plus structured human VoiceOver, keyboard, and phone-remote review.

**Builds directly upon:**
- [10 · Settings backup and shared defaults](10-settings-backup-and-shared-defaults.md) (`PS-074`) — aligning web and native `r-retell` built-in prompt context (`"section"`).
- [14 · PDF share inbox delivery](14-pdf-share-inbox-delivery.md) (`PS-001`, `PS-008`, `PS-063`, `PS-064`) — per-file inbox acknowledgment, off-main-actor inbox streaming, routing to Library from Settings/Cards, and collision-free filenames in `ShareViewController.swift`.
- [26 · Cards and study correctness](26-cards-and-study-correctness.md) (`PS-004`, `PS-005`) — clearing reminders & badge when the last card is deleted, and respecting the configured `useCardsPerDay` limit in `CardReminders.swift`.
- [28 · Library and notebook navigation](28-library-and-notebook-navigation.md) (`PS-108`, `PS-109`) — accessible navigation targets and preserved library state.

**Unlocks downstream steps:** Ensures system extensions, audio capture, and accessibility fundamentals are solid before building offline course downloads (`FT-015`, `FT-042`), phone-capture handoff (`FT-033`), and daily study workflows (`FT-040`).

## Existing Foundations & Key Files

- [ios/PadSyncShare/ShareViewController.swift](../../ios/PadSyncShare/ShareViewController.swift) — Share extension copying shared PDFs into `AppGroup.inbox`
- [ios/Shared/AppGroup.swift](../../ios/Shared/AppGroup.swift) — `AppGroup.inbox`, `AppGroup.recentFile`, `RecentNotebook` (`padsync://notebook/<id>`)
- [ios/PadSyncWidget/RecentNotebooksWidget.swift](../../ios/PadSyncWidget/RecentNotebooksWidget.swift) — `RecentNotebooksWidget`, `RecentProvider`, `RecentNotebooksView`
- [ios/PadSync/Cards/CardReminders.swift](../../ios/PadSync/Cards/CardReminders.swift) — `CardReminders.schedule()`, `plan()`, `waiting()`, `UNUserNotificationCenter` requests & badge
- [ios/PadSync/PadSyncApp.swift](../../ios/PadSync/PadSyncApp.swift) — `AppModel.checkInbox()`, `publishRecent()`, `NotificationRouter`, `webRoute`, `openNotebook`
- [ios/PadSync/Web/StoreBridge.swift](../../ios/PadSync/Web/StoreBridge.swift) — `Inbox` native-to-web bridge
- [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) — native `ChatPrompt.reading` (`r-retell`)
- [ios/PadSyncTests/CardRemindersTests.swift](../../ios/PadSyncTests/CardRemindersTests.swift) and [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift) — existing native reminder & bridge tests
- [src/components/Library.tsx](../../src/components/Library.tsx) and [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) — web inbox listener and PDF import pipeline
- [src/components/PromptRecorder.tsx](../../src/components/PromptRecorder.tsx) and [src/components/chat/useVoice.ts](../../src/components/chat/useVoice.ts) — voice prompt recording, `MIN_HOLD_MS`, `voiceFile()`, mic error handling
- [src/lib/reading.ts](../../src/lib/reading.ts) — `READING_PROMPTS` (`r-retell` with `context: "section"`), `readingContext()`
- [src/lib/voice.ts](../../src/lib/voice.ts) — speech fetch & audio playback
- [src/components/cards/CardRemote.tsx](../../src/components/cards/CardRemote.tsx), [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx), [src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx) — card review & phone remote
- [scripts/two-device/cards.mjs](../../scripts/two-device/cards.mjs) and [scripts/two-device/cards-phone.mjs](../../scripts/two-device/cards-phone.mjs) — existing card & phone-remote device checks

---

## FT-008 · Share sheet, widget and reminders acceptance suite

**After issue fixes · Apple integrations** — Environment & input: Device operator handles real system surfaces. Scripts seed data and inspect the inbox, notebooks, routes and pending reminders. | Related issues: PS-001, PS-004, PS-005, PS-063, PS-064

### User & System Goal
Verify the complete Apple OS integration surface end-to-end: sharing multiple PDFs from Files while padSync is parked on Settings or Cards, deep-linking from the Recent Notebooks widget, and scheduling/tapping/clearing card reminders across both denied and granted notification permission states.

### Codebase Integration Points
- **Inspection & seeding script**: Add a companion script `scripts/apple-integrations.mjs` + `#if DEBUG` inspection endpoints on `TestControlServer` (from Step 30) that can:
  - Seed test PDFs into a known Files/Documents location or directly into `AppGroup.inbox` (for deterministic simulator testing of `PS-001`, `PS-063`, `PS-064`).
  - Inspect `AppGroup.inbox` contents, `AppGroup.recentFile` (`recent.json`), SQLite `notebook` rows, current active route (`openNotebook?.id` or `webRoute?.path`), and `UNUserNotificationCenter.current().pendingNotificationRequests()` + current app badge count + authorization status.
- **Native unit & integration tests**: Extend [ios/PadSyncTests/CardRemindersTests.swift](../../ios/PadSyncTests/CardRemindersTests.swift) and [ios/PadSyncTests/StoreBridgeTests.swift](../../ios/PadSyncTests/StoreBridgeTests.swift) to cover:
  - Multi-PDF same-filename staging without collision (`PS-064`).
  - Partial import failure leaving the failed PDF in `AppGroup.inbox` while acknowledging the succeeded PDF (`PS-001`).
  - Inbox wake routing to `/` (Library) when the web view is currently on `/settings` or `/cards` (`PS-063`).
  - `CardReminders.schedule()` under denied permission (no crash, no stale badge), granted permission with configured `newPerDay` limit (`PS-005`), and deleting the final card clearing all `padsync.cards.*` pending requests and resetting badge to `0` (`PS-004`).

### Architecture, Data Model & Edge Cases
- **Multi-PDF share from non-library routes**:
  - Park app on `/settings` (run 1) and `/cards` (run 2).
  - Share 2 valid PDFs (including identical filenames) plus 1 corrupt/unreadable PDF from Files via `ShareViewController`.
  - Foreground padSync -> verify automatic route to Library -> verify **exactly 1 notebook** is created per valid PDF -> verify the failed PDF stays recoverable in `AppGroup.inbox` with a visible error rather than being silently deleted.
- **Widget deep-link**:
  - Verify `AppModel.publishRecent()` updates `recent.json` and reloads `RecentNotebooks` timeline.
  - Tap a widget entry (`padsync://notebook/<id>`) from Home Screen (both cold launch and warm foreground) -> verify the exact notebook opens in `NotebookScreen`.
  - Also test tapping a stale widget entry for a deleted notebook -> verify graceful deletion notice (`PS-060`).
- **Notifications (denied vs granted)**:
  - **Denied**: Deny iOS notification permission -> seed due cards -> background app -> verify no crash, graceful fallback in UI, and zero pending requests.
  - **Granted**: Grant notification permission -> seed due + unseen cards -> background app -> inspect pending `padsync.cards.*` requests and badge count -> tap a delivered notification (`userInfo["path"] == "/cards"`) -> verify app navigates to `/cards` -> delete the last card -> background app -> inspect pending requests (`=== 0`) and badge (`=== 0`).

### Step-by-Step Implementation Plan
1. Extend `TestControlServer` (`#if DEBUG`) with `/apple-state` returning `{ inboxFiles, recentNotebooks, activeRoute, notificationAuthStatus, pendingReminders, badgeCount }`.
2. Expand `ios/PadSyncTests/CardRemindersTests.swift` and `ios/PadSyncTests/StoreBridgeTests.swift` to automate all deterministic state transitions.
3. Create `scripts/apple-integrations.mjs` with `seed`, `inspect`, and `verify` subcommands plus a step-by-step operator checklist printed to the terminal for the real Files Share Sheet, Home Screen Widget, and iOS notification banner taps.
4. Run the automated simulator suite and walk through the physical-device operator checklist, recording every assertion and observation in Handoff.

### Acceptance & Verification Plan
- **Automated**: `xcodebuild ... -only-testing:PadSyncTests/CardRemindersTests -only-testing:PadSyncTests/StoreBridgeTests` passes.
- **Operator + script**:
  - `node scripts/apple-integrations.mjs inspect` confirms: 1 notebook per valid shared PDF, failed PDF remains in inbox, widget tap lands on target notebook, notification tap lands on `/cards`, and deleting the last card yields `pendingReminders: []` and `badgeCount: 0`.

---

## FT-009 · Microphone permissions and voice retell capture

**After issue fixes · Apple integrations** — Environment & input: Simulator or fixture for deterministic cases, physical microphone and a speaker for audio quality | Related issues: PS-074

### User & System Goal
Ensure voice retell capture (`r-retell`) handles microphone permission denial, grant, mid-recording interruption, and real spoken audio reliably across web and native clients, attaches the exact intended reading section context (fixing `PS-074`), and produces intelligible, playable audio that can be verified against a reference transcript.

### Codebase Integration Points
- **Web voice capture**: [src/components/PromptRecorder.tsx](../../src/components/PromptRecorder.tsx) and [src/components/chat/useVoice.ts](../../src/components/chat/useVoice.ts) (`getUserMedia`, `NotAllowedError` / `NotFoundError` handling, `MIN_HOLD_MS`, `voiceFile()`, cleanup on unmount/interruption).
- **Reading prompt parity (`PS-074`)**: [src/lib/reading.ts](../../src/lib/reading.ts) (`READING_PROMPTS`, `r-retell` with `context: "section"`) and [ios/PadSync/Controls/DeviceSettings.swift](../../ios/PadSync/Controls/DeviceSettings.swift) (`ChatPrompt.reading` `r-retell`).
- **Native voice recorder**: `VoiceRecorder` referenced in [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) line 96 (`AVAudioRecorder` / `AVAudioSession` permission and interruption handling — inspect exact file in `ios/PadSync/` before editing).
- **Voice transcription & playback**: [tests/chat-voice.test.ts](../../tests/chat-voice.test.ts) and [src/lib/context.ts](../../src/lib/context.ts) (`VOICE_PATH_RE`).

### Architecture, Data Model & Edge Cases
- **Deterministic test matrix** (automated via Vitest + Playwright fake media stream + Swift Testing):
  1. **Permission denied**: Mock `getUserMedia` rejecting with `NotAllowedError` (web) and `AVAudioApplication.recordPermission == .denied` (native). Assert a clear, recoverable message is shown (linking/guiding to Settings, not silently failing or leaving a stuck `"recording"` state) and subsequent retry after granting succeeds.
  2. **Permission granted & short-tap guard**: Verify holding `< MIN_HOLD_MS` shows the short-recording guidance without sending an empty attachment; valid recording produces a non-empty audio `Blob`/file with valid MIME (`voiceFile()`).
  3. **Interrupted recording**: Simulate `MediaStreamTrack` `ended` / `AVAudioSession.interruptionNotification` (e.g., incoming call or app backgrounding) mid-recording -> assert recorder stops cleanly, releases the microphone indicator, and either offers to send/discard the partial capture or surfaces a clean recoverable error without corrupting state.
  4. **Reading context parity (`PS-074`)**: Trigger `r-retell` on the exact same book section in both web and native -> inspect the outgoing Ask AI / chat payload -> assert **both** attach `context: "section"` containing the intended passage text (and nothing past `reading.reached`).
- **Physical audio quality check**:
  - Speak a short, fixed 30–50 word reference passage into the physical iPad/Mac microphone using `r-retell`.
  - Play back the recorded attachment (`voice-message.m4a` / `.webm`) to verify no clipping, silence, or truncation.
  - Compare the transcript (via bridge speech transcription or manual check) against the reference passage and record the human **intelligibility verdict** (`pass`/`fail` + notes).

### Step-by-Step Implementation Plan
1. Inspect the native `VoiceRecorder` implementation in `ios/PadSync/` and verify `AVAudioSession.interruptionNotification` and denied-permission recovery paths.
2. Extend [tests/chat-voice.test.ts](../../tests/chat-voice.test.ts) (and add a Swift Testing suite `VoiceRetellTests.swift`) covering permission denied -> recovery, permission granted, interrupted recording, and `r-retell` section-context parity (`PS-074`).
3. Add a Playwright test (using `--use-fake-device-for-media-stream` and `--use-file-for-fake-audio-capture=<wav>` or mocked `MediaRecorder`) that verifies end-to-end attachment upload, playback, and section context in the outgoing turn.
4. Run the physical microphone + speaker reference-passage check on the target device and record the intelligibility verdict in Handoff.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/chat-voice.test.ts` passes.
  - `xcodebuild ... -only-testing:PadSyncTests/VoiceRetellTests` passes.
- **Physical device**:
  - Denied permission shows recoverable UI; after granting, spoken reference passage plays back cleanly, attaches the exact selected reading section, matches the reference transcript, and receives a recorded human intelligibility verdict.

---

## FT-013 · Accessibility and study workflow acceptance

**After issue fixes · Usability** — Environment & input: Automated label and focus checks plus human VoiceOver and usability review | Related issues: None listed

### User & System Goal
Validate that the complete core study workflow — **importing a lesson, writing and erasing, asking AI about a passage, and reviewing cards** — is accessible and genuinely pleasant to use with **VoiceOver**, **keyboard navigation**, and the **iPhone card remote**, and capture any repeatable accessibility or focus failure as a permanent regression fixture.

### Codebase Integration Points
- **Web study surfaces**:
  - Library & import: [src/components/Library.tsx](../../src/components/Library.tsx), [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx)
  - Notebook editor & toolbar: [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx), [src/components/Toolbar.tsx](../../src/components/Toolbar.tsx), [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx)
  - Chat & Ask AI: [src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx), [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx)
  - Cards & phone remote: [src/components/cards/CardsView.tsx](../../src/components/cards/CardsView.tsx), [src/components/cards/PhoneCards.tsx](../../src/components/cards/PhoneCards.tsx), [src/components/cards/CardRemote.tsx](../../src/components/cards/CardRemote.tsx)
- **Native study surfaces**:
  - [ios/PadSync/Notebook/NotebookScreen.swift](../../ios/PadSync/Notebook/NotebookScreen.swift), [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift), [ios/PadSync/Notebook/ReaderBar.swift](../../ios/PadSync/Notebook/ReaderBar.swift), [ios/PadSync/Controls/ToolCircles.swift](../../ios/PadSync/Controls/ToolCircles.swift) — `accessibilityLabel`, `accessibilityHint`, `accessibilityTraits`, `accessibilityElements` ordering.

### Architecture, Data Model & Edge Cases
- **Automated accessibility & keyboard suite (`scripts/two-device/a11y-workflow.mjs` + Vitest)**:
  - Walk through all 4 workflow stages in Playwright:
    1. Import a sample lesson in Library.
    2. Open notebook, switch tools via keyboard (`p`, `e`, etc.), draw & erase a stroke, open/close SidePanel.
    3. Trigger Ask AI on a passage, focus composer, submit, read reply.
    4. Navigate to `/cards`, reveal answer, grade via keyboard, switch to Browse and back, and test phone-remote handoff (`cards-phone.mjs`).
  - At every stage assert:
    - Every interactive control (`button`, `a`, `input`, `select`, `[role=button]`, `[role=dialog]`) has a non-empty accessible name (`aria-label`, `aria-labelledby`, or visible text).
    - Dialogs trap/restore focus cleanly on Escape and never leave focus behind an inert overlay (`PS-108` guest-banner occlusion check included).
    - Keyboard tab order follows visual reading order without focus traps.
    - Native UIKit/SwiftUI views in `NotebookViewController` / `ReaderBar` / `ToolCircles` expose non-empty `accessibilityLabel`s (verified in a Swift Testing check).
- **Structured human review & failure-fixture format**:
  - Create a lightweight report template (e.g., `docs/accessibility-review-checklist.md` or JSON artifact recorded in Handoff) capturing per-task `{ task, device, inputMethod ("voiceover" | "keyboard" | "pencil" | "phone-remote"), completed, focusOrderOk, spokenLabelsIssues, blockers, readabilityVerdict, writingFeelVerdict }`.
  - Any repeatable failure discovered during human VoiceOver or keyboard review MUST be saved as a regression fixture/test tagged with `{ device, inputMethod }`.

### Step-by-Step Implementation Plan
1. Audit interactive controls across Library, NotebookEditor/Toolbar, ChatPanel, CardsView, and native `ReaderBar`/`ToolCircles` for missing accessible labels, roles, or broken keyboard focus restoration; fix any gaps found.
2. Add `scripts/two-device/a11y-workflow.mjs` automating the 4-stage study workflow with accessible-name, dialog focus-trap/restore, and keyboard-navigation assertions.
3. Add a Swift Testing check verifying `accessibilityLabel` presence on key native notebook controls (`ReaderBar`, `ToolCircles`, `ContentsSheet`).
4. Run the human VoiceOver, keyboard, and phone-remote walkthrough on the target iPad/Mac/iPhone; convert any repeatable failure into a fixture and record all verdicts in Handoff.

### Acceptance & Verification Plan
- **Automated**:
  - `node scripts/two-device/a11y-workflow.mjs` passes against `npm run serve:devices`.
  - `node scripts/two-device/cards-phone.mjs` passes.
  - Native accessibility label tests pass in `xcodebuild test`.
- **Human review**:
  - All 4 workflow tasks completed with VoiceOver + keyboard (+ phone remote where available); task completion, focus order, spoken labels, blockers, readability verdict, and writing-feel verdict recorded in Handoff, with any repeatable failures saved as fixtures.

---

## Step-Wide Verification Gate

Before marking Step 32 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `cd ios && xcodegen && xcodebuild -project PadSync.xcodeproj -scheme PadSync -destination '<available iPad simulator>' CODE_SIGNING_ALLOWED=NO test`
4. `npm run build`, start `npm run serve:devices`, and run:
   - `node scripts/two-device/a11y-workflow.mjs`
   - `node scripts/two-device/cards-phone.mjs`
5. Complete and record the physical-device operator checks for `FT-008` (Files Share Sheet, Home Screen Widget, notifications), `FT-009` (physical microphone intelligibility), and `FT-013` (VoiceOver & usability verdicts) in Handoff.

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (155 files, 1,478 tests); `npm run check:ios-renderer` ✓; `xcodegen` + `xcodebuild test` ✓ (203 tests in 58 suites; the microphone granted to the test host on the simulator with `xcrun simctl privacy … grant microphone com.weiheng.padsync`); `npm run build` + `npm run serve:devices`: `node scripts/two-device/a11y-workflow.mjs` ✓ (16 checks), `node scripts/two-device/cards-phone.mjs` ✓; `node scripts/apple-integrations.mjs verify` ✓ (13 checks); `ft001-native-mac-harness.mjs` re-run on the ad-hoc signed build ✓. No device operator checks were run in this session.

Harness changes that made the app's web half and app group usable in the simulator: the harness builds the Debug app signed ad hoc (`CODE_SIGN_IDENTITY=-`; unsigned builds carry no entitlements, so the app group the Share inbox uses didn't exist); the web view limits itself to app-bound domains except against a local Worker (`WebScreen.swift`, Debug-only in effect: only Debug builds have a test base URL); and the iPad's fault proxy adds the session cookie to the web view's requests (WebKit dropped a cookie set for 127.0.0.1).

- [ ] FT-008 — Automated part done; **pending: the device operator checklist** (`node scripts/apple-integrations.mjs checklist`: the Files Share sheet, the Home Screen widget cold and warm, denied and granted notification prompts and a tapped reminder). Control server: `GET /apple-state` (inbox files, recent notebooks, active route, notification permission, pending `padsync.cards.*` reminders, badge, notebooks) and actions `openWeb`, `openURL`, `seedInbox`, `checkInbox`, `scheduleReminders`. `scripts/apple-integrations.mjs verify` on the simulator: from Settings and then from Cards, two same-named PDFs and a broken one shared → stored under distinct names (PS-064) → the app shows the Library (PS-063) → one notebook per valid PDF (4 in all), the broken ones stay in the inbox to retry (PS-001); a widget link opens its notebook, the closed notebook is listed for the widget, a link to a missing notebook doesn't crash it; without notification permission nothing is pending. **Fix**: with notifications denied (or turned off after reminders were queued) `CardReminders.schedule` returned early and left reminders that could never arrive pending; it now removes them (`ios/PadSync/Cards/CardReminders.swift`, test `deniedNotificationsScheduleNothingAndLeaveNothingOfOursPending`). PS-004/PS-005 reminder tests and PS-063/PS-064 inbox tests already existed and pass.
- [ ] FT-009 — Automated part done; **pending: the physical microphone + speaker reference-passage check and its intelligibility verdict** (protocol in `docs/accessibility-review-checklist.md`), and an end-to-end Playwright run with Chromium's fake audio device (not built). **Fixes**: on the web, a microphone track ending mid-recording (another app, a call, unplugged) left the recorder silently capturing nothing; it now stops, releases the microphone and says nothing was sent (`src/components/chat/useVoice.ts`). Natively, an audio session interruption (a call, Siri) during a voice prompt now stops the recording, releases the microphone and tells the user (`VoiceRecorder.onInterrupted` in `ios/PadSync/Controls/Prompts.swift`, wired in `NotebookViewController`). Tests: `tests/voice-capture.test.ts` 4 ✓ (denied then granted, no microphone, a too-short tap, the microphone taken away mid-recording); `VoiceRetellTests` 3 ✓ (retell sends the section with voice; an interruption with nothing recording does nothing; a real simulator recording interrupted stops and leaves nothing to send). PS-074 parity was already tested (`tests/reading.test.ts`, `DeviceSettingsStoreTests`).
- [ ] FT-013 — Automated part done; **pending: the human VoiceOver, keyboard and phone-remote walkthrough with its verdicts** (template and tasks in `docs/accessibility-review-checklist.md`). `scripts/two-device/a11y-workflow.mjs`: every visible control has an accessible name in the Library, the notebook, the notebook with the chat panel, the Import dialog and Cards; E/L/P switch tools; Tab moves through 10+ named notebook controls and never stops on an unnamed element; the chat composer takes focus; Import opens a dialog from the keyboard, focus moves into it, Escape closes it and focus returns to Import. `NativeAccessibilityTests` ✓: every visible control of the native editor (plain and reading notebooks) has a label. The automated audit found no unnamed controls to fix.

[Previous step](31-pencil-replay-and-hardware-profiling.md) · [Next step](33-staging-services-and-real-bridge-checks.md)
