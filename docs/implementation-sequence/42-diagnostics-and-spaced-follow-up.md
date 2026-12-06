# 42 · Diagnostics and spaced follow-up

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step builds the adaptive practice loop on top of the study record, conversation history, and practice-generation foundations established in earlier steps:
- **Step 26** ([26-cards-and-study-correctness.md](26-cards-and-study-correctness.md)) made study-record turn capture (`recordQuiet` / `applyUpdate`) and card proposal receipts durable and idempotent.
- **Step 37** ([37-citation-navigation-and-evidence-checks.md](37-citation-navigation-and-evidence-checks.md)) established course-scoped evidence anchors and claim checking.
- **Step 41** ([41-practice-from-mistakes-and-section-hints.md](41-practice-from-mistakes-and-section-hints.md)) introduced mistake-driven practice generation (`FT-019`), handwritten review worksheets (`FT-041`), and section-grounded hints (`FT-031`).

Here we deepen practice selection into three complementary mechanisms:
1. **FT-025** disambiguates *why* a learner is making a recurring error using a short 2–3 question prerequisite diagnostic before committing to a drill set.
2. **FT-026** tests genuine conceptual transfer by generating a novel application domain for a concept the learner has already drilled.
3. **FT-027** closes the loop over time by scheduling delayed, fresh follow-up checks on misconceptions that were marked resolved several days earlier, verifying independent retention.

Exercise competing prerequisite explanations and delayed checks with dated attempts. Verify each generated problem tests its intended concept and persists links back to the study record.

## Existing Foundations & Key Files

- [src/lib/types.ts](../../src/lib/types.ts) — `Entity`, `EntityKind`, `StudyData` (`questions`, `gaps` with `misconception` and `closedAt`, `conversations`, `recorded`), `CourseConcept`, `CourseData`, `SectionData`, `PadEvent`.
- [src/lib/study.ts](../../src/lib/study.ts) — `studyId`, `courseOf`, `getStudy`, `courseStudy`, `noteTurn`, `recordQuiet`, `sendRecordJob`, `mergeUpdate`, `applyUpdate`, `dialogueMastery`, `studyForCards`.
- [src/lib/study-file.ts](../../src/lib/study-file.ts) — `STUDY_PHASES`, `phaseOf`, `emptyStudy`, `open`, `studyFile` (builds `developer/10-studying.md` for chat/dialogue turns and iPad renderer).
- [src/lib/priority.ts](../../src/lib/priority.ts) — `priorities`, `importance`, `urgency`, `mastery` (blends card FSRS recall with `dialogueMastery`).
- [src/lib/concept-cards.ts](../../src/lib/concept-cards.ts) — reference pattern for submitting an `ask` job with course context (`reference.txt`, `study.json`, `discussions.txt`, `ink-*.jpg`) and applying structured `out/*.json` output via `localStorage` job tracking.
- [src/lib/schema.ts](../../src/lib/schema.ts) — v2 notebook `Payload`, `sectionSchema` (`solution`, `tags`, `kind`, `blocks`), `blockSchema` (`markdown`, `space`, `recall`, `steps`, `callout`).
- [src/lib/store.ts](../../src/lib/store.ts) — `newEntity`, `putEntities`, `createNotebook`, `liveSections`, `liveChildren`, `logEvent`.
- [src/lib/task-models.ts](../../src/lib/task-models.ts) — `TASKS`, `taskModel` (`pipeline`, `studyRecord`, fallback to `chat.defaultModel`).
- [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx) — `useSectionStudy`, `StudyPanel`, `StudyStrip` (surface for open gaps, closed misconceptions, and concept actions).
- [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx) and [src/components/sources/PipelinePanel.tsx](../../src/components/sources/PipelinePanel.tsx) — course-level study views and priority lists.
- [docs/developer/11-studying.md](../../docs/developer/11-studying.md) — study record lifecycle, phases, and Mac bridge recording flow.
- [tests/study.test.ts](../../tests/study.test.ts) and [tests/priority.test.ts](../../tests/priority.test.ts) — existing Vitest suites for study-record merging, mastery, and priority ranking.

---

