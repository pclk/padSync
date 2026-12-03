# Implementation Sequence

This folder contains **46 sequential, self-contained engineering prompts** covering all **112 issues** in [project-issues.csv](../../project-issues.csv) (`PS-001`–`PS-112`) and all **46 features** in [features.csv](../../features.csv) (`FT-001`–`FT-046`).

Work strictly in numerical order, starting from the first step that still has an unchecked item in its **Handoff** section:

- **Steps 01–29**: Resolve the entire issue backlog (foundational testability and CI first, then high-severity data-loss/routing bugs, sync core, ink, PDF/storage, native rendering/observers, export/builds, pipeline/jobs, chat, cards, navigation, and docs).
- **Steps 30–44**: Implement the 42 approved features on top of the stabilized codebase (verification harnesses first, then recovery, offline/iPhone, citations, course revisions, continuity, problem sheets, practice/hints, diagnostics, exams, and study exports).
- **Steps 45–46**: Handle the 4 candidate features (`FT-043`–`FT-046`) individually **only after** explicit user approval.

---

## Execution Protocol for the Implementing AI

1. **Read repository rules first**:
   - Read [AGENTS.md](../../AGENTS.md) before touching any code.
   - **Next.js 16 rule**: Before editing any Next.js route, layout, config, or App Router code, read the relevant guide under `node_modules/next/dist/docs/`.
   - **Two-device rule**: Any change that crosses devices (sync, following, side panel keeping up with iPad, chat hand-off, synced settings, native↔web ink/cards) **must** be verified with two signed-in clients against a local Worker per [scripts/two-device/README.md](../../scripts/two-device/README.md) and `npm run check:devices`. Guest mode syncs nothing and cannot verify cross-device behavior.
2. **Treat CSV rows as authoritative**:
   - Open the step file and also read the assigned rows by ID in [project-issues.csv](../../project-issues.csv) or [features.csv](../../features.csv). If a CSV row was updated after a prompt was written, the CSV wins.
   - Line numbers and symbol names in each prompt are verified starting points; always inspect current callers, types, and existing tests before editing (earlier steps in this sequence may have shifted line numbers).
3. **Handle item statuses rigorously**:
   - **Confirmed issues**: Reproduce (or write a failing regression test first), fix the root cause (not just the symptom), and verify all edge cases and callers. If already fixed by an earlier step, prove it with the specified regression check and record that evidence.
   - **Risk items**: Reproduce the behavior or profile the path first, confirm whether the failure mode is reachable and what its real impact is, then fix or record a concrete product/engineering decision if intended behavior is ambiguous.
   - **Candidate features (Steps 45–46)**: Check each item's decision in [features.csv](../../features.csv) or explicit user instructions. Implement only individually approved items; record unanswered items as `pending` and declined items as `declined`.
4. **Keep changes scoped and atomic**:
   - Complete one step file before starting the next.
   - Do not bundle unrelated refactors outside the step's scope.
   - When a step introduces a shared schema, sync wire field, or `EntityKind`, update all three runtimes in lockstep: Web ([src/lib/types.ts](../../src/lib/types.ts), [src/lib/db.ts](../../src/lib/db.ts), [src/lib/sync.ts](../../src/lib/sync.ts)), Worker ([worker/src/core.ts](../../worker/src/core.ts)), and iOS ([ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift), [ios/PadSync/Store/AppDatabase.swift](../../ios/PadSync/Store/AppDatabase.swift), [ios/PadSync/Sync/SyncEngine.swift](../../ios/PadSync/Sync/SyncEngine.swift)).
5. **Run the step's verification gate before checking off items**:
   - Run every command listed in the step's **Step-Wide Verification Gate** (plus targeted unit, Worker, iOS, or two-device tests for each item).
   - For performance or latency items, record **comparable fixtures, environment conditions, and before/after measurements** (never extrapolate from toy fixtures or unmeasured code changes).
