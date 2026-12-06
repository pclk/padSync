# 43 · Course exams and method marks

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step builds course-wide exam preparation and authentic handwritten exam grading on top of the course pipeline, study record, and practice infrastructure from earlier steps:
- **Step 35** ([35-notebook-recovery-and-practice-layers.md](35-notebook-recovery-and-practice-layers.md)) provides separate handwriting layers (`FT-037`) so learners can re-attempt exam papers cleanly.
- **Step 40** ([40-writable-problem-sheets-and-weekly-references.md](40-writable-problem-sheets-and-weekly-references.md)) established writable problem scratchpads with hidden solutions (`FT-035`) and concept-organized weekly references (`FT-036`).
- **Step 42** ([42-diagnostics-and-spaced-follow-up.md](42-diagnostics-and-spaced-follow-up.md)) enriched `StudyData` with prerequisite diagnostics, transfer checks, and misconception follow-ups that feed directly into weak-area weighting for exams.

Build in order:
1. **FT-020** generates a course-scoped, multi-week exam from the complete course history (conversations, notebook work, sources, past attempts, cards/review history) and produces a post-submission topic-revisit breakdown.
2. **FT-023** layers timed mock-paper rules (course exam structure, countdown timer, permitted materials such as formula sheets, and strict feedback withholding until submission) onto the exam runner.
3. **FT-024** adds rubric-based method-mark grading for handwritten working so partial credit is awarded per step and feedback pinpoints the first incorrect step.

## Existing Foundations & Key Files

- [src/lib/types.ts](../../src/lib/types.ts) — `CourseData` (`concepts`, `weeks`, `stats`, `assessments`), `SectionData` (`solution`, `timeLimitMinutes`, `marks`, `tags`, `blocks`, `sources`), `StudyData`, `CardData`, `CardStateData`, `PadEvent`.
- [src/lib/schema.ts](../../src/lib/schema.ts) — `sectionSchema` already supports `solution`, `timeLimitMinutes`, `marks`, `tags`, `kind: "problem"`, and `blocks` (`markdown`, `space`, `image`, `steps`, `callout`).
- [src/lib/priority.ts](../../src/lib/priority.ts) — `priorities`, `importance`, `urgency`, `mastery` (ranks course concepts by exam weight, upcoming assessments, card recall, and dialogue mastery).
- [src/lib/study.ts](../../src/lib/study.ts) — `courseStudy`, `courseOf`, `dialogueMastery`, `studyForCards`.
- [src/lib/sources.ts](../../src/lib/sources.ts) — `courseNotebooks`, `courseSources` (enumerates all notebooks and source files within a course folder).
- [src/lib/cards.ts](../../src/lib/cards.ts) — `liveCards`, `cardStates`, `promptsOf` (review history and lapse counts per concept).
- [src/lib/export.ts](../../src/lib/export.ts) — `sectionPng` (renders content + typed notes + Pencil ink for grading), `sectionSource` (`includeSolution` toggle), `sectionStats`.
- [src/lib/context.ts](../../src/lib/context.ts) and [src/lib/bundle.ts](../../src/lib/bundle.ts) — `MAX_BUNDLE_BYTES`, `MAX_BUNDLE_FILES`, `fileBytes`, `BundleFile`.
- [src/lib/concept-cards.ts](../../src/lib/concept-cards.ts) — reference pattern for rendering handwriting (`handwriting()`), bundling course context under `MAX_BUNDLE_BYTES`, submitting an `ask` job, and applying returned `out/*.json`.
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) and [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) — editor chrome, section list, and side-panel tabs where exam mode timer, permitted sheet viewer, and submission controls attach.
- [src/components/StudyBlocks.tsx](../../src/components/StudyBlocks.tsx) — `RevealChip` and hidden-answer rendering patterns.
- [tests/priority.test.ts](../../tests/priority.test.ts), [tests/study.test.ts](../../tests/study.test.ts), [tests/schema.test.ts](../../tests/schema.test.ts).

---

## FT-020 · Exam mode from the complete course history

**After issue fixes · Exam preparation** — Environment & input: Course-scoped history and AI generation | Related issues: None listed.

### User & System Goal
Assemble a course-wide practice exam drawing across *all* weeks of a single course—synthesizing its conversations, notebook work, source materials, past attempts, and spaced-repetition review history—weighted toward inferred weak areas while keeping other courses strictly excluded. After the learner submits the exam, display a clear breakdown of which topics/concepts to revisit, linked to their course pages.

