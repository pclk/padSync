# `padSync` Thin-Harness Socratic Tutoring Implementation Plan

Upgrade padSync from a strict Feynman-recitation companion into a low-latency, Socratic-to-Feynman
tutoring and practice harness for university mathematics/proofs and CS courses.

**Thin harness:** plumbing, security, offline scheduling and UX invariants are deterministic; the
LLM drives pedagogical judgment and conversational flow.

**Anti-goals (do not build):** persisted `StudyData` schema migrations or new SQLite/Dexie/GRDB
tables; a regex speech-uncertainty classifier or `[speech_signal]` tags; a 6-state `TutorMode`
machine or turn counters; a regex/LLM anti-spoiler rewrite loop or `R0`–`R5` rung counter; a
`(cueLevel, comboCount)` lattice; a persistent proposition graph; prompt-config UI, confidence
sliders or extra "My thinking" boxes.

**Invariants:** erasable TypeScript only in `bridge/`; AI never mutates records directly (writes
`out/<name>.json`); your ink never moves (floating cards outside `.html-page` flow); subscription
CLI auth only (never `--bare`); Web `planActivities` and Swift `Today.plan` identical for identical
inputs.

---

## Phase 1: Context-Rich Prompts & Verbatim Speech

- [x] 1.1 `getConceptContextSummary(conceptId, concepts, studyMap, masteryFn)` exported from `src/lib/priority.ts`
- [x] 1.2 `## Concept Context` block in `study.md`; `"problem"` phase; principle-driven `recite` guide
- [x] 1.3 `DIALOGUE_GUIDE` in `bridge/lib.ts`: explain-one-step rule, no generic praise
- [x] 1.4 Summarizer (`RECORD_PROMPT`, `src/lib/study.ts`): no `satisfied: true` on hedged / prompted warrants
- [x] 1.5 Whisper verbatim calibration in `bridge/transcribe.py`

Verification
- [x] Unit tests: cold / low / solid, weak parent and earlier-week prerequisites, open gaps
- [x] Unit tests: `study.md` includes `## Concept Context`, no crash without `StudyData` / `week`
- [x] `python3 -m py_compile bridge/transcribe.py`
- [x] Web and bridge typechecks

## Phase 2: Warm Voice Pool, Dual-Speed Routing, Prefix Caching & Ink-Diff Plumbing

- [x] 2.1 Verify local `claude` / `codex app-server` capabilities
- [x] 2.2 `bridge/voice-pool.ts`: warm Claude worker per `(notebookId, sectionId)`, 4.5 min TTL, isolated dir, quota check, NDJSON streaming, crash respawn with replay, usage logging
- [x] 2.3 `bridge/codex-app-client.ts`: persistent `codex app-server` JSON-RPC client with `codex exec` fallback
- [x] 2.4 Dual-speed routing (Tier 1 live voice / Tier 2 background) and byte-stable static-prefix prompt ordering
- [x] 2.5 `inkRev`-gated PNG attachment in `useDialogue.ts`

Verification
- [x] Voice pool mock-stdio tests: multi-turn streaming, idle reaping, crash respawn + replay, unknown events
- [x] Codex app client mock tests: delta streaming and fallback
- [x] Static prefix byte-identical across turns; MCP tools sorted
- [x] `useDialogue` ink attachment tests (turn 0, unchanged, changed, explicit reference)
- [x] Bridge and web typechecks/tests

## Phase 3: Pre-Solved Chunk Coaching, Context-Driven Practice & Offline `DailySession` Parity

- [x] 3.1 Hidden `ProblemSolutionPlan` (`out/solution-plan.json`, bridge-cached) + `problem`-phase injection + floating `HintCard` with key-move pills and one-at-a-time reveal
- [x] 3.2 Context-driven cue broadening in `transfer-practice.ts` (corpus-first `bridge/practice.ts` preserved)
- [x] 3.3 `diagnostic` and `practice` wired into `planActivities` and Swift `Today.plan`, tap handlers

Verification
- [x] Shared golden fixture (≥12 concepts) with byte-identical Web/Swift `(kind, conceptId)` schedules
- [x] `HintCard` reveals one key move at a time, never leaks later moves or `canonicalSolution`, degrades without a plan
- [x] Transfer prompt includes `related` and withholds the concept name when mastery ≥ 0.65