6. **Record handoff thoroughly**:
   - Replace `- [ ] ID` with `- [x] ID` **only** after recording the outcome, changed file paths, exact test commands, and observed results directly beneath the checklist.
   - If a physical-device, staging-credential, or human-review check cannot be run in the current environment, record it explicitly as **pending** and leave the item's checkbox unchecked (`- [ ]`) so the next session knows what remains.

---

## Architecture & Command Cheat Sheet

| Subsystem | Key paths | Verification commands |
|---|---|---|
| **Web app (Next.js 16 + Dexie)** | [src/app](../../src/app), [src/components](../../src/components), [src/ink](../../src/ink), [src/lib](../../src/lib), [tests](../../tests) | `npm test`, `npm run typecheck`, `npm run lint`, `npm run build` |
| **Pencil & ink regression suite** | [src/ink](../../src/ink), [tests/fixtures/pencil](../../tests/fixtures/pencil) | `npm run test:pencil` |
| **Cloudflare Worker + Durable Object** | [worker/src/index.ts](../../worker/src/index.ts), [worker/src/core.ts](../../worker/src/core.ts), [worker/src/api](../../worker/src/api) | `npx vitest run tests/sync-*.test.ts tests/worker-*.test.ts` and `tsc --noEmit -p worker` |
| **Mac Bridge & Course Pipeline** | [bridge/padsync-bridge.ts](../../bridge/padsync-bridge.ts), [bridge/pipeline.ts](../../bridge/pipeline.ts), [bridge/sources.ts](../../bridge/sources.ts) | `tsc --noEmit -p bridge` and `npx vitest run tests/*bridge* tests/*pipeline* tests/*sources*` |
| **Native iOS / iPadOS (Swift + GRDB + PencilKit)** | [ios/PadSync](../../ios/PadSync), [ios/PadSyncShare](../../ios/PadSyncShare), [ios/PadSyncWidget](../../ios/PadSyncWidget), [ios/PadSyncTests](../../ios/PadSyncTests), [ios/project.yml](../../ios/project.yml) | `xcodebuild test -project ios/PadSync.xcodeproj -scheme PadSync -destination 'platform=iOS Simulator,name=iPad Pro 13-inch (M4)' CODE_SIGNING_ALLOWED=NO` (adjust simulator name to an installed iPad simulator) |
| **iOS Embedded Renderer Bundle** | [ios/renderer/main.tsx](../../ios/renderer/main.tsx), [scripts/build-ios-renderer.mjs](../../scripts/build-ios-renderer.mjs) | `node scripts/build-ios-renderer.mjs` |
| **Two-Device Signed-In Harness** | [scripts/two-device/README.md](../../scripts/two-device/README.md), [scripts/two-device/devices.mjs](../../scripts/two-device/devices.mjs) | `npm run check:devices` (or `npm run serve:devices` for interactive runs) |

---

## Cross-Cutting Invariants to Protect

- **No silent data loss**: Never mutate in-memory UI state as "saved" or acknowledge an inbox/upload/sync item before durable storage (`db.entities`, GRDB `AppDatabase`, or Worker SQLite) commits.
- **Tombstones & HLC monotonicity**: Deletions propagate as tombstones (`deleted = 1`) with fresh HLC timestamps; never resurrect deleted rows or drop conflict winners during paginated sync.
- **Offline-first durability**: Local edits on Web (IndexedDB/Dexie) and iOS (GRDB SQLite) must survive app kill/relaunch and converge cleanly when connectivity returns.
- **Bounded memory & O(changed) hot paths**: Avoid unbounded `SELECT` materialization in Worker DOs, full-table `useLiveQuery` scans on every keystroke/grade, eager mounting of hundreds of notebook sections/cards, and uncapped bitmap allocations in iOS PDF/OCR paths.

---

## Queue

### Phase 1 · Issue Backlog (Steps 01–29 · `PS-001`–`PS-112`)