### Codebase Integration Points
- **Course-scoped aggregation**: Use `courseNotebooks(courseId)` and `courseSources(courseId)` ([src/lib/sources.ts](../../src/lib/sources.ts)), `courseStudy(courseId)` ([src/lib/study.ts](../../src/lib/study.ts)), `liveCards` / `cardStates` ([src/lib/cards.ts](../../src/lib/cards.ts)) filtered to notebooks inside `courseId`, and `priorities` ([src/lib/priority.ts](../../src/lib/priority.ts)) to compute per-concept mastery, open gaps, card lapses, and week coverage.
- **Exam notebook representation**: Create a dedicated notebook inside the course folder (`folderId: courseId`) with a new optional `exam?: ExamMeta` field on `NotebookData` ([src/lib/types.ts](../../src/lib/types.ts)), where each question is a `SectionEntity` (`kind: "problem"`, `marks`, `timeLimitMinutes`, `solution`, `tags: [conceptId, \`w${week}\`]`).
- **Job execution**: Queue an `ask` job to `/api/jobs` (`notebookId: courseId`, `options: { allowEdits: true }`) with a bounded course-history bundle (`course-profile.json`, `weak-areas.json`, `week-summaries.md`, `recent-discussions.txt`), asking the agent to emit `out/exam.json` conforming to a strict Zod exam payload schema.

### Architecture, Data Model & Edge Cases
- **Exam metadata (`NotebookData.exam`)**:
  ```ts
  export interface ExamQuestionMeta {
    sectionId: string;
    conceptIds: string[];
    week?: number;
    marks: number;
    rubric?: MethodRubricStep[]; // populated for FT-024
  }
  export interface ExamMeta {
    courseId: string;
    mode: "practice" | "timed-mock";
    createdAt: number;
    submittedAt?: number;
    durationMinutes?: number;
    startedAt?: number;
    permittedMaterials?: { label: string; notebookId?: string; sourceId?: string; contentMd?: string }[];
    questions: ExamQuestionMeta[];
    summary?: {
      totalAwarded: number;
      totalMarks: number;
      revisit: { conceptId: string; label: string; week?: number; reason: string; notebookId?: string; sectionId?: string }[];
    };
  }
  ```
- **Strict course scoping & budget control**:
  - Never pull notebooks, cards, study rows, or chat threads outside `courseId`. Enforce this in a pure `gatherCourseExamContext(courseId)` helper and test it with a two-course fixture.
  - A full semester’s course history can easily exceed `MAX_BUNDLE_BYTES`. Summarize deterministically in priority order: (1) concept tree + weeks + `priorities()` output, (2) open gaps/misconceptions and high-lapse cards, (3) condensed per-week Reference headings/objectives, (4) most recent conversation excerpts trimmed from oldest, keeping total bytes safely under `MAX_BUNDLE_BYTES`.
- **Post-submission revisit report**:
  - Group question outcomes by `conceptId` and week. Any concept scoring below threshold (e.g., <75% of marks) or exhibiting a recurring misconception appears in `summary.revisit`, sorted by mark loss + course priority, with direct navigation links to the corresponding Reference section (`doc: \`${code}/w${week}/reference\``).
- **Edge cases**:
  - *Sparse history*: A course with Reference pages but zero chats/cards must still generate a balanced multi-week exam using `CourseData.stats` and week coverage.
  - *Cross-device sync*: Storing `ExamMeta` on `NotebookData` (and question marks/solutions on `SectionData`) means an exam generated on Mac can be written with Apple Pencil on iPad and submitted from either device.

### Step-by-Step Implementation Plan
1. **Types & context builder (`src/lib/types.ts`, `src/lib/exams.ts`)**:
   - Add optional `exam?: ExamMeta` to `NotebookData` in [src/lib/types.ts](../../src/lib/types.ts).
   - Implement `gatherCourseExamContext(courseId)` in `src/lib/exams.ts` aggregating multi-week sources, notebooks, cards/lapses, study records, and recent threads strictly within `courseId`, respecting `MAX_BUNDLE_BYTES`.
   - Define Zod schemas for `out/exam.json` and `createExamNotebook(courseId, parsedExam)` writing the notebook and question sections atomically via `putEntities`.