## FT-025 · Short prerequisite diagnostics

**After issue fixes · Practice** — Environment & input: Course conversations and recent attempts | Related issues: None listed.

### User & System Goal
When a learner’s course conversations and recent attempts exhibit a recurring error that could stem from two or more distinct underlying gaps (e.g., an algebra manipulation gap vs. a substitution-method gap), run a brief, targeted 2–3 question diagnostic probe rather than guessing a full problem set. Use the learner’s answers to identify the winning hypothesis and select or generate the next exercise targeting the confirmed prerequisite.

### Codebase Integration Points
- **Study record & history assembly**: Reuse `courseStudy` ([src/lib/study.ts](../../src/lib/study.ts)) and `getThread` ([src/lib/chat-api.ts](../../src/lib/chat-api.ts))—mirroring how [src/lib/concept-cards.ts](../../src/lib/concept-cards.ts) gathers `study.json` and `discussions.txt`—plus recent practice attempts/events from `db.events` ([src/lib/db.ts](../../src/lib/db.ts)) and relevant sections from the course’s notebooks.
- **Job execution**: Submit a structured `ask` job to `/api/jobs` (`notebookId: \`study:${course.id}\`` or the active course notebook) using `taskModel("pipeline")` or a dedicated task key in [src/lib/task-models.ts](../../src/lib/task-models.ts) with `options: { allowEdits: true }` so the agent writes `out/diagnostic.json` (and later `out/next-exercise.json` or a schema-v2 notebook payload).
- **UI surfaces**: Entry point in [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx) (when a concept has recurring/competing open gaps) and/or the course practice launcher built in Step 41. Render diagnostic items as interactive short-answer/choice probes or a lightweight writable section with solution/rubric hidden until answered.
- **Study record updates**: Record the diagnostic outcome back onto the concept’s `StudyData` ([src/lib/types.ts](../../src/lib/types.ts)) via `saveStudy` in [src/lib/study.ts](../../src/lib/study.ts) and log an analytics event (`diagnostic_completed`) via `logEvent` ([src/lib/store.ts](../../src/lib/store.ts)).

### Architecture, Data Model & Edge Cases
- **Competing hypotheses schema**: Define a strict Zod schema (e.g., in a new `src/lib/diagnostics.ts` module) for a diagnostic session:
  - `id`, `courseId`, `concept`, `createdAt`, `status` (`"draft" | "in_progress" | "completed"`).
  - `hypotheses`: 2–4 distinct prerequisite explanations `{ id, label, description, conceptId? }`.
  - `questions`: 2–4 short, discriminating probes `{ id, prompt, discriminates: string[], expectedByHypothesis: Record<string, string>, rubric: string }`.
  - `answers`: per-question learner response (text or ink snapshot reference), `diagnosedHypothesisId`, `confidence` (`"high" | "mixed" | "inconclusive"`), and `nextExerciseRef` (notebook/section ID or generated payload).
- **Storage & sync**: Keep diagnostic metadata either in a new optional field on `StudyData` (`diagnostics?: DiagnosticSummary[]`, bounded to the latest ~20 entries so the `study` entity stays well under the 8 MB Worker row cap) or as a notebook section tagged with `diagnostic` metadata. Avoid adding a new `EntityKind` unless strictly needed—if a new kind is introduced, remember Worker ([worker/src/core.ts](../../worker/src/core.ts)), web ([src/lib/types.ts](../../src/lib/types.ts)), and iOS ([ios/PadSync/Store/Records.swift](../../ios/PadSync/Store/Records.swift)) must all accept it in lockstep. Extending `StudyData` keeps sync backward-compatible across all three runtimes.
- **Edge cases**:
  - *Inconclusive answers*: If the learner misses all probes or answers inconsistently across hypotheses, report `"inconclusive"` explicitly, show both candidate gaps, and let the learner choose which prerequisite to drill rather than fabricating certainty.
  - *Single clear cause*: If history only supports one explanation, skip the diagnostic overhead and route directly to targeted practice (with a note explaining why no diagnostic was needed).
  - *Cross-course isolation*: Filter `courseStudy(course.id)` and threads strictly to the active course folder (`courseOf(notebookId)`), never leaking errors from another course.
  - *Offline / disconnected bridge*: If the Mac bridge is unreachable when requesting a diagnostic, surface a recoverable error without mutating `StudyData`.