| Step | Prompt | Assigned IDs | Focus |
|---|---|---|---|
| 01 | [01 · Portable local device checks](01-portable-local-device-checks.md) | `PS-017`, `PS-020`, `PS-079`, `PS-080`, `PS-081` | Portable local Worker/Playwright harness, clean teardown, safe job/config cleanup |
| 02 | [02 · Worker install and CI coverage](02-worker-install-and-ci-coverage.md) | `PS-072`, `PS-082`, `PS-013` | Reproducible worker installs, `cf` docs, PR/iOS/device CI workflows |
| 03 | [03 · Native notebook identity and routing](03-native-notebook-identity-and-routing.md) | `PS-111`, `PS-112`, `PS-060`, `PS-061` | Wrong-notebook write fix, Library routing from Cards, remote deletion, orphan filtering |
| 04 | [04 · Native storage and editor save failures](04-native-storage-and-editor-save-failures.md) | `PS-051`, `PS-039`, `PS-049` | No silent in-memory fallback; atomic ink and textbox persistence recovery |
| 05 | [05 · Worker schema and routing tests](05-worker-schema-and-routing-tests.md) | `PS-073`, `PS-078`, `PS-092` | Migration tests, production routing/WS coverage, bounded startup housekeeping |
| 06 | [06 · Native and web sync test coverage](06-native-and-web-sync-test-coverage.md) | `PS-014` | End-to-end signed-in native simulator + web Chromium test via local Worker |
| 07 | [07 · Sync clocks and room recovery](07-sync-clocks-and-room-recovery.md) | `PS-011`, `PS-042`, `PS-040`, `PS-045` | HLC validation, multi-tab writer identity, room generation/rollback recovery, WS `head` |
| 08 | [08 · Sync payloads and pagination](08-sync-payloads-and-pagination.md) | `PS-003`, `PS-007`, `PS-038`, `PS-046`, `PS-093` | Bounded pull/snapshot batching, UTF-8 budgets, oversized-row isolation, conflict ack, text clean |
| 09 | [09 · Native sync lifecycle](09-native-sync-lifecycle.md) | `PS-041`, `PS-062`, `PS-089` | Sign-out socket teardown, background sync completion/expiry, off-main-actor serialization |
| 10 | [10 · Settings backup and shared defaults](10-settings-backup-and-shared-defaults.md) | `PS-023`, `PS-043`, `PS-044`, `PS-074`, `PS-075` | Retryable settings sync, per-key LWW merge, native flush durability, prompt/rail parity |
| 11 | [11 · Ink persistence and eraser convergence](11-ink-persistence-and-eraser-convergence.md) | `PS-024`, `PS-002`, `PS-052`, `PS-054` | Non-expiring failed-stroke retry, two-device eraser fix, provisional erase, PencilKit color/geometry |
| 12 | [12 · Lasso selection and undo](12-lasso-selection-and-undo.md) | `PS-050`, `PS-018`, `PS-095` | Entity-level native lasso commit/undo, O(N) remote activity merge, edge-driven loop hit-test |
| 13 | [13 · Ink rendering and live statistics](13-ink-rendering-and-live-statistics.md) | `PS-084`, `PS-096` | Conditional side-panel stats observer, time-sliced cold ink-tile path warming |
| 14 | [14 · PDF share inbox delivery](14-pdf-share-inbox-delivery.md) | `PS-001`, `PS-008`, `PS-063`, `PS-064` | Per-file inbox ack, off-main-actor inbox read, non-Library routing, collision-free share IDs |
| 15 | [15 · Offline notebook and PDF storage](15-offline-notebook-and-pdf-storage.md) | `PS-055`, `PS-056`, `PS-066` | Immediate native handoff for offline imports, chunked local PDF writes, atomic R2 sweep/complete |
| 16 | [16 · Native rendering and snapshot recovery](16-native-rendering-and-snapshot-recovery.md) | `PS-012`, `PS-053`, `PS-057`, `PS-058`, `PS-059` | SHA-256 renderer cache key, bounded PDF scale, render key stability, WebContent crash recovery, empty-page settle |
| 17 | [17 · Native observers and handwriting search](17-native-observers-and-handwriting-search.md) | `PS-016`, `PS-065`, `PS-088`, `PS-090`, `PS-091` | Notification token cleanup, live-section FTS join, lightweight notebook row observer, GRDB index, bounded OCR |
| 18 | [18 · Markdown and EPUB fidelity](18-markdown-and-epub-fidelity.md) | `PS-006`, `PS-015`, `PS-028`, `PS-029` | Inline code/math tokenization, mixed ordered/unordered lists, EPUB MathML, EPUB SVG fallback |
| 19 | [19 · Notebook export fidelity and memory](19-notebook-export-fidelity-and-memory.md) | `PS-025`, `PS-026`, `PS-027`, `PS-030` | HTML/chapter export parity, full textbox height capture, questions-only layout, streaming PDF memory |
| 20 | [20 · Renderer and offline asset builds](20-renderer-and-offline-asset-builds.md) | `PS-076`, `PS-077`, `PS-010` | Renderer staleness CI check, bundle freshness, service-worker cache lifecycle/eviction |
| 21 | [21 · Course scans and extraction](21-course-scans-and-extraction.md) | `PS-031`, `PS-032`, `PS-037`, `PS-100` | Partial-scan deletion guard, JobFile scan output, PPTX presentation-order extraction |
| 22 | [22 · Pipeline cache and cancellation](22-pipeline-cache-and-cancellation.md) | `PS-033`, `PS-034`, `PS-035`, `PS-036`, `PS-009` | Breakdown version cache key, process-group kill, stop-reason guards, clustering & pair matching |
| 23 | [23 · Job claims and terminal delivery](23-job-claims-and-terminal-delivery.md) | `PS-069`, `PS-070`, `PS-068`, `PS-071` | Claim lease ID fencing, atomic chat regenerate, superseded file cleanup, terminal delivery retry |
| 24 | [24 · Chat history and polling](24-chat-history-and-polling.md) | `PS-047`, `PS-048`, `PS-067`, `PS-097`, `PS-098`, `PS-099` | Bounded `IN` queries, monotonic revision cursors, same-ms/reclaim delta safety, poll backoff |
| 25 | [25 · Chat selection and typing](25-chat-selection-and-typing.md) | `PS-110`, `PS-085`, `PS-086`, `PS-087` | Idempotent thread reselect, bounded LRU markdown cache, isolated composer draft, lazy thinking render |
| 26 | [26 · Cards and study correctness](26-cards-and-study-correctness.md) | `PS-004`, `PS-005`, `PS-021`, `PS-022` | Empty-deck reminder/badge clear, daily new-card limit sync, study merge locking, idempotent card apply |
| 27 | [27 · Cards and priority performance](27-cards-and-priority-performance.md) | `PS-102`, `PS-103`, `PS-104`, `PS-106` | O(N) mastery scoring, key-only card notebook index, incremental cardstate map, virtualized Browse |
| 28 | [28 · Library and notebook navigation](28-library-and-notebook-navigation.md) | `PS-094`, `PS-105`, `PS-101`, `PS-107`, `PS-108`, `PS-109` | Key-only section counts/last-edited, LRU HTML cache, notebook windowing, guest banner overlap, search/sort state |
| 29 | [29 · Architecture and roadmap corrections](29-architecture-and-roadmap-corrections.md) | `PS-019`, `PS-083` | Accurate `ios/README.md` architecture & stroke trace; `README.md` PDF export status |