## Phase 4: Non-Destructive Visual Document Annotation

- [x] 4.1 `bridge/visual-compiler.ts`: manifest-only assets, bounded high-DPI crop, declarative SVG compiler, PNG rasterisation
- [x] 4.2 Three MCP tools (`inspect_pdf_page`, `crop_and_annotate_figure`, `emit_page_callout`), sorted
- [x] 4.3 Ephemeral `page_callout` relay (Worker), floating web overlay, `padsync-figure` chat card, iOS decode

Verification
- [x] Security tests: traversal / unlisted asset rejected; malicious label text escaped; crop clamped
- [x] Rendering test: crop + arrow + box + callout → SVG → non-empty PNG
- [x] DOM test: callout open/dismiss changes `.html-page` height by 0px
- [x] Worker `/ws` test: `page_callout` relays without writing SQLite

## Final Completion Gate

- [x] Zero persisted schema changes
- [x] Erasable TypeScript compliance in `bridge/`
- [x] Full test & build pass (web, bridge, worker, iOS)
- [x] Final report

---

## Progress Log

- Baseline (before any change): `npm run typecheck` ✓, `npm run lint` 0 errors, `npx vitest run`
  204 files / 1774 passed / 1 skipped, `node scripts/check-ported.mjs` ✓,
  `npm run check:golden` ✓ (13 families), `swift test` in `ios/Packages/PadModel` ✓. Node v26.6.0.

### Phase 1 (done)
- `getConceptContextSummary` lives in the new DB-free `src/lib/concept-context.ts` (so `study-file.ts`
  stays database-free and has a Swift twin); `src/lib/priority.ts` re-exports it. `dialogueMastery`
  moved there too (re-exported by `study.ts`); priority's 0.6/0.4 blend is `blendMastery`.
- `studyFile(nb, section, course, record, extras?)`: `extras = { studies, recall }`; the
  `## Concept Context` block goes right after the `# Studying …` title. `study.ts studyExtras()`
  reads the course's study rows and card recall (`priority.ts mastery`, cached 60 s).
- `"problem"` phase: `conceptOf(section)` = `html.concept` or, for `kind: "problem"` sections,
  `transferMeta.conceptId` / `followUp.concept` / a `C\d…` tag. `StudyPhase` gains `"problem"`
  (a value inside the existing JSON blob; no schema or table change).
- Swift twin: `PadModel/ConceptContext.swift` (summary + block + conceptOf), `PadModel/Priority.swift`
  (`cardMastery` = TS `mastery()` with `FSRS.retrievability`), `AskBundle.padsyncStudy` reads
  `input.studies` / `input.recall`; `ios/PadSync/Controls/Prompts.swift` supplies them.
  PORTED.json gains `concept-context.ts` and `priority.ts`.
- Whisper backend is **mlx-whisper** (not faster-whisper: no `hotwords`). `condition_on_previous_text`
  was already False; added `without_timestamps=True` for ≤30 s turns (supported via
  `DecodingOptions`, checked in an installed mlx_whisper) and a natural-speech prompt wrapper
  (`voice_prompt`, ≤ ~395 chars ≈ 100 tokens) that keeps hesitations.
- Commands: `npm run typecheck` ✓; `npm run lint` 0 errors; `npx vitest run` 205 files / 1787 passed;
  `npm run check:golden` ✓; `node scripts/check-ported.mjs` ✓ (27); `python3 -m py_compile
  bridge/transcribe.py` ✓; `swift test` (ios/Packages/PadModel) 20 tests ✓; `npm run build` ✓;
  `xcodebuild … -destination 'generic/platform=iOS Simulator' ARCHS=arm64 CODE_SIGNING_ALLOWED=NO build`
  ✓ (x86_64 sim slice fails on pre-existing `Debug/MainThreadSampler.swift`, unrelated).