### Step-by-Step Implementation Plan
1. **Types & pure logic (`src/lib/diagnostics.ts`)**:
   - Define Zod schemas for `DiagnosticPlan`, `DiagnosticResult`, and `NextExerciseChoice`.
   - Implement `buildDiagnosticContext(courseId, conceptId)` to collect open/recent gaps, relevant thread transcripts (bounded to `MAX_BUNDLE_BYTES` from [src/lib/bundle.ts](../../src/lib/bundle.ts)), and recent attempt summaries.
   - Implement deterministic hypothesis scoring (`evaluateDiagnosticAnswers`) for structured/rubric-graded answers so unit tests can verify algebra-vs-substitution discrimination without live LLM calls.
2. **Bridge job & exercise selection**:
   - Add `requestDiagnostic(courseId, conceptId)` submitting an `ask` job that instructs the agent to identify 2–3 competing prerequisite hypotheses and emit `out/diagnostic.json` containing discriminating micro-questions (never revealing the hypothesis mapping to the learner).
   - Add `selectNextExercise(courseId, diagnostic, answers)` that scores/evaluates the learner’s answers, persists the diagnosed prerequisite on `StudyData`, and generates or selects a follow-up exercise targeting the confirmed gap (reusing schema-v2 `Payload` creation in [src/lib/schema.ts](../../src/lib/schema.ts) / [src/lib/store.ts](../../src/lib/store.ts)).
3. **UI integration**:
   - Add a **Run diagnostic** affordance in [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx) (and the Step 41 practice entry point) when a concept has recurring errors or ≥2 open gaps.
   - Build a focused diagnostic runner component showing one micro-question at a time, withholding feedback until all 2–3 probes are answered, then displaying the diagnosed gap and a one-click **Start targeted exercise** button.
4. **Tests (`tests/diagnostics.test.ts`)**:
   - Cover context assembly (course scoping), schema validation/normalization of malformed `out/diagnostic.json`, algebra-gap vs. substitution-gap discrimination, inconclusive fallback, and persistence onto `StudyData` without duplicating existing gaps.

### Acceptance & Verification Plan
- **Automated unit/integration test**: Run `npx vitest run tests/diagnostics.test.ts` with a seeded fixture containing recurring integration/algebra errors (algebraic sign/simplification errors vs. u-substitution setup errors):
  - Assert the diagnostic plan contains ≥2 competing hypotheses (`algebra` vs. `substitution`) and 2–4 targeted questions.
  - Feed answers matching an algebra gap → assert `diagnosedHypothesisId` resolves to the algebra gap and the chosen next exercise targets algebra prerequisites.
  - Feed answers matching a substitution gap → assert `diagnosedHypothesisId` resolves to substitution and the chosen next exercise targets substitution.
- **Manual / bridge verification**: With a course containing real chat history and recent attempts, trigger the diagnostic, complete the questions, and verify the generated follow-up notebook/section actually tests the diagnosed prerequisite and updates `StudyPanel`.

---

## FT-026 · Unfamiliar applications of familiar concepts

**After issue fixes · Practice** — Environment & input: Course history and an appropriate reference solution | Related issues: None listed.

### User & System Goal
Move learners beyond pattern-matching routine drills by generating a problem in an unfamiliar context/domain that requires transferring a concept they have already practised (e.g., after routine matrix/eigenvalue drills, posing a population-stability or Markov-chain problem), paired with a hidden reference solution and a transfer-focused assessment rubric.