### Phase 2 · Approved Features (Steps 30–44 · `FT-001`–`FT-042`)

| Step | Prompt | Assigned IDs | Focus |
|---|---|---|---|
| 30 | [30 · Signed-in sync and recovery simulations](30-signed-in-sync-and-recovery-simulations.md) | `FT-001`, `FT-002`, `FT-003`, `FT-004` | Native+web test harness, concurrent lasso undo, offline/rollback/sign-out sims, fault injection |
| 31 | [31 · Pencil replay and hardware profiling](31-pencil-replay-and-hardware-profiling.md) | `FT-005`, `FT-006`, `FT-007` | Real PencilKit/web-pointer capture & replay, high-speed latency check, 5-workload iPad profiling |
| 32 | [32 · Apple integration and accessibility checks](32-apple-integration-and-accessibility-checks.md) | `FT-008`, `FT-009`, `FT-013` | Share/widget/notification integration, voice/mic/retell checks, accessibility & keyboard audit |
| 33 | [33 · Staging services and real bridge checks](33-staging-services-and-real-bridge-checks.md) | `FT-010`, `FT-011` | Staging Worker/R2/OAuth/Canvas/Panopto verification, real bridge sleep/wake/cancel/Lectern checks |
| 34 | [34 · Content reference corpus and conversion preview](34-content-reference-corpus-and-conversion-preview.md) | `FT-012`, `FT-016` | Multi-format fidelity corpus & rubric, pre-import/export fidelity preview dialog |
| 35 | [35 · Notebook recovery and practice layers](35-notebook-recovery-and-practice-layers.md) | `FT-014`, `FT-037` | Page revision history & selective restore, independent repeat-attempt handwriting layers |
| 36 | [36 · Course downloads and iPhone cards](36-course-downloads-and-iphone-cards.md) | `FT-015`, `FT-042` | Offline course bundle download/eviction, fast card-priority iPhone offline review |
| 37 | [37 · Citation navigation and evidence checks](37-citation-navigation-and-evidence-checks.md) | `FT-017`, `FT-028`, `FT-029` | Deep citation jumps (PDF/slide/Lectern/section), assumption audit card, lecturer-first authority |
| 38 | [38 · Course revisions and annotation migration](38-course-revisions-and-annotation-migration.md) | `FT-022`, `FT-034`, `FT-030` | Two-phase course refresh preview, page-aligned annotation migration, non-destructive card evidence review |
| 39 | [39 · Cross-device study continuity](39-cross-device-study-continuity.md) | `FT-021`, `FT-032`, `FT-033` | Cross-device resume state, idempotent offline chat queue, deterministic offline capture placement |
| 40 | [40 · Writable problem sheets and weekly references](40-writable-problem-sheets-and-weekly-references.md) | `FT-035`, `FT-036` | Coordinate-stable writable problem sheets, weekly reference interleaving with canonical `originRef` |
| 41 | [41 · Practice from mistakes and section hints](41-practice-from-mistakes-and-section-hints.md) | `FT-018`, `FT-019`, `FT-031`, `FT-041` | Lasso-to-card approval flow, mistake-driven practice, full-section progressive hints, targeted drills |
| 42 | [42 · Diagnostics and spaced follow-up](42-diagnostics-and-spaced-follow-up.md) | `FT-025`, `FT-026`, `FT-027` | Hypothesis-driven diagnostic quizzes, transfer problems, +3d/+14d misconception follow-up checks |
| 43 | [43 · Course exams and method marks](43-course-exams-and-method-marks.md) | `FT-020`, `FT-023`, `FT-024` | Course-scoped mock exams, timed/formula-sheet exam mode, M1/A1/B1 method-mark rubric grading |
| 44 | [44 · Study exports and daily sessions](44-study-exports-and-daily-sessions.md) | `FT-038`, `FT-039`, `FT-040` | Clean printable worksheets + answer keys, page-capped formula sheets, daily study queue & course evidence |

### Phase 3 · Optional Candidates (Steps 45–46 · `FT-043`–`FT-046`)

> Implement only items explicitly approved in [features.csv](../../features.csv) or by the user.

| Step | Prompt | Assigned IDs | Focus |
|---|---|---|---|
| 45 | [45 · Optional recall and dialogue](45-optional-recall-and-dialogue.md) | `FT-043`, `FT-044` | Blank-page handwritten recall, teach-a-confused-AI-student dialogue |
| 46 | [46 · Optional offline explanations and clipping](46-optional-offline-explanations-and-clipping.md) | `FT-045`, `FT-046` | Local-only cached card explanations on iPhone, offline image/clipping capture to notebook |
