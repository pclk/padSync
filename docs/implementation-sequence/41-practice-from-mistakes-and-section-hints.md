# 41 · Practice from mistakes and section hints

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step turns the learner's **own mistakes, lassoed corrections, and course conversations** into active, low-friction practice: drafting a review card directly from a lassoed handwritten mistake (`FT-018`), automatically inferring recurring reasoning difficulties from course conversations to generate hidden-solution practice (`FT-019`), delivering progressive one-step-at-a-time hints grounded in the entire section (`FT-031`), and building a writable handwritten review worksheet from past mistakes (`FT-041`).

- **Why grouped**: All four features close the loop between *handwritten working + chat history* and *targeted practice*, reusing the exact same study record (`src/lib/study.ts`), card approval pipeline (`src/lib/cards.ts`, `ApprovalQueue.tsx`), lasso selection (`LassoCircle.tsx`, `Lasso.swift`), and writable problem-section primitives (`FT-035`).
- **Builds on**:
  - [Step 12 · Lasso selection and undo](12-lasso-selection-and-undo.md) (lasso selection bounds and image cropping).
  - [Step 26 · Cards and study correctness](26-cards-and-study-correctness.md) (`ApprovalQueue`, `status: "pending" | "approved"`, `cardstate`).
  - [Step 35 · Notebook recovery and practice layers](35-notebook-recovery-and-practice-layers.md) (handwriting layers / comparison view).
  - [Step 40 · Writable problem sheets and weekly references](40-writable-problem-sheets-and-weekly-references.md) (writable scratchpad sections with hidden revealable solutions).
- **Unlocks downstream**:
  - [Step 42 · Diagnostics and spaced follow-up](42-diagnostics-and-spaced-follow-up.md) (`FT-025`, `FT-026`, `FT-027` build directly on inferred difficulties and dated mistake records).
  - [Step 43 · Course exams and method marks](43-course-exams-and-method-marks.md) (exam mode uses weak areas and past attempts).

## Existing Foundations & Key Files

- **Cards & approval pipeline**: [`src/lib/cards.ts`](../../src/lib/cards.ts) (`CardData`, `newCard`, `saveCards`, `buildQueue`, `liveCards`), [`src/lib/concept-cards.ts`](../../src/lib/concept-cards.ts) (`handwriting`, `CARD_RULES`, `startConceptCards`), [`src/components/cards/ApprovalQueue.tsx`](../../src/components/cards/ApprovalQueue.tsx), [`src/components/cards/CardFace.tsx`](../../src/components/cards/CardFace.tsx), [`src/components/cards/CardChanges.tsx`](../../src/components/cards/CardChanges.tsx).
- **Lasso selection (Web & iOS)**: [`src/components/LassoCircle.tsx`](../../src/components/LassoCircle.tsx), [`src/lib/lasso-settings.ts`](../../src/lib/lasso-settings.ts) (`LASSO_ACTIONS`), [`src/lib/page-images.ts`](../../src/lib/page-images.ts), [`ios/PadSync/Controls/Lasso.swift`](../../ios/PadSync/Controls/Lasso.swift), [`ios/PadSync/Notebook/AskSelection.swift`](../../ios/PadSync/Notebook/AskSelection.swift).
- **Study record & conversation history**: [`src/lib/study.ts`](../../src/lib/study.ts) (`courseStudy`, `StudyData`, `gaps`, `misconception`, `conversations`), [`src/lib/chat-api.ts`](../../src/lib/chat-api.ts) (`getThread`, `listThreads`), [`src/lib/context.ts`](../../src/lib/context.ts) (`buildBundle`, `ContextOptions`, `SectionInput`, `SelectionInput`), [`src/lib/prompts.ts`](../../src/lib/prompts.ts) (`DEFAULT_PROMPTS`).
- **Notebook creation & writable sections**: [`src/lib/store.ts`](../../src/lib/store.ts) (`createNotebook`, `putEntities`, `liveChildren`), [`src/lib/schema.ts`](../../src/lib/schema.ts) (`SectionData`, `Block`), [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx), [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx).
- **Design docs & tests**: [`docs/developer/11-studying.md`](../../docs/developer/11-studying.md), [`docs/developer/11-studying.md`](../../docs/developer/11-studying.md), [`tests/card-approval.test.ts`](../../tests/card-approval.test.ts), [`tests/study.test.ts`](../../tests/study.test.ts), [`tests/context-control.test.ts`](../../tests/context-control.test.ts), [`tests/lasso-move.test.ts`](../../tests/lasso-move.test.ts).

