# 44 · Study exports and daily sessions

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step completes the approved feature set by pairing two high-utility printable PDF exports with an AI-guided daily study orchestrator:
- **Step 19** ([19-notebook-export-fidelity-and-memory.md](19-notebook-export-fidelity-and-memory.md)) fixed whole-notebook PDF export completeness, HTML lesson rendering in `PrintNotebook`, tall-textbox cropping, and bounded export memory (`PS-025`, `PS-026`, `PS-027`, `PS-030`).
- **Step 37** ([37-citation-navigation-and-evidence-checks.md](37-citation-navigation-and-evidence-checks.md)) established source citations and course-evidence lookup (`FT-017`, `FT-028`, `FT-029`).
- **Steps 41–43** ([41-practice-from-mistakes-and-section-hints.md](41-practice-from-mistakes-and-section-hints.md), [42-diagnostics-and-spaced-follow-up.md](42-diagnostics-and-spaced-follow-up.md), [43-course-exams-and-method-marks.md](43-course-exams-and-method-marks.md)) populated the course with mistake worksheets, diagnostics, delayed misconception checks, and course exams that a daily session can schedule.

The three features here share a focus on *real-world study ergonomics*:
1. **FT-038** exports a paper-friendly self-test workbook from inferred weak areas—hiding prior ink, allocating generous pencil writing space, and appending a matching numbered answer key on separate pages.
2. **FT-039** composes selected formulas, text, and lassoed diagrams into a compact, printable exam reference sheet that strictly fits the course’s permitted page count.
3. **FT-040** sequences the day’s study activities from course history (due cards, delayed misconception checks, high-priority concepts, open gaps) and automatically retrieves relevant course evidence when the learner asks a question inside an activity.

Verify printable constraints on both export types. For the daily session, follow a suggested activity through automatic retrieval, attempt, and recorded outcome.

## Existing Foundations & Key Files

- [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) — `buildPdf`, `sectionPages`, `notebookPdf`, `PdfPage` (PDF-1.4 writer with per-page `MediaBox` in PDF points `PT = 0.75`).
- [src/lib/export.ts](../../src/lib/export.ts) — `sectionPng` (`RenderOmit` options for omitting notes/images), `sectionSource`.
- [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) — `PrintSection`, `notebooksPdf` (offscreen React rendering + sequential PDF page capture).
- [src/lib/blocks.ts](../../src/lib/blocks.ts) — `maskAnswers`, `studyBlockMarkdown` (strips hidden answers/solutions from question blocks).
- [src/lib/page-images.ts](../../src/lib/page-images.ts) — `cropImage`, `encodeImage`, `imageBox`, `lassoImages` (cropped/lassoed figure data URLs).
- [src/lib/priority.ts](../../src/lib/priority.ts) — `priorities`, `ConceptPriority` (ranks course concepts by importance × urgency × (1 − mastery)).
- [src/lib/study.ts](../../src/lib/study.ts) — `courseStudy`, `officeHours`, `dialogueMastery`.
- [src/lib/cards.ts](../../src/lib/cards.ts) — `buildQueue`, `liveCards`, `cardStates` (due & new review counts).
- [src/lib/sources.ts](../../src/lib/sources.ts) — `courseNotebooks`, `courseSources`.
- [src/lib/context.ts](../../src/lib/context.ts) and [src/lib/source-files.ts](../../src/lib/source-files.ts) — bundle construction and course source attachment helpers.
- [src/components/Library.tsx](../../src/components/Library.tsx) and [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx) — library and course dashboards.
- [docs/study.md](../../docs/study.md), [docs/cards.md](../../docs/cards.md), [docs/pipeline.md](../../docs/pipeline.md).
- [tests/priority.test.ts](../../tests/priority.test.ts), [tests/study.test.ts](../../tests/study.test.ts), [tests/page-images.test.ts](../../tests/page-images.test.ts).

---

## FT-038 · Printable self-test workbook for pencil practice