### Codebase Integration Points
- **Course history & mastery signals**: Use `courseStudy` ([src/lib/study.ts](../../src/lib/study.ts)), `priorities` ([src/lib/priority.ts](../../src/lib/priority.ts)), and the course’s Reference/practice notebooks (`courseNotebooks` in [src/lib/sources.ts](../../src/lib/sources.ts)) to identify concepts with prior practice (e.g., `dialogueMastery >= 0.5` or completed drill attempts) and collect the familiar contexts already seen so the generator avoids repeating them.
- **Writable problem delivery**: Emit a schema-v2 `Payload` ([src/lib/schema.ts](../../src/lib/schema.ts)) or append a `SectionData` (`kind: "problem"`, `solution` hidden, `blocks` with `markdown` + `space`, `tags` carrying `["transfer", conceptId]`) so the learner solves it in the standard notebook editor (web and native iPad) with Pencil ink.
- **Transfer assessment**: Reuse `sectionPng` ([src/lib/export.ts](../../src/lib/export.ts)) / `sectionSource(section, true)` (which appends `### Reference solution (hidden from student)`) when submitting the learner’s attempt for transfer grading.

### Architecture, Data Model & Edge Cases
- **Transfer problem metadata**: Extend section/practice metadata (e.g., `tags` plus a structured `transferMeta` field on `StudyData` or the section’s `importApplication`/custom metadata) recording:
  - `conceptId` (e.g., `C4.2` Eigenvalues),
  - `familiarContexts`: list of settings already drilled (e.g., `"2x2 characteristic polynomial drills"`),
  - `novelDomain`: the unfamiliar setting (e.g., `"discrete-time population stability"`),
  - `transferCriteria`: explicit checkpoints distinguishing *concept transfer* (e.g., recognizing steady state/stability depends on dominant eigenvalue $|\lambda| < 1$) from mere arithmetic execution,
  - `referenceSolution`: stored in `SectionData.solution` (hidden from the learner until reveal/submission, masked by `maskAnswers` in [src/lib/blocks.ts](../../src/lib/blocks.ts)).
- **Prompt & guardrails**:
  - Require the generation job to pass `familiar_contexts.json`, `reference.txt` (course definitions/notations), and `study.json`, instructing the agent to keep the course’s exact mathematical notation while changing the surface setting.
  - Validate that the returned problem actually specifies a solvable model with a complete reference solution and at least two `transferCriteria` before creating the writable section.
- **Edge cases**:
  - *Solution leakage*: Ensure `sectionSource(section, false)` and initial renders never expose `SectionData.solution` or `transferCriteria` answers before the learner submits or clicks Reveal.
  - *Out-of-syllabus prerequisites*: Constrain the prompt to only require concepts in the course’s `concepts` tree up to the concept’s week (or elementary background), preventing an unfamiliar setting from accidentally introducing untaught physics/economics jargon as a blocker.
  - *Partial transfer*: Assessment must distinguish "failed to map the story problem to the concept" from "mapped to eigenvalues correctly but made a calculation slip", recording any transfer gap back into `StudyData.gaps`.

### Step-by-Step Implementation Plan
1. **Transfer generator & evaluator (`src/lib/transfer-practice.ts`)**:
   - Implement `collectFamiliarContexts(courseId, conceptId)` scanning existing sections and conversation summaries for the concept.
   - Implement `requestTransferProblem(courseId, conceptId)` queuing an `ask` job that produces `out/transfer.json` (validated via Zod into a schema-v2 `PayloadSection` + `transferCriteria`).
   - Implement `assessTransferAttempt(section, renderBlob)` sending the learner’s work alongside `section.data.solution` and `transferCriteria` to evaluate whether the learner transferred the core reasoning, returning structured `{ transferred: "full" | "partial" | "none", criteriaResults, feedback, newGaps }`.
2. **UI integration**:
   - Add a **Try unfamiliar application** action on practised concepts in [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx) and the course practice view.
   - Create/open the generated writable section with `solution` hidden behind the standard reveal/submit flow, and wire a **Check transfer** button that displays criterion-by-criterion transfer feedback and logs the outcome.