---

## FT-018 · Create a review card from a handwritten mistake

**After issue fixes · Cards** — Environment & input: Pencil selection and user approval of the proposed card | Related issues: None listed.

### User & System Goal

Let a learner lasso a handwritten mistake/correction on a page and trigger **Make card from mistake**: the AI inspects the cropped ink (and surrounding section context) to draft a flashcard targeting the mistaken reasoning on the front, with the original handwritten work attached on the back. The draft is **editable**, requires **explicit user approval**, and enters the FSRS review queue **exactly once** after approval.

### Codebase Integration Points

- **Lasso action**: [`src/lib/lasso-settings.ts`](../../src/lib/lasso-settings.ts) (`LASSO_ACTIONS`), [`src/components/LassoCircle.tsx`](../../src/components/LassoCircle.tsx) (add `"card"` / **Make card** action in the lasso menu), and [`ios/PadSync/Controls/Lasso.swift`](../../ios/PadSync/Controls/Lasso.swift) (mirror on native iPad).
- **Ink crop & card schema**: [`src/lib/page-images.ts`](../../src/lib/page-images.ts) (`encodeImage`, `MAX_IMAGE_SRC`), [`src/lib/concept-cards.ts`](../../src/lib/concept-cards.ts) (`handwriting`), [`src/lib/types.ts`](../../src/lib/types.ts) (`CardData` — supports Markdown + inline images/SVG in `back` and optional `mistakeRef?: { notebookId: string; sectionId: string; strokeIds: string[]; cropSrc: string; createdAt: number }`).
- **Approval & deduplication**: [`src/lib/cards.ts`](../../src/lib/cards.ts) (`status: "pending" | "approved"`, `buildQueue` skips `pending`), [`src/components/cards/ApprovalQueue.tsx`](../../src/components/cards/ApprovalQueue.tsx).

### Architecture, Data Model & Edge Cases

1. **Capturing the selected ink reference**:
   - When the learner triggers **Make card** from a lasso selection (`Selection` in `LassoCircle.tsx` / `Lasso.swift`):
     - Capture `{ notebookId, sectionId, strokeIds, box }` and render a clean cropped JPEG/PNG (`cropSrc`, compressed within a small budget e.g. ≤ 180 KB so the `card` entity stays light to sync).
     - Submit a focused `ask` job (reusing `startConceptCards` / `CARD_RULES` pattern in [`src/lib/concept-cards.ts`](../../src/lib/concept-cards.ts)) containing `mistake-crop.jpg` + the surrounding section text/render, asking the model to draft a single card in `out/cards.json` targeting the mistaken reasoning (not copying the whole problem verbatim).
2. **Draft editor & explicit approval**:
   - Never auto-schedule the drafted card. Present an **inline draft review modal** (or save as `status: "pending"` and open it immediately in an editable draft card modal):
     - Editable **Front** (question about the mistaken reasoning), **Back** (concise explanation + the embedded original handwritten crop `mistakeRef.cropSrc` + link back to the original section/strokes), **Why**, and **Concept**.
     - Actions: **Approve & add to review** (sets `status: "approved"`, saves once with a deterministic/single `cardId`), **Save to Approve queue** (`status: "pending"`), or **Discard**.
3. **Exactly-once queue entry**:
   - Guard approval with an idempotent `approved` transition on the single `CardEntity.id` (disabling double-click on **Approve**, and verifying `buildQueue` produces exactly one `cardstate` prompt `<cardId>:0` for a basic card).
4. **Edge cases**:
   - **Empty or non-ink selection**: Disable **Make card** if no strokes/images are inside the lasso.
   - **Deleted original strokes later**: Because `cropSrc` is captured on the card's `mistakeRef` / `back`, the card remains fully legible even if the learner later erases or cleans up the original page, while `strokeIds` + `sectionId` still let them jump back when present.

### Step-by-Step Implementation Plan