2. **Submission & revisit analysis (`src/lib/exams.ts`)**:
   - Implement `submitExam(notebookId, grades)` computing per-concept scores, generating `summary.revisit` with Reference section links, persisting `submittedAt` and `summary` on `NotebookData.exam`, and logging an `exam_submitted` event.
3. **UI integration**:
   - Add **Start course exam** in [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx) (and Library course folder header) with options for included weeks and focus on weak areas.
   - Add an Exam Review panel in [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) displaying post-submission scores and clickable **Topics to revisit** links.
4. **Tests (`tests/exams.test.ts`)**:
   - Seed two distinct courses across 3+ weeks with weak areas in Course A; assert `gatherCourseExamContext` excludes all Course B artifacts, includes multi-week Course A concepts and weak areas, and produces a valid `summary.revisit` after submission.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/exams.test.ts`:
  - Two-course, multi-week fixture → assert Course B concepts/chats/cards never appear in the exam context or generated exam.
  - Assert generated exam spans multiple weeks and includes inferred weak areas (open gaps / low mastery).
  - Assert post-submission `summary.revisit` lists weak/missed concepts with valid navigation targets.

---

## FT-023 · Timed course-format mock papers

**After issue fixes · Exam preparation** — Environment & input: Course paper format and permitted resources | Related issues: None listed.

### User & System Goal
Simulate real exam conditions by matching a course’s paper format (question count, section structure, mark distribution, duration) and permitted materials (e.g., formula sheet, single reference sheet), enforcing a countdown timer and strictly withholding solutions, hints, and grading feedback until the learner submits (or time expires).

### Codebase Integration Points
- **Course exam rules**: Store optional `examFormat?: CourseExamFormat` on `CourseData` ([src/lib/types.ts](../../src/lib/types.ts))—populated from admin/syllabus sources in the pipeline or edited in course settings—specifying `{ durationMinutes, questionCount, sections?: { title, count, marksEach }[], permittedMaterials: { label, kind: "formula-sheet" | "reference-sheet" | "notes", notebookId?, sourceId?, contentMd? }[] }`.
- **Editor & SidePanel lockdown**: In [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx), [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx), and [src/components/StudyBlocks.tsx](../../src/components/StudyBlocks.tsx), check `isActiveTimedExam(notebook.data.exam)` (`mode === "timed-mock" && startedAt && !submittedAt`). While active:
  - Hide solution reveal controls (`RevealChip` / solution drawer), hide Ask AI / Hint / Dialogue actions (or gate them with an explicit "End exam early" confirmation), and display a compact countdown timer + **Permitted materials** drawer (e.g., formula sheet) + **Submit paper** button.
- **Permitted formula sheet**: Allow attaching a course formula sheet (either an existing notebook/PDF, a Step 44 `FT-039` compact reference sheet, or Markdown/LaTeX `contentMd`) accessible in a read-only split/modal view during the timed paper without leaving the exam.

### Architecture, Data Model & Edge Cases
- **Timer persistence & drift resistance**:
  - Record `startedAt: number` (epoch ms) and `durationMinutes` on `NotebookData.exam` so reloading the tab, switching devices, or backgrounding the iPad does not reset the clock. Compute remaining time as `Math.max(0, startedAt + durationMinutes * 60_000 - now)`.
  - Support an explicit **Pause** only if allowed by paper settings (default off for strict mock mode), storing accumulated `pausedMs`.
  - When remaining time reaches `0`, automatically trigger submission (locking new edits on the exam attempt or snapshotting the working at deadline) and transition to the grading/feedback phase.
- **Feedback withholding invariant**:
  - Enforce withholding at *both* the data/prompt layer and the UI layer: while `!submittedAt`, `sectionSource(section, false)` is used everywhere, no grading results are rendered, and `StudyBlocks` hides reveal toggles when `lockAnswers` is true.
  - Once `submittedAt` is set (and grading completes), reveal per-question feedback, solutions, and the topic-revisit summary simultaneously.
- **Edge cases**:
  - *Unanswered questions at timeout*: Submitting with blank pages must still succeed cleanly, awarding 0 marks for blank questions and showing their reference solutions.
  - *Accidental navigation away*: Keep the exam session resumable from the Library with its live remaining timer until submitted or expired.
  - *Exact paper structure*: Validate generated mock papers against `CourseExamFormat` (e.g., 6 questions totaling the configured marks) before starting the timer.

### Step-by-Step Implementation Plan
1. **Format schema & timer state (`src/lib/types.ts`, `src/lib/exams.ts`)**:
   - Add `CourseExamFormat` to `CourseData` and timer/permitted-material fields to `ExamMeta`.
   - Implement `startTimedExam(notebookId, now)`, `remainingExamMs(exam, now)`, `isActiveTimedExam(exam)`, and `canRevealFeedback(exam)` in `src/lib/exams.ts`.
   - Update exam generation prompt/validator to enforce `questionCount`, section breakdown, and `durationMinutes`.
2. **Exam mode UI (`src/components/ExamBar.tsx`, `src/components/NotebookEditor.tsx`, `src/components/SidePanel.tsx`, `src/components/StudyBlocks.tsx`)**:
   - Build `ExamBar` showing the countdown timer, question progress, **Formula sheet** toggle (rendering permitted materials inline in a read-only drawer), and **Submit paper** button.
   - Thread `lockAnswers={isActiveTimedExam(notebook.data.exam)}` into section rendering so `RevealChip` and AI help are suppressed until `submittedAt` is set.
   - On submission (manual or timeout), unlock feedback and trigger grading.
3. **Tests (`tests/exams.test.ts`)**:
   - Test a 6-question timed paper fixture with attached formula sheet: verify `isActiveTimedExam` is true and `canRevealFeedback` is false before submission, verify timer persists across reload via `startedAt`, verify timeout auto-submits, and verify feedback unlocks immediately after submission.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/exams.test.ts`:
  - Assert a 6-question timed mock paper matches the configured question count, duration, and permitted formula sheet.
  - Assert `canRevealFeedback(exam)` is `false` throughout the active timer and becomes `true` only after `submitExam` (or timer expiration).