3. **Tests (`tests/transfer-practice.test.ts`)**:
   - Test `collectFamiliarContexts` deduplication and course scoping.
   - Test Zod parsing of a matrix-drills → population-stability fixture, verifying `SectionData.solution` is populated while `sectionSource(section, false)` omits it.
   - Test transfer assessment parsing and `StudyData` update (closing/recording gaps based on transfer verdict).

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/transfer-practice.test.ts`:
  - Seed a course with completed matrix/eigenvalue drills (`familiarContexts`) and verify the generator request includes them and parses a population-stability transfer problem with hidden reference solution.
  - Assert that evaluating an attempt that correctly sets up the Leslie/transition matrix and checks $|\lambda_{\max}|$ yields `transferred: "full"`, whereas an attempt that fails to invoke eigenvalues yields `transferred: "none"` with a recorded gap.
- **Manual verification**: Open the generated transfer problem on web/iPad, confirm the solution is hidden while writing, submit handwritten working, and verify feedback explicitly assesses eigenvalue reasoning transfer.

---

## FT-027 · Delayed checks on corrected misconceptions

**After issue fixes · Practice** — Environment & input: Dated corrections and subsequent attempts | Related issues: None listed.

### User & System Goal
Prevent the illusion of mastery after an immediate in-session correction by scheduling a delayed follow-up check several days later using a *fresh* problem that tests the exact same reasoning. Keep an explicit link to the original misconception and record whether the learner solved the delayed check independently (or needed hints/reopened the misconception).

### Codebase Integration Points
- **Dated misconceptions in `StudyData`**: [src/lib/types.ts](../../src/lib/types.ts) already stores `gaps: { id: string; text: string; at: number; misconception?: boolean; closedAt?: number }[]` on `StudyData`. When `applyUpdate` ([src/lib/study.ts](../../src/lib/study.ts)) or `closeItem` resolves a misconception, `closedAt` captures the correction timestamp.
- **Scheduling & priority**: Integrate due delayed checks into [src/lib/priority.ts](../../src/lib/priority.ts) (so overdue misconception re-checks surface in course priority and feed into Step 44’s daily study session `FT-040`) and [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx).
- **Attempt & hint tracking**: Use `PadEvent` logging (`logEvent` in [src/lib/store.ts](../../src/lib/store.ts)) and Step 41’s hint counter (`FT-031`) to distinguish an **independent** solve (no hints, no solution reveal before submission) from an assisted solve or relapse.

### Architecture, Data Model & Edge Cases
- **Delayed check record on `StudyData`**: Add an optional `followUps?: MisconceptionCheck[]` array to `StudyData` in [src/lib/types.ts](../../src/lib/types.ts):
  ```ts
  export interface MisconceptionCheck {
    id: string;
    /** Links back to StudyData.gaps[i].id */
    gapId: string;
    gapText: string;
    correctedAt: number;
    /** Target review timestamp (e.g., correctedAt + 3d, then +10d on pass) */
    dueAt: number;
    intervalDays: number;
    status: "scheduled" | "ready" | "passed" | "assisted" | "failed" | "dismissed";
    /** Generated fresh problem notebook/section id once materialized */
    notebookId?: string;
    sectionId?: string;
    attempts: { at: number; independent: boolean; hintsUsed: number; revealedBeforeSubmit: boolean; outcome: "passed" | "assisted" | "failed"; note?: string }[];
  }
  ```
- **Scheduling policy**:
  - Whenever a `gaps` entry with `misconception: true` transitions from open (`!closedAt`) to closed (`closedAt` set) via `mergeUpdate` or `closeItem` in [src/lib/study.ts](../../src/lib/study.ts), automatically enqueue a `MisconceptionCheck` with `dueAt = closedAt + 3 * DAY` (configurable default, e.g., 3 days) unless an active check for that `gapId` already exists.
  - On **independent pass** (`independent === true && outcome === "passed"`): mark check `"passed"` and optionally schedule a longer-horizon confirmation (e.g., +14 days) or close the cycle.
  - On **assisted pass** (hints used or solution peeked): record `independent: false`, `status: "assisted"`, and reschedule a fresh problem in +3 days without falsely marking independent mastery.
  - On **failure** (misconception recurs): record `outcome: "failed"`, reopen the linked `gapId` (`closedAt = undefined`) on `StudyData` so it rises in `dialogueMastery` and `priorities`, and schedule a new check once re-corrected.
- **Fresh problem guarantee**: When materializing a due check into a writable section, pass the original misconception text, the original problem/conversation snippet, and any previous delayed-check prompts to the generation job so the new problem tests the same reasoning with different numbers/surface structure (never re-serving the identical cached question).
- **Edge cases**:
  - *Clock / date boundaries*: Inject `now` into all scheduling and due-check helpers (`dueFollowUps(rows, now)`) so tests can deterministically advance time by +3/+7 days without real sleeps.
  - *Sync conflicts*: Because `StudyData` is LWW per concept entity, keep `followUps` creation idempotent by `gapId` + `correctedAt` so two devices syncing a resolved misconception do not create duplicate checks.
  - *Manually reopened gap*: If the user manually reopens `gapId` before `dueAt`, cancel/dismiss the pending check until the gap is resolved again.

### Step-by-Step Implementation Plan
1. **Schema & scheduling (`src/lib/types.ts`, `src/lib/study.ts`, `src/lib/follow-ups.ts`)**:
   - Add `MisconceptionCheck` to `StudyData` in [src/lib/types.ts](../../src/lib/types.ts) (optional field; backward-compatible with existing Dexie/SQLite/Worker rows).
   - Hook `mergeUpdate` and `closeItem` in [src/lib/study.ts](../../src/lib/study.ts) to call `scheduleMisconceptionCheck` when a `misconception: true` gap is closed, and cancel pending checks if reopened.
   - Implement `dueFollowUps(studyRows, now)`, `materializeFollowUp(courseId, checkId)` (submitting an `ask` job to generate a fresh writable problem linked to `gapId`), and `recordFollowUpAttempt(courseId, concept, checkId, attempt)` in `src/lib/follow-ups.ts`.
2. **Priority & UI surfaces**:
   - Surface due delayed checks in [src/components/StudyPanel.tsx](../../src/components/StudyPanel.tsx) (showing the linked original misconception badge only *after* submission so it doesn’t tip off the learner mid-attempt) and in the course priority view ([src/lib/priority.ts](../../src/lib/priority.ts) / [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx)).
   - Track whether the learner requested a hint or revealed the solution during the attempt, passing `independent: hintsUsed === 0 && !revealedBeforeSubmit` into `recordFollowUpAttempt`.
3. **Tests (`tests/follow-ups.test.ts`, `tests/study.test.ts`)**:
   - Test that resolving a misconception schedules a check at `correctedAt + 3 days` with `gapId` preserved, while resolving a non-misconception gap does not spam delayed checks (or follows its policy).
   - Test advancing `now` past `dueAt` surfaces the check, materializes a fresh problem with link to `gapId`, and records independent vs. assisted vs. failed attempts (including reopening `gapId` on failure).
   - Test idempotency across repeated `mergeUpdate` calls.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/follow-ups.test.ts tests/study.test.ts tests/priority.test.ts`:
  - Seed a dated misconception resolved on Day 0 → assert a check is scheduled for Day 3 with `gapId` linked.
  - Advance clock to Day 4 → assert `dueFollowUps` returns the check, materializes a fresh problem (distinct from the original prompt), and retains `gapId`.
  - Submit an unassisted correct attempt → assert `independent: true` and `status: "passed"`.
  - Submit an attempt where a hint was used → assert `independent: false`, `status: "assisted"`, and a new check is scheduled.
  - Submit a failed attempt → assert `gapId` is reopened (`closedAt === undefined`) on `StudyData`.