### Phase 2 (done)
- CLI check (2.1): `claude` 2.1.332 has `--input-format/--output-format stream-json`,
  `--include-partial-messages`, `--exclude-dynamic-system-prompt-sections`, `--no-session-persistence`,
  `--model`, `--effort`, `--tools`, `--strict-mcp-config`, `--mcp-config`. The two newest are probed
  lazily from `--help` on the first warm worker (a start-up probe held the bridge up and broke the e2e
  fake CLI); missing ones are left out. Never `--bare`. `codex` 0.173.0 has `app-server --listen stdio://`;
  `codex app-server generate-ts` confirmed newline JSON-RPC **without** a `"jsonrpc"` field,
  `thread/start {approvalPolicy:"never", sandbox:"read-only", developerInstructions}`,
  `turn/start {input:[{type:"text",text,text_elements:[]},{type:"localImage",path}]}`,
  `item/agentMessage/delta`, `turn/completed`, `thread/tokenUsage/updated`.
- New: `bridge/voice-pool.ts` (warm Claude worker; `warm()` starts it during transcription),
  `bridge/codex-app-client.ts` (app server, `warm()`, null → `codex exec` fallback),
  `bridge/live-voice.ts` (`routeJob` Tier 1/Tier 2, `runLiveVoice`, quota → Codex secondary).
  `bridge/lib.ts dialogueParts` = static prefix / dynamic tail (legacy one-shot prompt uses it too);
  `harness-tools.ts sortedTools` (MCP `tools/list` alphabetical). Config key `liveVoice`.
- 2.5: the ink revision is `gatherSections`' per-section `revision` (stroke/text HLCs + counts).
  `InkGate` lives in `src/components/chat/useDialogue.ts`; ContextPicker renders the viewport crop
  capped at 1600 px (`capRaster`); Composer marks the revision only after the send succeeds. The
  transcript exists only on the Mac, so a spoken "look at what I wrote" with unchanged ink is handled
  bridge-side (`inkNote`: use the picture already in the conversation, or ask).
