# 40 · Writable problem sheets and weekly references

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step turns static course problem sheets and weekly study pages into an **interactive, concept-organized practice environment**: importing multi-question tutorial/worksheet PDFs as writable scratchpads with paired revealable solutions (`FT-035`), and organizing the weekly Reference as the course's concept view with interleaved tutorial/past-paper practice from across weeks while keeping every annotation attached to its original page (`FT-036`).

- **Why grouped**: `FT-035` builds the question-splitting, working-space, and hidden-solution-reveal primitives (including solving the pointer-event interaction over the ink surface noted in `docs/developer/10-courses-and-pipeline.md` line 83), and `FT-036` composes those exact primitives across the course's concept tree inside the weekly Reference.
- **Builds on**:
  - [Step 21 · Course scans and extraction](21-course-scans-and-extraction.md) (`bridge/pairs.ts`, `bridge/extract.py`, `bridge/pipeline.ts`).
  - [Step 35 · Notebook recovery and practice layers](35-notebook-recovery-and-practice-layers.md) (handwriting layers / repeat attempts on problem pages).
  - [Step 37 · Citation navigation and evidence checks](37-citation-navigation-and-evidence-checks.md) (source attribution and citation anchors).
- **Unlocks downstream**:
  - [Step 41 · Practice from mistakes and section hints](41-practice-from-mistakes-and-section-hints.md) (section-grounded progressive hints and review worksheets).
  - [Step 43 · Course exams and method marks](43-course-exams-and-method-marks.md) (timed mock papers and method-mark grading over writable problem sections).

## Existing Foundations & Key Files

- **Question/solution pairing & pipeline**: [`bridge/pairs.ts`](../../bridge/pairs.ts) (`pairKey`, `pairSources`, `questionLabel`, `overlap`, `joinAnswers`), [`bridge/pipeline.ts`](../../bridge/pipeline.ts), [`bridge/pages.ts`](../../bridge/pages.ts) (`problem`, `reference`, `interleave`, `<details class="solution">`, `data-concept`, `data-source`), [`bridge/compose.ts`](../../bridge/compose.ts), [`bridge/extract.py`](../../bridge/extract.py).
- **Section schema & rendering**: [`src/lib/schema.ts`](../../src/lib/schema.ts) (`SectionData`, `SECTION_KINDS`, `SPACE_SIZES`, `solution`), [`src/lib/types.ts`](../../src/lib/types.ts) (`SectionData`, `HtmlSide`, `LectureSource`), [`src/components/SectionContent.tsx`](../../src/components/SectionContent.tsx) (`SectionHeader`, `MarginColumn`), [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx), [`src/components/StudyBlocks.tsx`](../../src/components/StudyBlocks.tsx), [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx).
- **PDF import & HTML pages**: [`src/components/PdfImport.tsx`](../../src/components/PdfImport.tsx), [`src/lib/html-page.ts`](../../src/lib/html-page.ts), [`ios/PadSync/Notebook/SectionView.swift`](../../ios/PadSync/Notebook/SectionView.swift), [`ios/PadSync/Notebook/BlockRenderer.swift`](../../ios/PadSync/Notebook/BlockRenderer.swift).
- **Design docs & tests**: [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`tests/bridge-pipeline.test.ts`](../../tests/bridge-pipeline.test.ts), [`tests/html-page.test.ts`](../../tests/html-page.test.ts), [`tests/pdf-import.test.ts`](../../tests/pdf-import.test.ts), [`tests/sol-context.test.ts`](../../tests/sol-context.test.ts).

---

## FT-035 · Import problem sheets as writable scratchpads

**After issue fixes · Import** — Environment & input: Question sheet and solution PDF | Related issues: None listed.

### User & System Goal

Import a multi-question tutorial or problem sheet PDF (along with its matching solution PDF, when provided) as a **writable scratchpad notebook**: automatically split the sheet into individual question sections, allocate generous blank working space below/beside each question, and attach each question's matched solution behind an explicit **Reveal solution** control so the learner can attempt every question with its solution hidden.

### Codebase Integration Points

