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

- [ ] 2.1 Verify local `claude` / `codex app-server` capabilities
- [ ] 2.2 `bridge/voice-pool.ts`: warm Claude worker per `(notebookId, sectionId)`, 4.5 min TTL, isolated dir, quota check, NDJSON streaming, crash respawn with replay, usage logging
- [ ] 2.3 `bridge/codex-app-client.ts`: persistent `codex app-server` JSON-RPC client with `codex exec` fallback
- [ ] 2.4 Dual-speed routing (Tier 1 live voice / Tier 2 background) and byte-stable static-prefix prompt ordering
- [ ] 2.5 `inkRev`-gated PNG attachment in `useDialogue.ts`

Verification
- [ ] Voice pool mock-stdio tests: multi-turn streaming, idle reaping, crash respawn + replay, unknown events
- [ ] Codex app client mock tests: delta streaming and fallback
- [ ] Static prefix byte-identical across turns; MCP tools sorted
- [ ] `useDialogue` ink attachment tests (turn 0, unchanged, changed, explicit reference)
- [ ] Bridge and web typechecks/tests

## Phase 3: Pre-Solved Chunk Coaching, Context-Driven Practice & Offline `DailySession` Parity

- [ ] 3.1 Hidden `ProblemSolutionPlan` (`out/solution-plan.json`, bridge-cached) + `problem`-phase injection + floating `HintCard` with key-move pills and one-at-a-time reveal
- [ ] 3.2 Context-driven cue broadening in `transfer-practice.ts` (corpus-first `bridge/practice.ts` preserved)
- [ ] 3.3 `diagnostic` and `practice` wired into `planActivities` and Swift `Today.plan`, tap handlers

Verification
- [ ] Shared golden fixture (≥12 concepts) with byte-identical Web/Swift `(kind, conceptId)` schedules
- [ ] `HintCard` reveals one key move at a time, never leaks later moves or `canonicalSolution`, degrades without a plan
- [ ] Transfer prompt includes `related` and withholds the concept name when mastery ≥ 0.65

## Phase 4: Non-Destructive Visual Document Annotation

- [ ] 4.1 `bridge/visual-compiler.ts`: manifest-only assets, bounded high-DPI crop, declarative SVG compiler, PNG rasterisation
- [ ] 4.2 Three MCP tools (`inspect_pdf_page`, `crop_and_annotate_figure`, `emit_page_callout`), sorted
- [ ] 4.3 Ephemeral `page_callout` relay (Worker), floating web overlay, `padsync-figure` chat card, iOS decode

Verification
- [ ] Security tests: traversal / unlisted asset rejected; malicious label text escaped; crop clamped
- [ ] Rendering test: crop + arrow + box + callout → SVG → non-empty PNG
- [ ] DOM test: callout open/dismiss changes `.html-page` height by 0px
- [ ] Worker `/ws` test: `page_callout` relays without writing SQLite

## Final Completion Gate

- [ ] Zero persisted schema changes
- [ ] Erasable TypeScript compliance in `bridge/`
- [ ] Full test & build pass (web, bridge, worker, iOS)
- [ ] Final report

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