1. **Card mistake schema & job helper (`src/lib/types.ts`, `src/lib/mistake-cards.ts`)**:
   - Add optional `mistakeRef` metadata to `CardData`.
   - Implement `cropSelectionInk(section, selection)` and `draftCardFromMistake(notebookId, sectionId, selection)` returning an editable `CardDraft`.
2. **Lasso UI & Draft Approval Modal (`src/lib/lasso-settings.ts`, `src/components/LassoCircle.tsx`, `src/components/NotebookEditor.tsx`, `ios/PadSync/Controls/Lasso.swift`)**:
   - Add **Make card** to lasso actions; open the editable draft modal showing the cropped ink on the back and **Approve** / **Discard** controls.
3. **Tests (`tests/mistake-cards.test.ts`)**:
   - Verify lasso selection captures `strokeIds` + cropped ink image, draft is editable before saving, unapproved drafts never enter `buildQueue`, and approving (even if triggered twice) creates exactly one approved card in the review queue with the original work on the back.

### Acceptance & Verification Plan

- **CSV criteria**: *"Check that the draft references the selected ink, is editable and enters review once after approval."*
- **Automated checks**:
  - `npx vitest run tests/mistake-cards.test.ts tests/card-approval.test.ts tests/cards.test.ts`

---

## FT-019 · Practice from difficulties inferred from conversation

**After issue fixes · Practice** — Environment & input: Course chat history and AI generation | Related issues: None listed.

### User & System Goal

Automatically analyze a course's conversation history (and study record) to infer **recurring reasoning difficulties**—with **zero manual difficulty tagging**—and generate fresh practice problems targeting those exact weaknesses, keeping each solution hidden until the learner makes an attempt.

### Codebase Integration Points

- **Course conversation & study record**: [`src/lib/study.ts`](../../src/lib/study.ts) (`courseStudy`, `StudyData.gaps`, `StudyData.conversations`, `courseOf`), [`src/lib/chat-api.ts`](../../src/lib/chat-api.ts) (`listThreads`, `getThread`).
- **Course scoping**: [`src/lib/sources.ts`](../../src/lib/sources.ts) (`courseNotebooks`, `courseSources`) so inference is strictly scoped to the selected course (never leaking conversations from other courses).
- **Writable practice output**: Reuse the `kind: "problem"` + hidden `solution` + working `space` section structure from `FT-035` (`src/lib/schema.ts`, `src/components/SectionView.tsx`).

### Architecture, Data Model & Edge Cases

1. **Automatic difficulty inference (no manual labels required)**:
   - Gather all chat threads belonging to notebooks in the target course (`courseNotebooks(courseId)`) plus existing `StudyEntity` rows (`courseStudy(courseId)`).
   - Build a bounded `conversation-history.md` bundle (newest turns prioritized, capped within `MAX_BUNDLE_BYTES`, stripped of unrelated courses) + the course's concept tree (`course.concepts`) and relevant Reference excerpts.
   - Ask the bridge (`ask` job with `out/practice.json`) to:
     1. Identify the top 1–3 **recurring reasoning difficulties** observed across the course's conversations (citing the thread/turn evidence, e.g., *"Confuses converse with contrapositive in induction steps — seen in 3 turns"*).
     2. Generate 1–3 **novel** practice problems (not verbatim copies of past problems) that specifically test those inferred difficulties, each with `{ title, concept, inferredDifficulty, prompt, solution, workingSpace }`.
2. **Attempt-gated solution reveal**:
   - Materialize the generated problems as writable `SectionEntity` rows (`kind: "problem"`, `solution` hidden by default, generous `space` block).
   - Gate the **Reveal solution** button on an attempt check (e.g., at least one stroke or typed text in the section, OR an explicit *"Reveal anyway"* secondary confirmation if the learner is completely stuck) so answers stay hidden during an active attempt.
3. **Edge cases**:
   - **Sparse / empty conversation history**: If the course has too few turns to infer a recurring difficulty, tell the learner clearly (*"Not enough course conversations yet to infer recurring difficulties — try discussing a concept first"*) rather than fabricating fake weaknesses.
   - **Multi-course isolation**: Strictly filter threads by `notebookId ∈ courseNotebookIds` so confusion in Course A never contaminates Course B's practice.