- **Pairing logic**: Reuse [`bridge/pairs.ts`](../../bridge/pairs.ts) (`pairKey`, `questionLabel`, `overlap`, `joinAnswers`) for matching question labels (`Q1`, `Q2(a)`, `Problem 3`) and text overlap between the question sheet and solution PDF.
- **Section model**: [`src/lib/types.ts`](../../src/lib/types.ts) and [`src/lib/schema.ts`](../../src/lib/schema.ts) already have `SectionData.kind = "problem"`, `SectionData.solution?: string` (hidden from the writer, available to AI), `SectionData.marks`, `SectionData.sources`, and `{ type: "space", size: "l" | "xl" | number }` blocks!
- **Import UI**: [`src/components/PdfImport.tsx`](../../src/components/PdfImport.tsx) (add a **"Problem sheet (writable scratchpad)"** import mode alongside standard PDF and *"Read PDFs as books"*, with an optional paired solution PDF picker).
- **Solution reveal control**: [`src/components/SectionContent.tsx`](../../src/components/SectionContent.tsx) / [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx) and [`ios/PadSync/Notebook/SectionView.swift`](../../ios/PadSync/Notebook/SectionView.swift). Note [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md) line 83: the ink canvas sits above section content and captures pointers, so the **Reveal solution** button must live in the interactive section header/chrome (above the ink layer, like section actions) or punch through pointer-events cleanly for touch/mouse while keeping Pencil strokes unimpeded.

### Architecture, Data Model & Edge Cases

1. **Question splitting & solution pairing (`src/lib/problem-sheet.ts` + bridge helper)**:
   - Extract per-page text (and figure crops if present) from the question PDF (client-side via `pdfjs-dist` in [`src/lib/pdf.ts`](../../src/lib/pdf.ts) or via Mac bridge `bridge/extract.py` / `bridge/math-pages.ts` when math-heavy).
   - Detect question boundaries using numbered question patterns (`Question N`, `Q1`, `Problem N`, `1.`, `1(a)` at line start — consistent with `bridge/pairs.ts` `questionLabel` and `bridge/pipeline.ts` solution boundary detection).
   - When a solution PDF is supplied, split it by the same labels and match each question to its solution via `questionLabel` + 4-word shingle `overlap` (`bridge/pairs.ts`), surfacing a **pairing preview** before import so the learner can inspect/adjust any unmatched or low-confidence pair.