- **Manual UI check**: Start a 6-question timed paper with a formula sheet in the browser, verify the formula sheet opens read-only, verify solutions/AI hints are inaccessible while the timer runs, click **Submit**, and confirm feedback and solutions appear immediately.

---

## FT-024 · Method marks for handwritten working

**After issue fixes · Exam preparation** — Environment & input: Legible working and a reference rubric | Related issues: None listed.

### User & System Goal
Grade handwritten working step by step against a course marking scheme (e.g., `M1` method marks, `A1` accuracy marks, `B1` independent marks), awarding partial credit for valid setup/methods even when an arithmetic or sign error occurs later, and explicitly identifying the *first incorrect step* with clear explanations of awarded and lost marks.

### Codebase Integration Points
- **Handwriting capture**: Reuse `sectionPng(section, el, 2)` ([src/lib/export.ts](../../src/lib/export.ts)) or headless stroke rasterization (as in `handwriting()` in [src/lib/concept-cards.ts](../../src/lib/concept-cards.ts), which paints `liveChildren<StrokeEntity>(section.id, "stroke")` onto a canvas using `paintStrokes` from `src/ink/render.ts`) so grading works both when the section is mounted and when grading a multi-page exam offscreen.
- **Rubric & grading job**: Submit an `ask` job to `/api/jobs` attaching each question’s rendered working (`q01-work.png`), the question text (`q01-prompt.md`), and the reference marking scheme (`q01-rubric.json`), instructing the agent to transcribe the learner’s steps and emit `out/grades.json`.
- **Multi-model verification (optional/configurable)**: Note that chat/job leads have access to the agent harness ([docs/developer/09-chat-and-voice.md](../../docs/developer/09-chat-and-voice.md)); for exam grading, keep grading deterministic and structured via `out/grades.json` without mandatory sub-agent overhead unless enabled.

### Architecture, Data Model & Edge Cases
- **Marking scheme & grade schema (`src/lib/method-marks.ts`)**:
  ```ts
  export interface RubricCriterion {
    id: string;
    /** e.g. "M1", "A1", "B1" */
    code: string;
    marks: number;
    description: string;
    /** Whether this mark can still be earned via follow-through after an earlier arithmetic slip */
    followThrough?: boolean;
  }
  export interface GradedStep {
    stepNumber: number;
    transcribed: string;
    status: "correct" | "error" | "missing";
    criterionIds: string[];
    explanation: string;
  }
  export interface QuestionGrade {
    sectionId: string;
    awarded: number;
    maxMarks: number;
    firstErrorStep: number | null;
    criteria: { id: string; code: string; awarded: number; maxMarks: number; reason: string }[];
    steps: GradedStep[];
    summary: string;
    legibilityWarning?: string;
  }
  ```