### Step-by-Step Implementation Plan

1. **Difficulty inference & practice generator (`src/lib/inferred-practice.ts`)**:
   - Implement `buildCourseDifficultyBundle(courseId)` (course-scoped thread aggregation + study records) and `generatePracticeFromHistory(courseId)` writing `out/practice.json` and parsing into writable `SectionData[]`.
2. **Practice launch UI (`src/components/StudyPanel.tsx`, `src/components/sources/SourcesView.tsx`)**:
   - Add **Practice weak spots** button on the course Study/Sources panel, displaying the inferred difficulty summary alongside the generated writable practice notebook/sections with attempt-gated solution reveal.
3. **Tests (`tests/inferred-practice.test.ts`)**:
   - Seed two courses (Course A with repeated confusion on one reasoning step in chat turns, zero manual labels; Course B with unrelated chats). Assert `buildCourseDifficultyBundle(courseA)` includes only Course A's turns, parses generated practice into writable sections with `solution` hidden until attempt, and reveals the solution after an attempt.

### Acceptance & Verification Plan

- **CSV criteria**: *"Seed repeated confusion in one course. Generate a relevant new problem without any manual difficulty labels and reveal its solution after an attempt."*
- **Automated checks**:
  - `npx vitest run tests/inferred-practice.test.ts tests/study.test.ts`

---

## FT-031 · Progressive hints grounded in the whole section

**After issue fixes · Practice** — Environment & input: Current section including the learner's working | Related issues: None listed.

### User & System Goal

Allow a learner to request a **Hint** either from a lasso selection **or from the section itself (no selection required)**. Always supply the **entire current section** (prompt, earlier assumptions/definitions near the top, typed notes, and handwritten working) as context, and reveal **one guiding question or nudge at a time**—keeping further hints strictly optional so the AI never jumps straight to the full solution.

### Codebase Integration Points

- **Hint prompt & context**: [`src/lib/prompts.ts`](../../src/lib/prompts.ts) (`DEFAULT_PROMPTS` already has `{ id: "hint", label: "Hint", ... }`!), [`src/lib/context.ts`](../../src/lib/context.ts) (`buildBundle`, `ContextOptions` — ensure `scope: "sections"` with `[currentSectionId]` and full section render `view: null` so the *top* of the section is never cropped out even when zoomed into the bottom!).
- **CRITICAL existing pitfall to fix**: Look at `ContextOptions.view` in [`src/lib/context.ts`](../../src/lib/context.ts) lines 28–30: *"What the screen shows... the renders are cropped to it."* If a learner writes an assumption near the top of a tall section and scrolls down to a stalled derivation at the bottom, cropping the render to `view` hides the top assumption! For progressive hints, **always send the full uncropped section** (plus the optional selection crop as a *focus* attachment, never replacing the full section).
- **UI**: [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx), [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx) (section-level **Hint** trigger in toolbar/prompt menu without needing a lasso), [`ios/PadSync/Controls/Prompts.swift`](../../ios/PadSync/Controls/Prompts.swift).

### Architecture, Data Model & Edge Cases

1. **Whole-section context guarantee**:
   - When the learner triggers **Hint** (either with no selection or with a lasso selection):
     - Build the context bundle with `scope: "sections"`, `sectionIds: [currentSectionId]`, `renders: true`, `notes: true`, `solutions: true`, and **`view: null`** (uncropped full section render + full section text/blocks/notes).
     - If a lasso selection was also active, include `selection.crop` / `selection.text` as a secondary focus cue (`"The learner highlighted this area, but consider the ENTIRE section above and below"`).