2. **Writable scratchpad section layout**:
   - Each question becomes one `SectionEntity` (`kind: "problem"`, `title: "Q1"`, `template: "dots"` or user's default writing template):
     - `blocks`: question prompt (`markdown` / cropped question `image` block if it has diagrams/math), followed by a generous `{ type: "space", size: "xl" }` (or configurable height) working area.
     - `solution`: the paired worked solution Markdown/LaTeX (plus optional `solutionSource?: { name: string; page?: number }` attribution).
     - `sources`: `[{ attachmentId, name, pages }]` linking back to the source PDF pages.
3. **Reveal control & attempt protection**:
   - By default, `solution` is **hidden** on every question section (`revealed = false`, local ephemeral UI state so closing/reopening or exporting blank worksheets never leaks answers).
   - Place a clean **Reveal solution** / **Hide solution** toggle in the section chrome (outside the ink canvas's pointer capture so it works reliably with finger/mouse on both Web and iOS without interfering with Apple Pencil writing).
   - When revealed, render the solution in a collapsible panel below the prompt (or in a side drawer/overlay) so it never shifts the vertical `y` coordinates of existing handwritten ink strokes on the scratchpad!
4. **Edge cases**:
   - **Ink coordinate stability on reveal**: Toggling **Reveal solution** MUST NOT shift the section's ink coordinate origin or push strokes out of alignment. Render the revealed solution either in a floating/anchored overlay, a side panel, or below the fixed-height working area (never expanding above the scratchpad).
   - **Multi-part questions (`Q2(a)`, `Q2(b)`)**: Offer a clean default (one section per top-level question or per sub-part when sub-parts are long) and preserve parent stem context in sub-part headers.
   - **Unmatched solution**: If a question has no matched solution in the answer PDF, still import the question as a writable scratchpad and label the control `"No solution paired"` (editable later).

### Step-by-Step Implementation Plan

1. **Problem-sheet splitter & matcher (`src/lib/problem-sheet.ts`)**:
   - Implement `splitProblemSheet(pages)` and `pairQuestionSolutions(questions, solutionPages)` reusing the label/shingle matching strategy from `bridge/pairs.ts`, returning `ScratchpadSectionDraft[]` with confidence scores and unmatched warnings.
2. **Import flow (`src/components/PdfImport.tsx`)**:
   - Add **Import as problem sheet** option allowing 1 question PDF + optional 1 solution PDF, showing the question-to-solution match list before committing, and creating the notebook with `kind: "problem"` sections, working `space` blocks, and hidden `solution` fields.
3. **Non-shifting Reveal Solution UI (`src/components/SectionView.tsx`, `src/components/SectionContent.tsx`, `ios/PadSync/Notebook/SectionView.swift`)**:
   - Add an interactive **Reveal solution** button in section chrome that displays `section.data.solution` without shifting ink coordinates.
4. **Tests (`tests/problem-sheet.test.ts`)**:
   - Multi-question + solution PDF text fixtures (including out-of-order solutions, multi-part questions, and one question without a solution): assert accurate splitting, accurate prompt-to-solution pairing, working space present, solution hidden by default, and ink coordinates unaffected when toggling reveal.

### Acceptance & Verification Plan

- **CSV criteria**: *"Import a multi-question worksheet, verify prompt-to-solution matches and confirm each question can be attempted with its solution hidden."*
- **Automated checks**:
  - `npx vitest run tests/problem-sheet.test.ts tests/bridge-pipeline.test.ts` — verifies question splitting, prompt-to-solution pairing, default-hidden solution state, and reveal toggle without shifting ink.

---

## FT-036 · Organize the weekly Reference by concept and interleave practice

**After issue fixes · Course reference** — Environment & input: Weekly reference material and linked problems from across the course | Related issues: None listed.

### User & System Goal

Make the weekly **Reference** the course's authoritative **concept view**: organize each week's Reference by concept, interleave each concept with highly relevant tutorial exercises and past-paper questions (including linked material from *other* weeks where relevant) with revealable solutions, and ensure that **every annotation made on an interleaved problem stays attached to its original page/section** rather than duplicating or getting lost across notebooks.

### Codebase Integration Points

- **Weekly Reference generation**: [`bridge/pages.ts`](../../bridge/pages.ts) (`reference()`, `review-wNN`, `ctx.extras.interleave`, `<section data-concept="…">`), [`bridge/compose.ts`](../../bridge/compose.ts), [`bridge/pipeline.ts`](../../bridge/pipeline.ts) (gathers units per concept across the whole course, not just the current week!).
- **Concept tree & cross-week links**: `CourseData.concepts` (`CourseConcept.related`, `CourseConcept.week`) in [`src/lib/types.ts`](../../src/lib/types.ts) and [`src/lib/study.ts`](../../src/lib/study.ts).
- **Notebook & section rendering**: [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx), [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx), [`src/components/SectionContent.tsx`](../../src/components/SectionContent.tsx), [`src/components/MaterialPanel.tsx`](../../src/components/MaterialPanel.tsx).
- **Interactive solution reveal inside HTML pages**: [`src/lib/html-page.ts`](../../src/lib/html-page.ts) and [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx) (fixing the pointer-event limitation for `<details class="solution">` / reveal controls on HTML page sections!).

### Architecture, Data Model & Edge Cases

1. **Cross-week concept-scoped problem interleaving (`bridge/pipeline.ts`, `bridge/pages.ts`)**:
   - Today, `bridge/pages.ts` only puts cross-week `interleave` problems in the final `review-wNN` section. Extend concept-level Reference sections (`<section data-concept="C5.1">`) so each concept interleaves:
     1. Core concept explanation (sources + commentary).
     2. Highly relevant **tutorial/exercise** questions for this concept (from this week or earlier/related weeks).
     3. Highly relevant **past-paper** questions for this concept (tagged with source attribution, marks, and week/paper origin).
   - Rank candidate problems from across the course by: direct concept match > `related` concept match (`CourseConcept.related`) > prerequisite/earlier-week review value, deduplicating by unit id and attributing every problem with `data-source`, `data-unit-id`, and `data-origin-notebook` / `data-origin-section` when it comes from an imported problem sheet (`FT-035`).
2. **Interactive revealable solutions on Reference HTML pages**:
   - In [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx) (and iOS `SectionView.swift`), allow tapping `<summary>` / reveal controls inside `.html-page` (`<details class="solution">`, `<details class="recall">`) when using finger/mouse (non-pen pointer or tap without drag) so solutions stay hidden by default and reveal cleanly on tap—while Pencil input (`pointerType === "pen"`) continues to write straight onto the canvas without accidentally toggling disclosures.
3. **Keeping annotations attached to their original pages (canonical section binding)**:
   - When a learner works on an interleaved tutorial or past-paper question from within a concept view, two clean options exist; use **canonical section linking** so there is **one source of truth for ink**:
     - Store an explicit link (`originRef: { notebookId: string; sectionId: string; unitId?: string }`) on interleaved problem items that originate from a writable problem sheet or another week's notebook.
     - Render that problem's live strokes/textboxes directly against its **original `sectionId`** (via a live embedded/portal `SectionView` or "Open in original sheet / Inline original pad" binding that reads/writes `Entity` rows with `parentId = originSectionId` and `notebookId = originNotebookId`).
     - Result: Any stroke or note drawn while working through the concept view is persisted under the **original page's `sectionId`**, so opening the original tutorial/past-paper notebook immediately displays the exact same annotation (and vice versa) with zero duplication and full sync convergence!
4. **Edge cases**:
   - **Original problem sheet not yet imported**: If a problem exists only as a pipeline unit (no separate problem-sheet notebook), annotations live on the Reference concept section (`data-concept`) as usual and survive Reference regeneration because `src/lib/pipeline.ts` preserves `section.id` by `data-concept`.
   - **Regenerating the Reference**: Preserve `originRef` bindings and `data-concept` section IDs so neither Reference ink nor original-page ink is ever orphaned.
   - **Pointer disambiguation on iPad**: Distinguish Pencil strokes (`pointerType === "pen"`) from finger taps on `<summary>` reveal buttons so learners can write over or beside a problem without triggering solution reveals.

### Step-by-Step Implementation Plan

1. **Cross-week concept interleaving (`bridge/pipeline.ts`, `bridge/pages.ts`, `src/lib/pipeline.ts`)**:
   - Collect relevant tutorial and past-paper problems per concept across all weeks (using primary concept, secondary concept tags, and `CourseConcept.related`), order tutorial → past-paper with clear source/week badges, and emit structured `data-problem-id` / `data-source` / `originRef` metadata.
2. **Interactive reveal on HTML pages (`src/components/SectionView.tsx`, `src/lib/html-page.ts`)**:
   - Allow non-pen taps on `<details><summary>` solution/answer toggles inside `.html-page` to reveal/hide solutions without disrupting Pencil writing or shifting pad ink coordinates.
3. **Canonical original-page annotation binding (`src/lib/reference-practice.ts`, `src/components/NotebookEditor.tsx`, `src/components/SectionView.tsx`)**:
   - Wire interleaved problems that link to an imported problem-sheet section (`FT-035`) so strokes written in the concept view save directly with `parentId = originSectionId`, and verify opening the original page shows the annotation immediately.
4. **Tests (`tests/reference-interleave.test.ts`, `tests/bridge-pipeline.test.ts`)**:
   - Seed a multi-week course with a weekly Reference, a tutorial sheet (`FT-035`), and a past-paper question from another week linked to the same concept. Verify:
     1. The concept section interleaves the tutorial and past-paper question in sequence with solutions hidden by default.
     2. Revealing each solution works without leaking the other.
     3. Writing an annotation on the interleaved tutorial problem stores it on the tutorial's original `sectionId` and is visible when opening the original tutorial page.

### Acceptance & Verification Plan

- **CSV criteria**: *"Open a concept, work through a related tutorial and past-paper question in sequence, reveal each solution and confirm an annotation is visible on its original page."*
- **Automated checks**:
  - `npx vitest run tests/reference-interleave.test.ts tests/problem-sheet.test.ts tests/bridge-pipeline.test.ts tests/html-page.test.ts`

---

## Step-Wide Verification Gate

Run all of the following before marking Step 40 done:

```bash
npm run typecheck
npm test
npm run build
```

## Handoff

Verification run (2026-12-05): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (176 files, 1,589 tests, 1 skipped; `tests/ink-tile-warm.test.ts` made deterministic with a fake clock: its wall-clock budget check failed under load); `npm run build` ✓; `xcodebuild build` (simulator) ✓; `npm run serve:devices` + `node scripts/two-device/problem-sheet.mjs` ✓ (10 checks; added to `check:devices`).

- [x] FT-035 — Done (web and iPad). `src/lib/problem-sheet.ts`: `splitProblemSheet` (Q1 / Question 2 / Problem 3 / "4." / "5)" at a line start; sub-parts kept with their question, or split out with the question's stem), `splitSolutions` + `pairQuestionSolutions` (by label via `bridge/pairs.ts questionLabel`, else the unclaimed solution sharing ≥ 30 % of its 4-word shingles; confidence and `matchedBy` per question), `scratchpadSections` (`kind: "problem"`, title `Q<n>`, the prompt then a `space` "l" block, `solution` kept apart and `""` when none was paired, `sources` → the sheet's pages). UI: **Import as problem sheet…** in the Import dialog and the empty Library's import panel (`src/components/ProblemSheetImport.tsx`: question PDF + optional solution PDF, a preview of each question with the solution it was paired to, changeable per question, "matched by wording — check it" flagged; the sheet is stored like any PDF, local when offline). On the page: **Reveal solution / Hide solution** floats over the top right above the ink (`SolutionReveal` in `src/components/SectionView.tsx`, local state only, takes its own pointer events so it never draws), **No solution paired** otherwise; the iPad app has the same control (`ios/PadSync/Notebook/SectionView.swift` `solutionButton` / `solutionCard`). `src/lib/pdf-revise.ts` `pageText` now joins pdf.js items by their gaps, so ligatures ("fi", "fl") no longer split words (`tests/pdf-text.test.ts` 2 ✓). `tests/problem-sheet.test.ts` 6 ✓ (splitting, parts with stems, out-of-order pairing with one unpaired, label-less fallback, sections with working space and the solution absent from the page); `scripts/two-device/problem-sheet.mjs` ✓ (browser-printed PDFs: Q1/Q2 paired out of order, Q3 none; three pages with room; hidden at first; Reveal shows Q1's solution and the page height, its position and the stroke written before are unchanged; the iPad sees the three pages with their controls). Pending (device): Reveal with a finger beside Pencil writing in the native app on the iPad.
- [x] FT-036 — Done for the web. Bridge: `bridge/practice.ts` `conceptPractice` ranks problems from any week by problems that also need the concept → problems on linked concepts (`related`, either way round) → problems on earlier concepts it builds on, tutorials before past papers (2 each), never the concept's own; `bridge/pipeline.ts` computes it per concept (`WeekExtras.practice`) and `bridge/pages.ts` renders **Practice from across the course** in each concept's Reference section, each problem badged (Tutorial / Past paper · Week n · why) with `data-practice`, `data-kind`, `data-week`, `data-unit` and its solution folded; their solutions join the section's hidden solution for the AI. Taps: `src/lib/page-taps.ts` + `SectionView` — a finger or mouse tap (no drag) on a `<summary>` or a sheet link on an HTML page goes to it; the Pencil always writes. Canonical ink: `src/lib/reference-practice.ts` matches each Reference problem to a problem page of the course's imported sheets by wording (≥ 50 % shingles) when the page is shown, adds **Work on it on its sheet** to it, which opens that sheet's page (`writePosition` + open), so ink on it lives once, under the sheet's own section; problems without a sheet are annotated on the Reference, whose sections keep their ids across regeneration. `tests/reference-interleave.test.ts` 5 ✓ (ranking and dedupe; tutorial then past paper with closed solutions; taps reveal one solution only and the Pencil never toggles; the tutorial bound to the imported sheet's page and the past paper not; the link opens it; a stroke there is the sheet page's; the binding survives a regenerated Reference). Design choice: the spec's "Open in original sheet" binding rather than an inline embedded pad. Pending: the native iPad app still shows HTML pages as snapshots, so tapping a solution or the sheet link there needs the web view (`docs/developer/10-courses-and-pipeline.md` "Not yet"); a human check on a real course Reference.

[Previous step](39-cross-device-study-continuity.md) · [Next step](41-practice-from-mistakes-and-section-hints.md)
