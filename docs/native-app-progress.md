# Native app: progress

Tracks the work orders of docs/native-app-plan.md as they land on the `native-app` branch. Each
entry: what landed, how it was checked, what's left. Device-only checks (physical iPad/iPhone,
Pencil, camera) are listed at the end as pending for the owner.

Checks on every slice: `swift test` in `ios/Packages/PadModel` (golden fixtures against the
TypeScript) and `ios/Packages/PadData` (store and sync), the app's unit and UI tests on the iPad
and iPhone simulators, the web suite (`npx vitest run`), `npx tsc`, `npm run check:golden`,
`check:ported`, `check:ios-renderer`.

## State by step

| Step | State | Notes |
| --- | --- | --- |
| 0.3 Golden fixtures | done | `tests/golden/*.golden.ts` → `ios/Packages/PadModel/Tests/PadModelTests/Golden` (FSRS, library, cards, Today, EPUB, exam, remote, chat, bundle, citations) |
| 0.6 Contract corpus | done (stamps, last-writer-wins, row budget) | `Golden/contract.json` from the web; read by the Worker (`tests/contract-corpus.test.ts`) and the iOS store (`ContractCorpusTests`). Sync-protocol scenarios (partial batches, snapshots, generation reset) stay in the three-store harness |
| 0.7 Compatibility manifests | done | `docs/native-app-compat.md`; `ios/Packages/PORTED.json` + `npm run check:ported` |
| 0.8 / 0.9 spikes | **owner** | Need physical devices and measurements; 0.9 decides D1, D3, D4 (see Phase 4) |
| 1.1 Packages | done | `PadModel`: pure logic, plus `HLC`, `Entity` and `PadEvent` as plain values. `PadData` (GRDB): the store, migrations v1–v6 and file name unchanged, queries, page history, `SyncEngine`, `SyncSocket`, `PDFFiles` (paths, staging, checked download). The app injects `HTTPTransport` and the socket ticket; `StoreFaults` replaces the app's `TestFaults`; `LegacyMigration` (WebKit) and PDF rendering stay in the app. `swift test` in `ios/Packages/PadData` (62 tests, CI too) includes opening a store written by the pre-package build (`Fixtures/store-v6.sqlite`) |
| 1.3 Session/store epoch | done | `SyncEngine.epoch`: a reply, snapshot or socket rows from before a sign-out, a new sign-in or a store replacement is dropped before it applies (`SyncEpochTests`). Signed out, no round is scheduled or run until `signedIn()` (FT-003 caught a local edit still sent on the web view's leftover cookie) |
| 1.4 iPhone device kind | done | `device.phone` in all three runtimes |
| 1.6 Legacy migration | done | `LegacyMigration.swift`, reader tested on real WebKit IndexedDB |
| 2.1–2.3 Native sign-in | done | PKCE, revocable native sessions; the Mac lists and signs out devices |
| 3.1/3.2 Bundle builders | done | `AskBundle.swift` ports `context.ts`, `blocks.ts`, `section-span.ts`, `reading.ts`, `hints.ts`, `study-file.ts`, `htmlText`; JS-exact JSON sizes (`JSJSON.swift`) |
| 3.3 FSRS-7 | done | Matches ts-fsrs 6.0.0 to the ms |
| 3.5 Remote | done | `Remote.swift`; iPhone drives, iPad displays |
| 3.6 Today | done | `Today.swift` |
| 3.7 Library logic | done | `Library.swift`, collation goldens |
| 3.8b EPUB | done | `Epub.swift`, `Zip.swift`, `MathML.swift` |
| 3.12 / 7.4 Exam policy, timed papers | done | `Exam.swift`; every answer surface asks it |
| 4.0 Reveals keep geometry | done | Web: cards over the page; closed layouts unchanged, so annotated pages need no new revision |
| 4.1–4.7, 4.9 Page renderer | **waits on 0.9 / D1** | Printed content still uses `BlockRenderer` (offscreen WKWebView). The plan makes the choice between native layout and Mac-made artifacts after measuring both on devices |
| 4.8 Compositor | done (today's renderer) | Renders composite `BlockRenderer` output with native ink, as the plan allows until 4.3 |
| 5.x Shell, routes | done | iPad sidebar, iPhone tabs, one route for every way in |
| 6.1–6.7 Library, books, import, courses, Today, Recently deleted | done | Worker keeps deleted notebooks' PDFs 30 days |
| 7.2a Material | done | `MaterialSheet.swift` |
| 7.2b Questions only | done | Runs fold into bars on the canvas |
| 7.3 Citations | done | `Citations.swift` + `CitationViewer` (PDF region, recording over the bridge, notebook page) |
| 7.5 Problem sheets | done (except "Work on it on its sheet") | Attempt gate, exam policy, earlier correction, delayed-check record. The sheet link sits inside HTML pages, so it waits on 7.1 |
| 7.1 Interactive printed content | **waits on Phase 4** | |
| 7.6, 7.7, 7.9, 7.10 | done | Reading, dialogue, hint scope, Continue from another device |
| 7.8 Captures land where chosen | done | Voice notes play on the page |
| 7.11 Paper | done | `PaperSheet.swift` |
| 8.1 Bundles in Swift | done | Prompts no longer call the web renderer |
| 8.2 Reply viewer | done | `ChatTurns.swift` (merge, cursor, hint ladder) + `ReplyViewer.swift` |
| 8.6 Job collectors | done | `JobCollector.swift` |
| 9.1–9.3, 9.6, 9.7 Cards | done | iPhone review/approve by gesture; iPad browse/edit |
| 9.4 Remote | done | |
| 9.5 Reminders | done | Opt-in, generic text, Review now / Remind me later, background refresh |
| 10.x iPhone shell, capture, shortcuts | done | Camera and voice capture, App Shortcuts, Control Center button |
| 11.x Settings | done | Writing, gestures, lasso, prompts, appearance, cards, reminders, restore, diagnostics |
| 12.x Removal of web code | **after 13** | The previous web screens stay behind Settings → Advanced until the release is signed off on devices; `ios/renderer` and `BlockRenderer` stay until Phase 4 |
| 12.4 Docs | done for the current state | `docs/developer/06-ios.md` describes the native app |
| 13.x Release | **owner** | Physical-device matrix, performance against 0.2, accessibility pass |

## Pending for the owner (needs hardware or a decision)

- **0.8 platform spike**: install on a physical iPad and iPhone with the free team; confirm App
  Groups provision (the share extension and widget use them, nothing essential depends on them).
- **0.9 renderer spike**: measure native layout (TextKit 2 + SwiftMath) and Mac-made artifacts
  against the smoothness budgets at every zoom; sign D1, D3, D4. Phase 4 (and with it 7.1 and the
  removal of `ios/renderer`) starts from that decision.
- **Physical checks**: Pencil and palm handling with the new overlays (solution, material, reply
  pill, voice-note player); camera and microphone capture with real permissions; the iPhone's card
  gestures and haptics; reminders' actions on the Lock Screen and a background refresh after
  reviewing on the Mac; signing in with GitHub through the system sheet; a 7-day re-sign.
- **Release (Phase 13)**: then Phase 12 removes `WebScreen`, `StoreBridge` and the fallback switch.
- **Sync protocol: a restore that keeps the room's generation** (FT-003 scenario 3, on the web
  and native clients alike). A room put back from a copy of its files keeps its generation, and
  the Worker resets a client only when `since > head` or the generation differs
  (`worker/src/core.ts`). The first device to sync after the restore re-sends its rows and moves
  the head past the other's stale cursor; that device is then never reset and misses the rows
  between the restored head and its old cursor. Fixing it changes the contract all three runtimes
  share (for example: the room takes a new generation whenever it starts on state older than the
  newest head it has handed out, or replies carry a check of the row at the client's cursor), so
  it is a decision, not a port. The Worker's own destructive restore already takes a new
  generation and is unaffected.
- **Merge and deploy**: the branch carries Worker changes (native sessions, `device.phone`, 30-day
  PDF retention) and web changes (reveals, the shared card allowance); deploy Worker first.