- **Cross-device check**: If delayed checks are opened on iPad after scheduling on Mac, verify `StudyData` syncs cleanly through the local Worker (`npm run check:devices`).

---

## Step-Wide Verification Gate

Run before marking Step 42 complete:
```bash
npm run typecheck
npm run lint
npm test
npx vitest run tests/study.test.ts tests/priority.test.ts tests/diagnostics.test.ts tests/transfer-practice.test.ts tests/follow-ups.test.ts
```
If any sync-visible `StudyData` or UI changes affect two-device behavior, also run `npm run build` and `npm run check:devices` against `npm run serve:devices`.

## Handoff

Verification run (2026-12-05): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (1,617 tests, 1 skipped); `npx vitest run tests/diagnostics.test.ts tests/transfer-practice.test.ts tests/follow-ups.test.ts` ✓ (6 + 3 + 3; `tests/startup-imports.test.ts` still ✓ — the transfer code loads on use, keeping zod out of the notebook's startup); `npm run build` ✓; `npm run check:ios-renderer` ✓. No live model run, and the cross-device check of study records (they sync like any row) wasn't run.

- [ ] FT-025 — Built and tested; **pending: a live run** on a course with real history (the Mac writes the diagnostic; check the exercise targets the gap found). `src/lib/diagnostics.ts`: `buildDiagnosticContext` (the concept's open gaps and its conversations in this course only), `requestDiagnostic` (an `ask` job → `out/diagnostic.json`; nothing on the study record changes until answered), `DiagnosticPlan` (zod: 1–4 hypotheses, 2–4 multiple-choice questions whose options say which hypothesis they point to — an unknown one counts for none — an exercise per hypothesis, or `singleCause` with no questions), `evaluateDiagnosticAnswers` (deterministic: most answers → high, more than any other → mixed, tie or none → inconclusive), `completeDiagnostic` (the summary on `StudyData.diagnostics`, last 20; the gap found added once; when inconclusive, the gap the student chooses; the exercise made a page behind Reveal; `diagnostic_completed` logged). UI: course page **Run diagnostic** per concept (`src/components/sources/StudyTools.tsx`), `DiagnosticRunner` (one question at a time, nothing revealed until the end, then the gap and its exercise, or the choice when inconclusive). Shared `src/lib/ask-job.ts` (ask, read `out/<file>`). Tests: `tests/diagnostics.test.ts` (6: parsing and refusal, course-scoped context, algebra / substitution / inconclusive, the exercise and no duplicate gap, the chosen gap).
- [ ] FT-026 — Built and tested; **pending: a live run** (generate, attempt by hand, check the assessment speaks to the eigenvalue reasoning). `src/lib/transfer-practice.ts`: `collectFamiliarContexts` (the concept's practised pages in this course, once each, and its study summary), `requestTransferProblem` (→ `out/transfer.json` with the course's notation and only taught concepts), `TransferProblem` (zod; a solution and at least two checkpoints required), `transferSection` / `saveTransferProblem` (a page tagged `transfer`, the solution and `SectionData.transferMeta` hidden — `sectionSource(section, false)` shows neither), `assessTransferAttempt` (a render of the attempt with the solution and checkpoints → `out/assessment.json`), `applyTransferAssessment` (anything not carried over becomes a gap, not repeated). UI: **Try unfamiliar application** per concept; **Check transfer** on the page (`src/components/PageChecks.tsx`) with each checkpoint met or not. Tests: `tests/transfer-practice.test.ts` (3).
- [ ] FT-027 — Built and tested; **pending: the cross-device check** (schedule on the Mac, open the check on the iPad) and a live problem from the Mac. `src/lib/follow-up-schedule.ts` `reconcileFollowUps`, applied in `saveStudy` (every write of a study record): a misconception closing schedules a check 3 days on (`StudyData.followUps`, keyed by gap and correction time, so two devices make one), reopening dismisses its pending check. `src/lib/follow-ups.ts`: `dueFollowUps(rows, now)`, `materializeFollowUp` (a fresh problem on the same reasoning, told the earlier checks' wording to avoid), `saveFollowUpProblem` (a page in the course's "Follow-up checks" notebook, linked by `SectionData.followUp`), `applyAttempt` / `recordFollowUpAttempt` (on your own → passed, one more check in 14 days; a hint or a look at the solution first → assisted, another in 3 days; not solved → failed, the gap open again). On the page: record the attempt (`FollowUpRecord`; whether the solution was opened first is tracked by the page's Reveal). Course page: the checks that are due, **Make the problem**. Tests: `tests/follow-ups.test.ts` (3: day-0 correction → day-3 check, idempotent, dismissed when reopened; due only from its day; passed / assisted / failed; end to end on the record including the failure reopening the gap and a new check after correcting it again).

[Previous step](41-practice-from-mistakes-and-section-hints.md) · [Next step](43-course-exams-and-method-marks.md)