- Real smoke tests: Claude pool turn 2 first text 517 ms, cache read 4,952 tokens; Codex app server
  turn 2 first text 1.9 s, 15,616 cached tokens (cold turn 11.8 s: app-server always starts its
  built-in `node_repl` MCP; `-c mcp_servers={}` doesn't stop it).
- Commands: typecheck ✓, lint 0 errors, `npm test` ✓ (in verify), golden ✓, ported ✓, Swift packages ✓.
  The remaining verify checks (ios-unit, native-harness, native-recovery, upgrade, build, dev:subagents,
  dev:a11y) were rerun from a separate worktree at the Phase 2 commit (see below).

### Phase 3 (done)
- 3.1 `src/lib/solution-plan.ts` (`ProblemSolutionPlan`, hand-checked parser — no zod, it's on the
  chat's start-up path), Tier-2 ask job with `solution-plan.request.json`; bridge cache
  `bridge/solution-plans.ts` (~/.cache/padsync/solution-plans, sha256(problemId+FNV hash)). The plan
  reaches the tutor as `solution-plan.md` (static prefix). `HintCard.tsx`: key-move pills, one
  "Reveal next step" at a time, two-step full-solution reveal, ladder fallback; it lives in the chat,
  so the page never shifts. Tutor metadata: ```padsync-moves {"done": [...]}``` (stripped from speech).
- 3.2 `transferContext` / `transferRules` / `transferQuestion` + `practice_context.json`;
  `findPracticeProblem` (corpus first on this device: untried course problem pages, generated last,
  marks first in exam mode). `bridge/practice.ts` untouched.
- 3.3 `planActivities` gains `diagnostic`/`practice` from `importance × urgency × (1 − mastery)`
  (`DailyInputs.recall` precomputed by the caller); Swift `Today.plan` + `Priority.importance/urgency`
  (+ JS-compatible `jsDateParse`) + `Today.withRecall`; iPad routes practice to an untried problem page
  (`TodayModel.untriedProblem`), Mac/web open `/sources?…&tool=…` and `StudyTools` launches it once.
- Golden: `tests/fixtures/daily-tutor.ts` (14 concepts, 6 variants) → `today.json` `tutor-*` cases;
  `TodayTests.swift` checks activities and the `(kind, conceptId)` schedule byte-for-byte.
- Verify (`--base HEAD`): typecheck, lint, golden, ported, unit (210 files), swift-packages, mac-unit,
  ios-unit, build, dev:subagents, dev:study-questions, mac-app ✓. `dev:course-offline` ("the offline
  notebook drew its PDF page") and `native-harness` (ft002 `macStrokeIn` locator timeout) fail
  identically on the untouched base commit c9fa5f65 in a clean worktree: pre-existing, not from this work.

### Phase 4 (done)
- Dependencies: `bridge/package.json` has none by design and PDF rendering already runs through
  `bridge/extract.py` + pypdfium2 under `uv`, so crops use a new `extract.py crop` command (vector
  render, ≤300 dpi, ≤2048 px, pixel budget checked before rendering) instead of `pdfjs-dist` /
  `@napi-rs/canvas`. Only `@resvg/resvg-js` 2.6.2 was missing: added to the root devDependencies and
  loaded lazily (`loadResvg`), so a Mac without it still crops (the self-check image is then the crop).
- `bridge/visual-compiler.ts`: manifest of the course folder's PDFs (`assetIdOf` = sha256(relPath)[:16]),
  `resolveAsset` (unknown id, `..`, absolute, symlink escape → refused), `clampCropBox`, `planRaster`,
  `cropPdf` (sha256-named PNGs), `parseAnnotations` (typed primitives only), `compileAnnotationSvg`
  (allowlisted elements, XML-escaped text), `assertSafeSvg`, `rasterizeSvg`, `buildFigure`
  (writes `visual-annotation.json`).
- Tools in `bridge/harness-tools.ts` (listed sorted by `sortedTools`): `inspect_pdf_page` (no assetId
  lists the PDFs), `crop_and_annotate_figure`, `emit_page_callout`; dispatched in `bridge/harness.ts`
  (MCP image content for the one-turn self-check, `session.made` files returned with the answer under
  `visual/`). The course comes from a `course.json` the web adds to chat bundles
  (`ContextPicker.tsx`); the folder is `<sources root>/<code>`.
- Relay: the plan names `worker/src/core.ts`; the relay lives in `worker/src/room.ts`. Devices may send
  `page_callout` like live ink; the bridge socket may send only `page_callout` (≤64 KB); never stored.
  The bridge gets a sender from `watchRoom({ onSender })`.
- Web: `src/lib/page-callout.ts` (fixed-position card on `<body>`, text only, follows its
  `[data-concept]` anchor), listener in `NotebookEditor.tsx`; `src/lib/figures.ts` + `chat/FigureCard.tsx`
  for ```padsync-figure blocks (image loaded from the job's PNG result file). iOS: PadModel
  `PageCallout.parse`, PadData `SyncSocket.onCallout`, `PageCalloutCard.swift` (iPad only, floating in
  the view controller's view).
- Tests: `tests/visual-compiler.test.ts` (traversal/symlink/unlisted, hostile labels, crop clamps,
  resvg PNG, real `extract.py` crop when uv exists), `tests/harness-visual.test.ts`,
  `tests/page-callout.test.ts` (jsdom + real Chromium: 0 px change to `.html-page`, document height and a
  paragraph's position), `tests/worker-room-routing.test.ts` (relay, cursor/rows unchanged),
  `PageCalloutTests.swift`.
- Phase 4 verify (`--base HEAD`): typecheck, lint, pencil, ported, golden, unit (213 files / 1855),
  swift-packages, ios-unit, upgrade, build, dev:check, dev:live, dev:ink, dev:subagents, native-web ✓;
  dev:resume ✓ on rerun (failed once under load). native-recovery (ft037 layers) and native-harness
  (ft002) fail identically on the untouched base commit c9fa5f65: pre-existing.

### Final Completion Gate (verified)
- Zero persisted schema changes: `git diff c9fa5f65` adds no table, Dexie version, Worker SQL or GRDB
  migration; the only persisted-type change is `StudyPhase` gaining `"problem"` (a value inside the
  existing `study` entity's JSON).
- Erasable TypeScript: every `bridge/*.ts` imports under plain Node v26.6.0 (native type stripping, no
  `--experimental-transform-types`); no `enum`, `namespace` or parameter properties in `bridge/`.
- Builds: `npm run build` ✓; iOS app (`xcodebuild … generic/platform=iOS Simulator ARCHS=arm64
  CODE_SIGNING_ALLOWED=NO build`) ✓; Mac app (`xcodebuild -project mac/PadSyncMac.xcodeproj -scheme
  PadSyncMac -destination platform=macOS CODE_SIGNING_ALLOWED=NO build`) ✓; `swift test` PadModel 21 ✓;
  `python3 -m py_compile bridge/transcribe.py bridge/extract.py` ✓.