2. **Progressive hint ladder (`padsync-hints` structured block)**:
   - Instruct the AI to return a graduated ladder of 2–4 hints (from gentle guiding question → structural nudge → specific next step, stopping short of the full solution) in a ```` ```padsync-hints ```` fenced block (or request step-by-step turns):
     ```ts
     export interface HintLadder {
       groundedIn: string; // e.g., "Uses your assumption 'n is odd' near the top of the section"
       steps: { level: number; prompt: string; kind: "question" | "nudge" | "next_step" }[];
     }
     ```
   - In [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx), reveal **only `steps[0]`** (one guiding question) initially.
   - Show an optional **Next hint (1 of N)** button to reveal `steps[1]`, `steps[2]`, etc. one at a time, plus a **Stop — I'll try from here** / **Ask follow-up** option. Nothing past the current revealed level is shown unless the learner explicitly clicks **Next hint**.
3. **Edge cases**:
   - **Tall section exceeding single raster height**: Split/tile the full section render vertically if needed so the top assumption and bottom stalled derivation are both legible to the model.
   - **Section with hidden `solution`**: Include `section.data.solution` in the AI context (`solutions: true`) so hints steer toward a valid path, while strictly instructing the model never to quote or reveal the final answer in hints.

### Step-by-Step Implementation Plan

1. **Whole-section hint builder & parser (`src/lib/hints.ts`, `src/lib/context.ts`, `src/lib/prompts.ts`)**:
   - Ensure hint requests always force full-section uncropped context (`view: null`) whether triggered with or without a selection.
   - Add pure `splitHintLadder(output)` parser for `padsync-hints` blocks with graceful fallback if a model returns plain text.
2. **Progressive reveal UI (`src/components/chat/Message.tsx`, `src/components/Toolbar.tsx`, `src/components/NotebookEditor.tsx`)**:
   - Render `HintCard` showing only Step 1 initially with an optional **Another hint** button revealing one step at a time.
   - Ensure the **Hint** button works directly from the current section with zero lasso selection required.
3. **Tests (`tests/hints.test.ts`, `tests/context-control.test.ts`)**:
   - Fixture: a tall section with an assumption at `y = 80` and a stalled derivation at `y = 1400`, viewport scrolled to `y = 1100`, no lasso selection. Assert the hint bundle includes the uncropped full section (containing the top assumption), `splitHintLadder` reveals only step 1 initially, and subsequent steps remain hidden until explicitly requested.

### Acceptance & Verification Plan

- **CSV criteria**: *"With an assumption near the top and a stalled derivation below, request a hint without selecting a line. Verify the hint uses the earlier assumption and further help remains optional."*
- **Automated checks**:
  - `npx vitest run tests/hints.test.ts tests/context-control.test.ts`

---

## FT-041 · Handwritten review worksheet from past mistakes

**After issue fixes · Practice** — Environment & input: Previous attempts, corrections and a writable notebook | Related issues: None listed.

### User & System Goal

Generate a **writable handwritten review worksheet** from a learner's past mistakes and corrections (lassoed mistake cards from `FT-018`, corrected gaps/misconceptions in `StudyData`, and annotated problem attempts), giving the learner clean space to retry equations, diagrams, and graphs from scratch—and then reveal their **prior work / earlier correction** (or reference solution) for side-by-side or translucent overlay comparison.

### Codebase Integration Points

- **Mistake sources**:
  - Cards with `mistakeRef` (`FT-018`) in `liveCards` ([`src/lib/cards.ts`](../../src/lib/cards.ts)).
  - Resolved/open misconceptions in `courseStudy` ([`src/lib/study.ts`](../../src/lib/study.ts)).
  - Previous annotated problem sections (`kind: "problem"`) with ink/corrections.
- **Writable notebook & layers**: [`src/lib/store.ts`](../../src/lib/store.ts) (`createNotebook`, `putEntities`), [`src/lib/schema.ts`](../../src/lib/schema.ts) (`SectionData`, `space` blocks), [`src/components/SectionView.tsx`](../../src/components/SectionView.tsx), and the **handwriting layer / translucent comparison** primitive from [Step 35 · Notebook recovery and practice layers](35-notebook-recovery-and-practice-layers.md) (`FT-037`).

### Architecture, Data Model & Edge Cases

1. **Mistake collection & worksheet builder (`src/lib/review-worksheet.ts`)**:
   - Collect eligible past mistakes for a course or notebook (`MistakeItem`):
     ```ts
     export interface MistakeItem {
       id: string;
       title: string;
       concept?: string;
       prompt: string; // clean problem/equation/diagram prompt (no spoilers!)
       priorWorkCrop?: string; // data:image/… of the earlier attempt/correction
       priorSectionRef?: { notebookId: string; sectionId: string };
       referenceSolution?: string;
       mistakeNote?: string; // what went wrong previously
       recordedAt: number;
     }
     ```
   - Create a new writable notebook (e.g., `"<Course> · Mistake Review (<Date>)"`, placed in the course folder) where each selected mistake becomes one `SectionEntity`:
     - `kind: "problem"`, clean prompt block + generous `{ type: "space", size: "xl" }` writing area (suitable for equations, diagrams, and graphs, with configurable grid/dots template).
     - `solution`: reference solution + `mistakeNote`.
     - `priorCorrection?: { cropSrc?: string; sectionRef?: { notebookId: string; sectionId: string }; note?: string }` stored hidden on the section until revealed.
2. **Fresh attempt → reveal earlier correction**:
   - On open, every section shows **only** the fresh prompt and clean writing area; `priorCorrection` and `solution` are hidden by default.
   - After the learner completes their fresh handwritten attempt, tapping **Compare with earlier correction** reveals:
     - The earlier correction image (`priorWorkCrop`) / reference solution side by side (or as a translucent overlay if the learner is retrying on the same diagram/graph canvas, reusing `FT-037`'s comparison mode).
     - The fresh attempt's ink remains intact and editable, and survives sync + cold reopen.
3. **Edge cases**:
   - **Visual/diagram/graph mistakes**: Preserve aspect ratio and grid/dot template when the mistake came from a diagram/graph so the learner has enough canvas width (`PAGE_WIDTH = 1376`) to redraw cleanly.
   - **Multiple mistakes from the same concept**: Keep each mistake as its own section so revealing the correction for Problem 1 never spoils Problem 2.

### Step-by-Step Implementation Plan

1. **Worksheet generator (`src/lib/review-worksheet.ts`, `src/lib/types.ts`)**:
   - Add optional `priorCorrection` metadata on `SectionData`.
   - Implement `collectCourseMistakes(courseId)` (aggregating `mistakeRef` cards, `StudyData` misconceptions, and flagged problem sections) and `buildMistakeWorksheet(courseId, mistakeIds)` creating a synced writable notebook.
2. **Comparison reveal UI (`src/components/SectionView.tsx`, `src/components/StudyPanel.tsx`, `src/components/sources/SourcesView.tsx`)**:
   - Add **Build review worksheet** action allowing selection of past mistakes (defaulting to recent/unresolved mistakes).
   - Add per-section **Reveal earlier correction** control in `SectionView.tsx` showing the earlier correction crop/note alongside (or overlaid translucently on) the fresh handwritten attempt without shifting ink coordinates.
3. **Tests (`tests/review-worksheet.test.ts`)**:
   - Seed two old mistakes (one with a handwritten correction crop, one with a diagram/equation correction). Generate a worksheet, assert 2 writable sections with both corrections hidden initially, simulate fresh strokes on each section, toggle reveal for Problem 1 (assert Problem 2 stays hidden), then reveal Problem 2, and verify fresh strokes + correction metadata survive reopen.

### Acceptance & Verification Plan

- **CSV criteria**: *"Generate a worksheet from two old mistakes. Complete a fresh attempt and then reveal the earlier correction for each problem."*
- **Automated checks**:
  - `npx vitest run tests/review-worksheet.test.ts tests/mistake-cards.test.ts tests/inferred-practice.test.ts tests/hints.test.ts`

---

## Step-Wide Verification Gate

Run all of the following before marking Step 41 done:

```bash
npm run typecheck
npm test
npm run build
```

For iOS lasso changes (`FT-018` / `FT-031`), also run `xcodebuild test` on the `PadSync` scheme.

## Handoff

Verification run (2026-12-05): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (1,605 tests, 1 skipped, after updating `tests/lasso-circle.test.ts` for the new lasso action); `npx vitest run tests/mistake-cards.test.ts tests/hints.test.ts tests/inferred-practice.test.ts tests/review-worksheet.test.ts tests/context-control.test.ts` ✓; `npm run check:ios-renderer` ✓; `npm run build` ✓; `xcodegen` + `xcodebuild test` ✓ (215 tests in 62 suites; `ToolsTests` updated: mended lasso settings now include Make card). None of the four was run against a real bridge and model here.

- [ ] FT-018 — Built and tested; **pending: a live run** (lasso a mistake on the iPad, Make card, the Mac's model drafts it, approve it on the Mac). `src/lib/mistake-cards.ts`: lasso → Make card (`card` lasso action, web `lasso-settings.ts` and iOS `DeviceSettings.swift`) saves a pending card at once with the selected ink as a small JPEG (`shrinkCrop`, under 180 kB) and where it came from (`CardData.mistakeRef`, `drafting`), and asks the Mac for a draft (`MISTAKE_QUESTION`, the same words in `ios/PadSync/Chat/MistakeCard.swift`); whichever device is open fills the draft when the job finishes (`collectMistakeDrafts`, `fillDraft`), never over what you wrote; approving twice approves one card. `MistakeCardDraft.tsx` in the approval queue, `CardFace.tsx` shows the crop. Tests: `tests/mistake-cards.test.ts` (5), `MistakeCardTests.swift` (2).
- [ ] FT-019 — Built and tested; **pending: a live run** on a course with real conversations. `src/lib/inferred-practice.ts`: `buildCourseDifficultyBundle` (only the course's notebooks' threads — never another course's or loose chats — newest first, 300 kB; open study gaps; the concept list), `startPractice` (refuses with "Not enough course conversations yet…" under 3 turns), `PRACTICE_QUESTION` (recurring difficulties with the turns that show them, new problems on them, nothing if nothing recurs), `parsePractice` (difficulties without evidence and problems without a solution dropped), `savePractice` (a notebook in the course; each problem a page with room to work, its solution behind Reveal with `revealAfterAttempt`). `SectionView.tsx` `SolutionReveal`: with no ink or note on the page, Reveal asks you to try first, with "Reveal anyway". Course page: **Practice weak spots** (`CoursePractice.tsx`), which follows the Mac's job and makes the notebook when it's done. Tests: `tests/inferred-practice.test.ts` (4: course isolation, ordering, too little to go on, parsing, the notebook, the attempt gate then the reveal).
- [ ] FT-031 — Built and tested; **pending: a live run** checking a real model's hint uses the top assumption. `src/lib/hints.ts`: a hint — the prompt menu's Hint, with or without a lasso — always sends the whole current section uncropped (`hintContext`: `view: null`, notes, renders, the hidden solution to steer by), its render in overlapping parts when taller than 1,800 px (`renderParts`, `splitRaster` in `ask-bundle.ts`, `renderParts` on `SectionInput` in `context.ts`), `hint.md` with how to answer, and a lasso only as `focus.png` beside it (`ContextPicker.tsx` `prepareHint`, `Composer.tsx`; the iPad prompt menu the same through the renderer, `ios/PadSync/Controls/Prompts.swift`, `ios/renderer/main.tsx`). The reply's ```padsync-hints ladder (`splitHintLadder`, plain-text fallback, nothing while streaming) shows one rung at a time (`HintCard.tsx` in `Message.tsx`): Next hint (n of N), Stop — I'll try from here. Tests: `tests/hints.test.ts` (5: the fixture with the assumption at y = 80, the derivation at y = 1,400 and the screen at the bottom — the bundle has both, uncropped, in parts; a lasso as focus only; the parts cover the render; the ladder; one rung shown, the next on request, Stop).
- [ ] FT-041 — Built and tested; **pending: a check by hand** of comparing on a real worksheet on the iPad (the native app shows the web's page controls only in its web views). `src/lib/review-worksheet.ts`: `collectCourseMistakes` (the course's cards made from handwriting, with their crops and where they came from, and open misconceptions from the study record, newest first), `buildMistakeWorksheet` (a notebook in the course; one grid page per mistake: the question and room to redo it; `solution` and `priorCorrection` hidden), `attempted`. `SolutionReveal` adds **Compare with earlier correction** (the earlier working's picture, what went wrong, a link to its page), per page, after an attempt. Course page: **Build review worksheet** with the mistakes to choose. Tests: `tests/review-worksheet.test.ts` (2: two old mistakes — an algebra slip and a sketch — become two pages with corrections hidden; after fresh ink on both, revealing problem 1's leaves problem 2's hidden, then problem 2's; ink and corrections survive a reopen; none chosen is refused).

[Previous step](40-writable-problem-sheets-and-weekly-references.md) · [Next step](42-diagnostics-and-spaced-follow-up.md)