- **Grading invariants**:
  - **Arithmetic sanity**: Code (not the LLM) clamps each criterion’s `awarded` to `[0, criterion.marks]`, sums `awarded = sum(criteria.awarded)`, and verifies `awarded <= maxMarks`.
  - **First-error identification**: Verify that whenever `awarded < maxMarks` and at least one step has `status === "error"`, `firstErrorStep` points to the lowest `stepNumber` with `status === "error"` (recomputed deterministically if the model omits or misnumbers it).
  - **Follow-through / method marks**: Prompt explicitly instructs the grader to award method (`M`) marks for a correct setup/formula/substitution even if a subsequent sign or arithmetic error causes accuracy (`A`) marks to be lost.
- **Edge cases**:
  - *Illegible or ambiguous handwriting*: If the grader cannot read a line reliably, require it to set `legibilityWarning` and quote the ambiguous region rather than guessing wrong and silently docking marks; allow the learner to edit/clarify the transcription and re-grade.
  - *Blank page*: Detect zero live strokes and zero typed textboxes before calling the bridge; immediately return 0 marks with all rubric criteria marked missing, saving an LLM round trip.
  - *Combined ink + typed notes*: Include both `StrokeEntity` ink and `TextBoxEntity` notes in the rendered working image and `sectionSource` so hybrid solutions are graded completely.
  - *Practice layers (Step 35)*: When multiple attempt layers exist (`FT-037`), grade only the active/submitted attempt layer, not hidden prior attempts.

### Step-by-Step Implementation Plan
1. **Rubric & grade parser (`src/lib/method-marks.ts`)**:
   - Define Zod schemas for `RubricCriterion`, `QuestionGrade`, and `out/grades.json`.
   - Implement `normalizeQuestionGrade(raw, rubric)` enforcing mark bounds, summing totals, and deterministically deriving/verifying `firstErrorStep`.
   - Implement `renderWorkingForGrading(section)` reusing `paintStrokes` + typed textboxes/blocks (with `MAX_BUNDLE_BYTES` budgeting across multi-question exams).
2. **Grading job runner (`src/lib/method-marks.ts` & `src/lib/exams.ts`)**:
   - Implement `gradeExamWorking(notebookId)` that short-circuits blank questions, bundles rendered working + rubrics, submits an `ask` job, parses `out/grades.json`, persists per-question `QuestionGrade` on `NotebookData.exam`, and feeds totals into `submitExam`’s revisit report (`FT-020`).
3. **Feedback UI (`src/components/MethodMarkBreakdown.tsx`)**:
   - Render per-question mark badges (`M1 ✓`, `A1 ✗`), highlight the **First incorrect step** callout, show transcribed steps with explanations of awarded and lost marks, and display any `legibilityWarning` with a **Clarify & re-grade** option.