**After issue fixes · Export** — Environment & input: Course history, questions and printable PDF output | Related issues: None listed.

### User & System Goal
Generate a clean, paper-friendly PDF workbook targeting the learner’s inferred weak areas in a course so they can practise with a physical pencil on printed paper. Every question page must hide previous ink and solutions, provide explicit blank/ruled writing space, keep diagrams legible at print resolution, and pair with a separate, matching-numbered answer key at the back of the packet.

### Codebase Integration Points
- **Weak-area selection**: Use `priorities` ([src/lib/priority.ts](../../src/lib/priority.ts)), `courseStudy` ([src/lib/study.ts](../../src/lib/study.ts)) (open gaps, unresolved/recent misconceptions, due follow-ups from Step 42), and high-lapse cards/problems from `courseNotebooks` ([src/lib/sources.ts](../../src/lib/sources.ts)) to select existing course questions or generate fresh weak-area questions.
- **PDF generation**: Reuse `buildPdf` ([src/lib/pdf-export.ts](../../src/lib/pdf-export.ts)) and the offscreen sequential rendering pattern in [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (respecting Step 19’s bounded-memory one-page-at-a-time rendering).
- **Answer masking**: Reuse `maskAnswers` ([src/lib/blocks.ts](../../src/lib/blocks.ts)) and omit `SectionData.solution` and all `StrokeEntity` / `TextBoxEntity` annotations on question pages.

### Architecture, Data Model & Edge Cases
- **Print geometry (A4 / US Letter)**:
  - Unlike `notebookPdf` (which sizes each page to `PAGE_WIDTH = 1376` CSS px), a printable workbook must target standard paper dimensions—default A4 (`595.28 × 841.89 pt`, i.e., `794 × 1123` CSS px at 96 dpi, rasterized at 2–3× for crisp ~200–300 dpi print output) or US Letter (`612 × 792 pt`) selectable by the user, with safe print margins (≥ 14 mm / 40 pt) and pure white backgrounds (`#ffffff`).
  - **No ink, no spoilers on question pages**: Question pages render only the numbered prompt (`Q1`, `Q2`, …), any embedded diagrams (scaled to fit within printable width while preserving aspect ratio and legibility), and an explicit ruled/blank writing box sized from the question’s `space` or `marks` (e.g., minimum 180–360 CSS px per question; never splitting a diagram across a page break).
  - **Separate answer key**: Insert a hard page break after the final question page, add an **Answer Key** header, and render solutions keyed by identical question numbers (`Q1`, `Q2`, …) with concept/source citations.
- **Data structure (`src/lib/workbook-export.ts`)**:
  ```ts
  export interface WorkbookQuestion {
    number: number; // 1-based, shared between question page and answer key
    conceptId?: string;
    title?: string;
    marks?: number;
    blocks: Block[]; // masked on question pages
    solutionMd: string; // rendered only in answer key
    writingSpacePx: number;
    cite?: string;
  }
  export interface WorkbookOptions {
    paper: "a4" | "letter";
    maxQuestions: number;
    template: "plain" | "lines" | "grid" | "dots";
    includeAnswerKey: boolean;
  }
  ```
- **Edge cases**:
  - *Tall diagrams or multi-part questions*: Paginate cleanly so a question + its diagram fit on a single page (scaling down only if taller than printable height, with a minimum legibility floor) and never leak solution text onto question pages.
  - *HTML-page sections*: If a question originates from a `SectionData.html` Reference section, strip `<details>` / solution blocks (`.solution`, `data-solution`) when building the question page and extract them into `solutionMd`.
  - *Zero weak areas*: If no gaps/lapses exist yet, fall back to top-priority concepts by `importance` × `urgency` and note this in the export dialog.

### Step-by-Step Implementation Plan
1. **Workbook assembly & pagination (`src/lib/workbook-export.ts`)**:
   - Implement `selectWorkbookQuestions(courseId, opts)` pulling weak-area problems (and optionally requesting fresh questions via an `ask` job if the course has fewer than requested).
   - Implement `paginateWorkbook(questions, paperSize)` computing deterministic question-page assignments and separate answer-key page assignments, guaranteeing matching 1..N numbering and zero solution content on question pages.
2. **Printable renderer (`src/components/PrintWorkbook.tsx`)**:
   - Render each paginated sheet offscreen one page at a time at 2×/3× scale (with KaTeX math, legible diagrams, and ruled/blank writing space, and zero `StrokeEntity` ink), convert to `PdfPage`, and assemble via `buildPdf` ([src/lib/pdf-export.ts](../../src/lib/pdf-export.ts)).
3. **UI trigger**:
   - Add **Export printable workbook** in [src/components/sources/SourcesView.tsx](../../src/components/sources/SourcesView.tsx) and the course folder menu in [src/components/Library.tsx](../../src/components/Library.tsx), with paper size (A4/Letter), question count, and writing-space template controls, downloading via [src/lib/download.ts](../../src/lib/download.ts).
4. **Tests (`tests/workbook-export.test.ts`)**:
   - Verify question selection prioritizes weak areas and strips all prior ink and `solution` text from question pages.
   - Verify question numbering `1..N` matches answer-key numbering `1..N` exactly, and that answer-key pages start strictly after the last question page.
   - Verify output PDF has valid `%PDF-1.4` header, expected `/Count`, and A4/Letter `/MediaBox` dimensions.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/workbook-export.test.ts`:
  - Assert no solution strings or prior strokes appear in the question-page render payload.
  - Assert every question number `1..N` has a matching entry in the separate answer key, and writing space height is ≥ minimum threshold for every question.
  - Assert exported PDF page count equals `questionPages.length + answerKeyPages.length` with standard A4/Letter `MediaBox`.
- **Manual print check**: Export a sample packet containing equations and a diagram, open in Preview / print to PDF, and verify comfortable pencil writing space, sharp diagram legibility, and separate matching answer-key numbering.

---

## FT-039 · Build a compact exam reference sheet

**After issue fixes · Export** — Environment & input: Selected source material and the course’s exam rules | Related issues: None listed.

### User & System Goal
Let the learner curate selected formulas, text snippets, and lassoed diagrams from their course into a dense, readable, printable exam cheat sheet / reference sheet that strictly fits within the course’s permitted page count (e.g., 1 double-sided sheet = 2 pages).

### Codebase Integration Points
- **Course exam rules**: Read default permitted page count from `CourseData.examFormat` (introduced in Step 43 `FT-023`, e.g., `maxPages: 2`) while allowing manual override (1, 2, 4 pages; A4/Letter; portrait/landscape).
- **Item capture**: Reuse lasso figure cropping (`cropImage` / `encodeImage` in [src/lib/page-images.ts](../../src/lib/page-images.ts)) and text/formula selection from notebooks and Reference sections so users can click **Add to reference sheet** from a lasso selection, a study block/callout, or the Reference sheet builder.
- **PDF writer**: Reuse `buildPdf` ([src/lib/pdf-export.ts](../../src/lib/pdf-export.ts)) with fixed A4/Letter `MediaBox` and high-DPI rasterization (2–3×) for sharp small-font LaTeX and diagrams.

### Architecture, Data Model & Edge Cases
- **Sheet document model (`src/lib/reference-sheet.ts`)**:
  ```ts
  export type SheetItem =
    | { id: string; kind: "formula"; title?: string; latex: string; note?: string; source?: { notebookId: string; sectionId: string } }
    | { id: string; kind: "text"; title?: string; markdown: string; source?: { notebookId: string; sectionId: string } }
    | { id: string; kind: "figure"; title?: string; src: string; width: number; height: number; caption?: string; source?: { notebookId: string; sectionId: string } };

  export interface ReferenceSheetConfig {
    courseId: string;
    title: string;
    paper: "a4" | "letter";
    orientation: "portrait" | "landscape";
    maxPages: number; // e.g. 2 for 1 double-sided sheet
    columns: 2 | 3 | 4;
    fontSizePt: number; // e.g. 7–11 pt
    marginMm: number;
    items: SheetItem[];
  }
  ```
- **Strict page-limit enforcement**:
  - Lay out items into multi-column fixed-size print pages (`columns` per page, tight card/divider styling, KaTeX math rendering, figures constrained to column width).
  - Measure actual rendered overflow before export:
    - If content fits within `maxPages`, export cleanly and display `Fits: K / maxPages pages`.
    - If content overflows `maxPages`, **block silent overflow**: show exact overflow count/items, offer one-click **Auto-fit** (progressively tightening font size down to a readable floor, e.g., 6.5 pt, increasing columns 2→3, or scaling figures down to a legibility floor), or let the learner trim/reorder items. Never emit a PDF with more than `maxPages` pages.
- **Persistence**: Save the sheet draft per course (in `CourseData` or a lightweight notebook/meta record) so the learner can add lassoed figures across multiple study sessions and reuse the exported sheet as a permitted material in Step 43’s timed mock papers (`FT-023`).
- **Edge cases**:
  - *Tiny illegible diagrams*: Enforce a minimum rendered width/height floor for figures during auto-fit and warn if a figure would shrink below legible size.
  - *Broken LaTeX*: Render KaTeX with `throwOnError: false` and flag any formula parse error in the builder preview before exporting.
  - *Large embedded figures*: Reuse `encodeImage` ([src/lib/page-images.ts](../../src/lib/page-images.ts)) to keep figure data URLs bounded and sync-safe.

### Step-by-Step Implementation Plan
1. **Sheet model & layout/fit engine (`src/lib/reference-sheet.ts`)**:
   - Define `SheetItem`, `ReferenceSheetConfig`, CRUD helpers, and `computeAutoFit(config, measuredHeight)` that adjusts density parameters within readability floors.
   - Enforce a hard invariant in `exportReferenceSheetPdf`: throw/reject if rendered page count exceeds `config.maxPages`.
2. **Sheet builder & print renderer (`src/components/ReferenceSheetBuilder.tsx`)**:
   - Provide a live WYSIWYG multi-page preview sized to A4/Letter aspect ratio with column guides, drag/button reorder, inline edit for formulas/text, figure scale slider, page-count badge (`2 / 2 pages`), **Auto-fit**, and **Export PDF**.
   - Wire **Add to reference sheet** into the notebook lasso action bar (capturing cropped figure via `cropImage` / `sectionPng`) and section/callout menus.
3. **Tests (`tests/reference-sheet.test.ts`)**:
   - Test composing a 2-page sheet containing equations (`$$...$$` / `\(...\)`), text, and lassoed figures.
   - Test overflow detection when items exceed `maxPages`, auto-fit convergence, and the hard guard ensuring exported PDF `/Count <= maxPages`.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/reference-sheet.test.ts`:
  - Build a 2-page reference sheet with equations and lassoed figures → assert exported PDF `/Count <= 2` and valid A4/Letter `/MediaBox`.
  - Feed oversized content exceeding 2 pages → assert overflow is flagged and export refuses to exceed `maxPages` until trimmed or auto-fitted.
- **Manual print check**: Create a two-page sheet with real LaTeX equations and lassoed figures from a course notebook, export PDF, open in Preview, and verify it stays within 2 pages and remains sharp and readable when printed.

---

## FT-040 · AI-guided daily study session

**After issue fixes · Study planning** — Environment & input: Course history, source material and available study tasks | Related issues: None listed.

### User & System Goal
Eliminate decision fatigue at the start of a study session by proposing a sequenced daily plan built from the learner’s actual course history—combining due flashcards, overdue misconception follow-ups (Step 42), high-priority concepts with open gaps, and upcoming exam prep—and letting the learner launch directly into the first task. When the learner asks a question during an activity, the AI automatically retrieves relevant course evidence without requiring the learner to manually search or attach materials.

### Codebase Integration Points
- **Activity signal sources**:
  - Due & new flashcards: `buildQueue` in [src/lib/cards.ts](../../src/lib/cards.ts) (`due` prompts + daily new allowance).
  - Overdue delayed misconception checks: `dueFollowUps` from Step 42 (`FT-027`).
  - Ranked course concepts & open gaps: `priorities` ([src/lib/priority.ts](../../src/lib/priority.ts)) and `courseStudy` ([src/lib/study.ts](../../src/lib/study.ts)).
  - Upcoming assessments: `CourseData.assessments` ([src/lib/types.ts](../../src/lib/types.ts)).
- **Automatic course evidence retrieval**:
  - Extend chat context assembly ([src/lib/context.ts](../../src/lib/context.ts), [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx), and [src/lib/source-files.ts](../../src/lib/source-files.ts)) with an automatic retriever (`retrieveCourseEvidence(courseId, query, activeConceptId)`) that searches the course’s Reference sections, `StudyData`, and indexed source snippets (using concept ID + keyword/shingle matching, reusing tokenization patterns from [bridge/pairs.ts](../../bridge/pairs.ts) or client-side term scoring) and attaches the top-K relevant passages as `evidence.md` in the chat bundle—zero manual file picking required.
- **Outcome recording**: Log activity completion (`daily_activity_completed`) via `logEvent` ([src/lib/store.ts](../../src/lib/store.ts)), update `StudyData` / `CardStateData` / `MisconceptionCheck` through their existing writers, and advance the session checklist.

### Architecture, Data Model & Edge Cases
- **Daily session plan model (`src/lib/daily-session.ts`)**:
  ```ts
  export type DailyActivityKind = "cards" | "follow-up" | "recite-gap" | "diagnostic" | "practice" | "exam-prep";
  export interface DailyActivity {
    id: string;
    kind: DailyActivityKind;
    courseId: string;
    courseCode: string;
    conceptId?: string;
    title: string;
    reason: string; // e.g., "12 due cards", "Misconception check due (3 days)", "Exam in 5 days · 2 open gaps"
    estimatedMinutes: number;
    target: { route: string; notebookId?: string; sectionId?: string; checkId?: string };
    status: "pending" | "active" | "done" | "skipped";
    completedAt?: number;
  }
  export interface DailySessionPlan {
    dateKey: string; // YYYY-MM-DD local
    createdAt: number;
    activities: DailyActivity[];
  }
  ```
- **Deterministic sequencing + optional AI refinement**:
  - Compute the baseline sequence deterministically in code so the daily session loads *instantly* and works offline:
    1. Overdue delayed misconception checks (`FT-027`) — highest retention leverage.
    2. Due flashcard queue (`FT-042` / `cards.ts`) — bounded chunk (e.g., 10–15 min).
    3. Top-priority concept with open gaps or reopened material (`priorities()` + `StudyData`).
    4. Transfer/diagnostic practice or timed exam prep when an assessment in `CourseData.assessments` is within 14 days.
  - Keep session state persisted (localStorage/Dexie `meta` keyed by `dateKey`) so reloading mid-session preserves completed/active activities.
- **Automatic retrieval pipeline**:
  - When a question is asked inside a daily session activity, `retrieveCourseEvidence` runs automatically before `sendMessage`:
    - Scores all live sections in `courseNotebooks(courseId)` (HTML Reference sections + PDF text + markdown blocks) and `StudyData` summaries against `(query, activeConceptId, relatedConcepts)`.
    - Packs the top 3–5 highest-scoring excerpts with stable source citations (`notebookId`, `sectionId`, `conceptId`, source name/page) into `course-evidence.md` under a tight byte budget (e.g., ≤ 40 KB) so it never blows `MAX_BUNDLE_BYTES`.
    - Surfaces a subtle context chip (e.g., `Auto-retrieved: 3 course passages`) so the learner can inspect which evidence was sent without having to search manually.
- **Edge cases**:
  - *No bridge online*: Deterministic plan still renders and lets the learner review offline cards or open downloaded Reference notebooks; asking an AI question falls back gracefully to Step 39’s offline queue (`FT-032`) if enabled or shows bridge-offline status.
  - *Empty course / new user*: Show an onboarding activity (e.g., "Scan course folder & generate Week 1 Overview") instead of an empty screen.
  - *Cross-course leakage*: Automatic retrieval filters strictly to `activity.courseId`.

### Step-by-Step Implementation Plan
1. **Planner & evidence retriever (`src/lib/daily-session.ts`, `src/lib/course-retrieval.ts`)**:
   - Implement `buildDailySession(now, opts)` reading all course folders, due cards, due misconception follow-ups, and `priorities()`, returning an ordered `DailySessionPlan` with transparent `reason` strings.
   - Implement `retrieveCourseEvidence(courseId, query, anchorConceptId, maxBytes)` scoring course sections and returning a `BundleFile` (`course-evidence.md`) plus citation metadata for UI chips.
2. **Chat integration (`src/components/chat/Composer.tsx`, `src/components/chat/useChat.ts`)**:
   - When a chat turn originates from an active daily-session activity (or when "Auto-retrieve course evidence" is active), automatically invoke `retrieveCourseEvidence` and include `course-evidence.md` alongside `study.md` without requiring manual context selection.
3. **Daily Session UI (`src/components/DailySession.tsx`, `src/components/Library.tsx`)**:
   - Add a **Today’s study session** card/view at the top of [src/components/Library.tsx](../../src/components/Library.tsx) (and/or a dedicated `/study` route) listing the sequenced activities with estimated times, reasons, **Start** / **Skip** buttons, and live completion state.
   - Clicking **Start** opens the target activity directly (Cards review, Reference section with Study/Chat panel, or practice notebook) with a compact session banner to mark done and advance to the next activity.
4. **Tests (`tests/daily-session.test.ts`, `tests/course-retrieval.test.ts`)**:
   - Test deterministic sequencing across due cards, overdue misconception checks, open gaps, and upcoming exams.
   - Test `retrieveCourseEvidence` with a multi-course fixture: verify relevant passages from the active course are automatically selected for a question, unrelated courses are excluded, and byte budgets are respected.
   - Test activity lifecycle: start → ask question with auto-retrieved evidence → complete attempt → verify outcome recorded and next activity promoted.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/daily-session.test.ts tests/course-retrieval.test.ts`:
  - Seed a course with due cards, a high-priority concept with open gaps, and multi-week Reference sections (plus a second unrelated course).
  - Assert `buildDailySession` produces a prioritized sequence with clear reasons.
  - Simulate starting the first activity and asking a domain question → assert `retrieveCourseEvidence` automatically attaches the relevant active-course passages without manual selection and excludes the second course.
  - Mark activity complete → assert completion is persisted and the next activity becomes active.
- **End-to-end check**: Open the daily session in the app, start the first recommended activity, ask a question in chat without manually selecting materials, and verify the sent context chip and AI reply cite the automatically retrieved course evidence.

---

## Step-Wide Verification Gate

Run before marking Step 44 complete:
```bash
npm run typecheck
npm run lint
npm test
npx vitest run tests/workbook-export.test.ts tests/reference-sheet.test.ts tests/daily-session.test.ts tests/course-retrieval.test.ts
```
Build the production bundle (`npm run build`) to confirm Next.js compilation succeeds with any new print/session components and routes.

## Handoff

- [ ] FT-038 — record outcome, changed paths, test commands/results, and any pending device/human checks.
- [ ] FT-039 — record outcome, changed paths, test commands/results, and any pending device/human checks.
- [ ] FT-040 — record outcome, changed paths, test commands/results, and any pending device/human checks.

[Previous step](43-course-exams-and-method-marks.md) · [Next step](45-optional-recall-and-dialogue.md)