4. **Tests (`tests/method-marks.test.ts`)**:
   - Test a fixture with a correct setup (`M1`, `M1`) followed by a sign error in step 3 losing `A1`: assert `awarded === 2` out of `3`, `firstErrorStep === 3`, and criterion explanations distinguish awarded method marks from the lost accuracy mark.
   - Test mark clamping (LLM tries to award `3/2`), blank-page short-circuiting, and legibility-warning propagation.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/method-marks.test.ts tests/exams.test.ts`:
  - Assert that a correct setup followed by a sign error awards the setup method marks (`M` criteria), withholds the final accuracy mark (`A` criterion), and reports `firstErrorStep` pointing to the sign-error step.
  - Assert total marks equal the sum of clamped criterion marks and blank pages short-circuit to `0`.
- **Manual / bridge verification**: Write a legible worked solution with an intentional sign error on an exam question (web or iPad Pencil), submit the exam, and verify the returned breakdown awards method marks and accurately flags the first incorrect step.

---

## Step-Wide Verification Gate

Run before marking Step 43 complete:
```bash
npm run typecheck
npm run lint
npm test
npx vitest run tests/exams.test.ts tests/method-marks.test.ts tests/priority.test.ts tests/study.test.ts tests/schema.test.ts
```
For cross-device exam sync (generate on Mac, write on iPad, submit and view revisit breakdown), run `npm run build` and verify via `npm run check:devices` against `npm run serve:devices`.

## Handoff

Verification run (2026-12-05): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (1,627 tests, 1 skipped; `tests/startup-imports.test.ts` ✓ — the exam clock is split from the zod-using exam code); `npx vitest run tests/exams.test.ts tests/method-marks.test.ts` ✓ (5 + 5); `npm run build` ✓; `npm run check:ios-renderer` ✓. No live model run; the timed paper wasn't sat by hand in a browser or on the iPad.

- [ ] FT-020 — Built and tested; **pending: a live run** on a real course (generate, sit, submit, follow a revisit link). `src/lib/exams.ts`: `gatherCourseExamContext` (this course only: profile with concepts, weeks, stats and format; weak areas from open gaps and cards forgotten twice or more; Reference headings and objectives; recent conversations — in that order within a budget), `requestExam` (→ `out/exam.json`), `ExamPayload` / `parseExam` (zod; each question's marking scheme must add up to its marks), `createExamNotebook` (a notebook in the course, a `problem` page per question with marks, concept and week tags; `NotebookData.exam` with the questions, schemes and — for a timed paper — duration and permitted materials), `submitExam` (per-concept marks; under 75% or an open misconception → **Topics to revisit**, most marks lost first, linked to the concept's Reference page; `exam_submitted` logged; submitted once). UI: course page **Start course exam** (`StudyTools.tsx` `ExamStart`), the notebook's `ExamBar` (`src/components/ExamBar.tsx`) with the score and topics after submitting. Tests: `tests/exams.test.ts` (two courses, three weeks: nothing of the other course, the weak areas in, the budget kept; the revisit report with its link).
- [ ] FT-023 — Built and tested; **pending: the manual UI check** (sit a 6-question timed paper with a formula sheet in the browser: materials open read-only, no solutions or AI while it runs, Submit shows feedback). `CourseData.examFormat` (duration, question count, sections, total marks, permitted materials; set from the course page's **Paper format**), `matchesFormat` (a timed paper must match it or isn't made), `src/lib/exam-clock.ts` (`remainingExamMs` from `startedAt` kept in the notebook, `isActiveTimedExam`, `canRevealFeedback`), `startTimedExam`, `expireIfDue` (time up → submitted, blank questions 0). While a timed paper runs: no Reveal (`FeedbackContext` in `SectionView.tsx`), no prompts or hints (`NotebookEditor.tsx`), the chat replaced by a notice (`SidePanel.tsx` `aiLocked`); `ExamBar` has Start, the countdown, Permitted materials (read only) and Submit paper. Tests: the 6-question paper matches the format and wrong counts or schemes are refused; the clock survives a reopen; feedback stays locked until the deadline submits it, then unlocks; a practice exam shows feedback any time.
- [ ] FT-024 — Built and tested; **pending: a live grading run** (a legible worked solution with an intentional sign error, on the web or with the Pencil). `src/lib/method-marks.ts` (types in `method-mark-types.ts`): `RubricCriterionSchema` (M/A/B codes), `normalizeQuestionGrade` (each criterion clamped to its marks, every criterion present, the total their sum, `firstErrorStep` the lowest step marked error — recomputed, whatever the model said), `blankGrade` / `isBlank` (no ink on the graded layer and no typed note → 0 without a job), `gradedStrokes` (the active handwriting layer only), `renderWorkingForGrading` (ink and typed notes on white), `gradeExamWorking` (`qNN-prompt.md`, `qNN-work.jpg`, `qNN-rubric.json` → `out/grades.json`; method marks for a right setup after a later slip; illegible lines reported, not guessed), `parseGrades`. Submitting a paper starts the grading; when it returns, the grades complete the submission. `MethodMarkBreakdown` per question: M1 ✓ / A1 ✗ badges, the first incorrect step, each mark's reason, any legibility warning. Tests: `tests/method-marks.test.ts` (M1, M1 then a sign error at step 3: 2/3 with the first error at 3 though the model said 4; clamping and a missing criterion; legibility; a blank page graded without the Mac; a typed note counts as an attempt).

[Previous step](42-diagnostics-and-spaced-follow-up.md) · [Next step](44-study-exports-and-daily-sessions.md)
