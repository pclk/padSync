# 38 · Course revisions and annotation migration

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step makes **updating course materials safe and non-destructive** after a learner has already annotated PDFs, written notes, and built flashcards: previewing the exact blast radius before applying a course refresh (`FT-022`), carrying ink onto matching pages when a PDF deck is revised with insertions/rewrites (`FT-034`), and tracing changed source passages to specific cited claims in the learner's notes (`FT-030`).

- **Why grouped**: When a lecturer uploads a revised slide deck or updated theorem handout, all three workflows fire in sequence: (1) preview what will change before mutating any synced entities (`FT-022`), (2) remap PDF page ink automatically for confident matches and stage ambiguous ink for manual placement (`FT-034`), and (3) diff old vs. new cited passages against the learner's notes without overwriting their wording (`FT-030`).
- **Builds on**:
  - [Step 21 · Course scans and extraction](21-course-scans-and-extraction.md) (specifically **PS-031** in `bridge/sources.ts` so partial scans never falsely mark existing files deleted).
  - [Step 35 · Notebook recovery and practice layers](35-notebook-recovery-and-practice-layers.md) (durable revision history / safe restoration).
  - [Step 37 · Citation navigation and evidence checks](37-citation-navigation-and-evidence-checks.md) (stable `CitationAnchor` links).
- **Unlocks downstream**:
  - Safe mid-semester refreshes for [Step 40 · Writable problem sheets and weekly references](40-writable-problem-sheets-and-weekly-references.md) and [Step 43 · Course exams and method marks](43-course-exams-and-method-marks.md).

## Existing Foundations & Key Files

- **Course scanning & reconciliation**: [`bridge/sources.ts`](../../bridge/sources.ts) (`scanCourse`, `ScanReport`, `MAX_FILES`, **PS-031**), [`src/lib/sources.ts`](../../src/lib/sources.ts) (`reconcile`, `removeSource`, orphan tray via `SectionData.orphaned`).
- **Pipeline application**: [`src/lib/pipeline.ts`](../../src/lib/pipeline.ts) (`PipelineResult`, `applyPipelineResult` / section matching by `data-concept`), [`bridge/pipeline.ts`](../../bridge/pipeline.ts) (unit caching in `.padsync/units/<sha256>.json` and `.padsync/text/`), [`src/components/sources/PipelinePanel.tsx`](../../src/components/sources/PipelinePanel.tsx), [`src/components/sources/SourcesView.tsx`](../../src/components/sources/SourcesView.tsx).
- **PDF sections & ink**: [`src/lib/pdf-meta.ts`](../../src/lib/pdf-meta.ts) (`PdfPage`, `pdfSections`), [`src/lib/pdf.ts`](../../src/lib/pdf.ts), [`src/components/PdfImport.tsx`](../../src/components/PdfImport.tsx), [`src/lib/types.ts`](../../src/lib/types.ts) (`SectionData`, `StrokeData`, `TextBoxData`, `ImageData`, `CardData`).
- **Design docs & tests**: [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`tests/bridge-sources.test.ts`](../../tests/bridge-sources.test.ts), [`tests/sources.test.ts`](../../tests/sources.test.ts), [`tests/pipeline.test.ts`](../../tests/pipeline.test.ts), [`tests/pdf-import.test.ts`](../../tests/pdf-import.test.ts).

---

## FT-022 · Preview changes before refreshing course material

**After issue fixes · Course updates** — Environment & input: Revised source and existing annotated course | Related issues: **PS-031** (partial scans must not mark unseen files as deleted).

### User & System Goal

Before applying refreshed/reprocessed course sources to an existing annotated course, show a **dry-run change preview** detailing affected notebook pages/sections, affected flashcards, and annotation (ink/textbox/image) destinations. Canceling leaves every local and synced entity untouched; applying executes the exact plan shown in the preview.

### Codebase Integration Points

- **Scan safety (`PS-031`)**: [`bridge/sources.ts`](../../bridge/sources.ts) (`ScanReport` — verify completeness/omission metadata so partial scans never fabricate deletions in `reconcile`).
- **Pipeline result application**: [`src/lib/pipeline.ts`](../../src/lib/pipeline.ts) — currently applies `PipelineResult` directly into `db.entities` via `putEntities`. Refactor into a two-phase **plan → apply** pipeline: `planCourseRefresh(courseId, result)` (pure read-only computation) and `applyCourseRefresh(plan)` (mutating commit).
- **UI**: [`src/components/sources/PipelinePanel.tsx`](../../src/components/sources/PipelinePanel.tsx) and [`src/components/sources/SourcesView.tsx`](../../src/components/sources/SourcesView.tsx) (modal/drawer preview before applying).

### Architecture, Data Model & Edge Cases

1. **Pure `CourseRefreshPlan` structure (`src/lib/course-refresh.ts`)**:
   - Inputs: current course `notebooks`, `sections`, live child counts (`stroke`, `textbox`, `image`), `cards`, `sources`, and the incoming `PipelineResult` (and/or revised PDF page mapping from `FT-034`).
   - Computed plan fields:
     - `pages`: per notebook (`doc`), sections to `add`, `update` (preserving `sectionId` + ink), or `orphan` (with ink/text count) vs. `delete` (empty).
     - `annotations`: summary of ink/textboxes/images staying in place, remapping to a new page number, or needing manual placement (from `FT-034`).
     - `cards`: list of existing `CardEntity` rows whose `concept` or `source` (`sourceId` / `quote`) belongs to a modified or removed source/section, flagged as `affected` (needs review) without deleting them.
     - `scanWarnings`: any `PS-031` partial-scan/omission notices so the user sees why untouched files were preserved.
2. **Zero-mutation cancel invariant**:
   - `planCourseRefresh` must perform **read-only** Dexie queries (`db.entities.*`) and **zero** `putEntities` / `logEvent` calls.
   - Canceling the preview discards the in-memory plan and marks the pending refresh as unapplied (or dismissible) without touching any entity HLC or `course.applied`.
3. **Preview-to-apply parity**:
   - `applyCourseRefresh(plan)` executes directly from the computed `CourseRefreshPlan` (re-checking preconditions if concurrent edits landed) and returns an execution summary whose counts match the preview 1:1.
4. **Edge cases**:
   - **Duplicate application across tabs/devices**: Keep the existing Web Locks + `course.applied` guard (`src/lib/course-jobs.ts`, `src/lib/pipeline.ts`) so confirming a preview cannot apply the same job twice.
   - **Empty diff**: If the revised source produced no page/card/annotation changes, show `"No changes to existing pages, cards, or ink"` and allow quick confirmation to update the source's `processed.fingerprint`.

### Step-by-Step Implementation Plan

1. **Verify `PS-031` invariant (`bridge/sources.ts`, `src/lib/sources.ts`)**:
   - Confirm partial scans (unreadable dir or `> MAX_FILES`) carry completeness flags and never mark unseen rows `deleted`.
2. **Refactor into `planCourseRefresh` / `applyCourseRefresh` (`src/lib/course-refresh.ts`, `src/lib/pipeline.ts`)**:
   - Extract all section diffing, orphan detection, card impact tracing, and annotation destination mapping into a pure, testable planner.
3. **Preview UI (`src/components/sources/PipelinePanel.tsx`, `src/components/sources/SourcesView.tsx`)**:
   - Present a structured **Preview refresh** dialog showing tabs/sections for **Pages**, **Annotations**, and **Affected cards**, with **Cancel** (no-op) and **Apply changes** buttons.
4. **Tests (`tests/course-refresh.test.ts`)**:
   - Snapshot all `db.entities` before preview, run `planCourseRefresh`, cancel, assert byte-for-byte identical DB state (same HLCs, counts, `dirty` flags); then apply and assert actual DB mutations match the preview's counts and IDs.

### Acceptance & Verification Plan

- **CSV criteria**: *"Preview a changed deck, identify affected cards and ink, cancel without modifications, then apply and compare the result against the preview."*
- **Automated checks**:
  - `npx vitest run tests/course-refresh.test.ts tests/sources.test.ts tests/bridge-sources.test.ts tests/pipeline.test.ts` — asserts zero DB writes on cancel, exact preview-vs-apply match on pages, affected cards, and ink destinations, and `PS-031` partial-scan safety.

---

## FT-034 · Carry ink onto matching revised PDF pages

**After issue fixes · Course updates** — Environment & input: Original and revised PDF with existing annotations | Related issues: None listed.

### User & System Goal

When a learner updates an annotated PDF notebook (e.g., lecturer inserts two slides and rewrites another), automatically remap existing ink, textboxes, and placed images onto the corresponding unchanged/matching pages in the revised PDF, and stage any **ambiguous/rewritten** page's annotations in an accessible placement tray so no ink is lost or silently dropped onto the wrong slide.

### Codebase Integration Points

- **PDF sections & text**: [`src/lib/pdf-meta.ts`](../../src/lib/pdf-meta.ts) (`PdfPage` already stores `page`, `width`, `height`, and `text` per section!), [`src/components/PdfImport.tsx`](../../src/components/PdfImport.tsx).
- **Annotations**: `StrokeEntity`, `TextBoxEntity`, `ImageEntity` in [`src/lib/types.ts`](../../src/lib/types.ts) (all keyed by `parentId = section.id`).
- **Orphan / staging pattern**: Existing `SectionData.orphaned` in [`src/lib/types.ts`](../../src/lib/types.ts) and [`src/lib/sources.ts`](../../src/lib/sources.ts) provides a proven sync-safe pattern for holding detached annotated sections until placed.
- **Notebook editor & iOS sync**: [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx), [`src/lib/store.ts`](../../src/lib/store.ts).

### Architecture, Data Model & Edge Cases

1. **Deterministic page-matching algorithm (`src/lib/pdf-migration.ts`)**:
   - Compare old `PdfPage[]` vs. new `PdfPage[]` using multi-signal similarity:
     - **Exact/normalized text hash** (whitespace/punctuation normalized) → confidence `1.0` (`exact`).
     - **Shingle Jaccard / LCS similarity** on extracted page text (reusing the 4-word shingle technique from [`bridge/pairs.ts`](../../bridge/pairs.ts)) + **order-preserving monotonic alignment** (dynamic programming / Needleman-Wunsch on page sequence) so duplicate blank/title slides align in order.
     - **Scanned / image-only pages (empty text)**: Optional perceptual thumbnail/pixel hash fallback when text is empty; if still below threshold, classify as `ambiguous` rather than guessing.
   - Thresholds:
     - `confidence >= 0.85` (and unique best match) → `matched` (auto-carry ink).
     - `0.35 <= confidence < 0.85` or tied candidates → `ambiguous` (stage for manual placement, showing top candidate page(s)).
     - `< 0.35` or deleted page → `unmatched` (stage for manual placement or keep in staging tray if it has annotations; drop cleanly if it has zero annotations).
2. **Non-destructive entity update & coordinate scaling**:
   - **Matched page**: Keep the existing `SectionEntity.id` (so every `stroke`, `textbox`, and `image` with `parentId === section.id` stays attached with zero churn!), update `section.data.pdf` (`documentId`, `page`, `height`, `width`, `text`), `section.data.order`, and `section.data.title`. If page aspect ratio/height changed slightly, keep page-width-normalized coordinates (`PAGE_WIDTH = 1376`) and clamp/warn if height shrank below ink `maxY`.
   - **New inserted page**: Create a new `SectionEntity` at its new `order`.
   - **Ambiguous / unmatched annotated page**: Mark the old `SectionEntity` with `migrationPending: { fromPage: number; candidates: number[]; revisedDocumentId: string; at: number }` (or reuse/extend `orphaned`) so it stays hidden from normal reading flow yet persists with all its strokes/textboxes/images in a **Pending ink placement** banner/tray at the top of the notebook.
   - **Manual placement**: Letting the learner pick a target page in the revised PDF re-parents the staged `stroke`/`textbox`/`image` rows (`parentId = targetSectionId`, fresh HLC) and soft-deletes the staged placeholder section.
3. **Edge cases**:
   - **Inserted slides before annotated slides**: Inserting 2 slides at the front shifts old page 3 → new page 5; because `section.id` is preserved and `order` + `pdf.page` update, all ink on old page 3 moves cleanly to page 5 without rewriting hundreds of stroke rows.
   - **Rewritten slide**: Text similarity drops into the ambiguous band; its ink is NOT blindly attached to the rewritten slide and remains available in the placement tray until the user places or dismisses it.
   - **Cross-device sync**: Updating `section` metadata and `migrationPending` uses standard `putEntities`, so both Mac and iPad see the migrated pages and pending placement tray consistently.

### Step-by-Step Implementation Plan

1. **Pure matcher & migration planner (`src/lib/pdf-migration.ts`)**:
   - Implement `matchPdfPages(oldPages, newPages)` returning per-old-page `{ status: "matched" | "ambiguous" | "unmatched", newPage?, confidence, candidates }`.
   - Implement `planPdfRevision(notebookId, newDocumentId, newPages)` and `applyPdfRevision(plan)` + `placeStagedAnnotations(stagedSectionId, targetSectionId)`.
2. **Schema update (`src/lib/types.ts`)**:
   - Add optional `migrationPending?: { fromPage: number; candidates: number[]; revisedDocumentId: string; at: number }` to `SectionData`.
3. **UI (`src/components/NotebookEditor.tsx`, `src/components/PdfImport.tsx`)**:
   - Add **Replace / Update PDF** flow that feeds into the `FT-022` preview dialog showing matched vs. ambiguous pages.
   - Render a **Unplaced annotations from revised PDF** tray in `NotebookEditor.tsx` with thumbnail previews of the staged ink and one-click **Place on page N** (defaulting to top candidate) or **Keep as separate page**.
4. **Tests (`tests/pdf-migration.test.ts`)**:
   - Test fixture: 5-page PDF with ink on pages 2, 3, 4; revised PDF inserts 2 new slides at the front and rewrites old page 3. Assert old pages 2 & 4 retain their exact stroke IDs on new pages 4 & 6, old page 3's ink is staged in `migrationPending` (not silently attached or deleted), and manual placement moves those strokes onto a chosen target page cleanly.

### Acceptance & Verification Plan

- **CSV criteria**: *"Insert two slides and rewrite another. Verify unchanged pages retain their ink and the ambiguous page’s ink remains available to place."*
- **Automated checks**:
  - `npx vitest run tests/pdf-migration.test.ts` — verifies page alignment, unchanged-page ink preservation, ambiguous-page staging, manual placement, and idempotency after reload.

---

## FT-030 · Trace changed evidence to claims in my notes

**After issue fixes · Course updates** — Environment & input: Source versions and citation anchors | Related issues: None listed.

### User & System Goal

When a cited course source is revised (e.g., a theorem's hypothesis changes in an updated handout or slide deck), compare the old and new cited passages, identify the specific claims in the learner's notes that depend on the changed evidence, display both source versions side by side beside the affected claim, and **preserve the learner's original wording untouched** until they explicitly review and edit it.

### Codebase Integration Points

- **Source version history**: [`bridge/pipeline.ts`](../../bridge/pipeline.ts) caches extracted text in `<course>/.padsync/text/<sha256>.json` and units in `<course>/.padsync/units/<sha256>.json` keyed by content SHA-256—meaning both old and new versions of a revised file are already preserved on the Mac by fingerprint!
- **Citation anchors**: `CitationAnchor` from `FT-017` (`src/lib/citations.ts`) and `data-source` attributes in [`bridge/pages.ts`](../../bridge/pages.ts) / [`src/lib/sources.ts`](../../src/lib/sources.ts).
- **Learner notes**: `TextBoxEntity` (`SectionData` children) and `StudyData` (`summary`, `interpretation` in [`src/lib/study.ts`](../../src/lib/study.ts)), plus section prose/notes.

### Architecture, Data Model & Edge Cases

1. **Capturing old vs. new passage diffs during refresh**:
   - When a `source` transitions to `changed` and is reprocessed, the bridge compares the previous `processed.fingerprint` units against the new `fingerprint` units (matched by unit id / concept / page) and emits `changedPassages: { sourceId: string; concept?: string; oldQuote: string; newQuote: string; oldCite: string; newCite: string }[]` inside `PipelineResult` (or a dedicated evidence-diff job).
2. **Tracing to specific claims in learner notes**:
   - Locate learner-authored notes (`textbox` entities, note sections, and `study` summaries) in the course that reference the changed `sourceId` (via `CitationAnchor`, `SectionData.sources`, or `concept` match).
   - For each candidate note, run a targeted bridge check (or deterministic quote/citation lookup + AI claim matcher) that maps each `changedPassage` to the exact sentence/textbox in the learner's notes that relies on it, producing an `EvidenceReviewFlag`:
     ```ts
     export interface EvidenceReviewFlag {
       id: string;
       sourceId: string;
       concept?: string;
       targetKind: "textbox" | "section" | "study";
       targetId: string;
       affectedClaim: string; // verbatim substring of learner's note
       oldPassage: string;
       newPassage: string;
       oldCite: string;
       newCite: string;
       summary: string; // e.g., "Hypothesis strengthened: now requires R to be finite"
       status: "open" | "reviewed" | "dismissed";
       createdAt: number;
     }
     ```
   - Store flags separately (e.g., on the course `FolderData` or a lightweight review list in section/study metadata) so **the learner's `TextBoxData.text` / note content is NEVER modified automatically**.
3. **Side-by-side review UI**:
   - Beside the flagged note/claim in [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx) / [`src/components/StudyPanel.tsx`](../../src/components/StudyPanel.tsx), show an **Evidence changed** badge.
   - Expanding it displays:
     - The affected claim from the learner's notes (highlighted, untouched).
     - **Previous source version** vs. **Revised source version** side by side with word-level diff highlighting.
     - Actions: **Edit my note** (focuses the textbox/note for manual editing) and **Mark reviewed** (clears the flag while keeping the learner's chosen wording).
4. **Edge cases**:
   - **Formatting-only revision** (whitespace/typo fix in PDF): Filter out trivial whitespace-only diffs before flagging learner notes so users aren't spammed with false positives.
   - **Learner already edited the note**: Keep the flag readable with a `"Note edited since revision"` indicator and allow marking reviewed without overwriting their new text.

### Step-by-Step Implementation Plan

1. **Passage diffing (`bridge/pipeline.ts`, `src/lib/evidence-diff.ts`)**:
   - Emit `changedPassages` when a source with a prior `processed.fingerprint` is reprocessed and substantive text changed.
   - Build `traceChangedEvidence(changedPassages, notes)` (pure matcher + optional AI refinement for semantic claim matching) producing `EvidenceReviewFlag[]`.
2. **Storage & non-destructive invariant (`src/lib/types.ts`, `src/lib/course-refresh.ts`)**:
   - Persist `EvidenceReviewFlag` entries during `applyCourseRefresh` without mutating any learner `textbox` or `study` wording.
3. **Review UI (`src/components/StudyPanel.tsx`, `src/components/NotebookEditor.tsx`)**:
   - Render the **Evidence changed** indicator and old-vs-new side-by-side passage diff card beside the affected claim, with **Edit** and **Mark reviewed** controls.
4. **Tests (`tests/evidence-diff.test.ts`)**:
   - Fixture: a theorem whose hypothesis changes between v1 and v2, plus a learner textbox citing/using that theorem. Assert the exact claim is flagged, both old and new passages are returned side by side, and the learner's original `TextBoxData.text` remains byte-for-byte unchanged until manually edited.

### Acceptance & Verification Plan

- **CSV criteria**: *"Change a theorem’s hypothesis. Display both versions beside the affected claim and preserve the learner’s original wording until reviewed."*
- **Automated checks**:
  - `npx vitest run tests/evidence-diff.test.ts tests/course-refresh.test.ts tests/pdf-migration.test.ts` — verifies old/new passage diffing, claim tracing, side-by-side rendering data, and strict preservation of original learner wording before review.

---

## Step-Wide Verification Gate

Run all of the following before marking Step 38 done:

```bash
npm run typecheck
npm test
npm run build
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (169 files, 1,563 tests, 1 skipped); `npm run build` ✓; `npm run check:ios-renderer` ✓; `xcodegen` + `xcodebuild test` ✓ (211 tests in 60 suites). `npx vitest run tests/course-refresh.test.ts tests/pdf-migration.test.ts tests/evidence-diff.test.ts tests/pipeline.test.ts tests/sources.test.ts` ✓.

- [x] FT-022 — Done. `src/lib/course-refresh.ts`: `planCourseRefresh` (read only: pages added / updated in place / to the orphan tray / removed, where the ink on changed pages goes, cards resting on a changed concept or a reprocessed source, the scan's partial-scan warnings (PS-031), and — with FT-030 — notes resting on changed passages) and `applyCourseRefresh`, which plans again and writes only if it is still the plan shown, else throws `StalePlan` with the new plan; `src/lib/pipeline.ts` applies through it. A finished job that would change existing pages, ink, cards or notes waits behind **Preview changes** in `PipelinePanel` (`src/components/sources/RefreshPreview.tsx`: Pages / Annotations / Affected cards / Your notes; Cancel writes nothing; Apply changes). **Fixed while testing**: the "still the plan shown" check compared the ids of rows it would create, which are new on every planning, so any refresh adding a page was always refused as stale; new rows now compare by what they are. `tests/course-refresh.test.ts` 3 ✓: preview leaves every row (id, clock, dirty, data) and the event log identical; the plan lists C5.1 updated with its ink staying, C5.2 to the orphan tray with its ink, C5.3 new, both cards affected, the scan warning; applying matches it (same section ids, ink where listed, cards kept) and a second apply does nothing; a preview the course moved on from is refused; an unchanged run says nothing existing changes. PS-031 partial-scan safety is covered by `tests/sources.test.ts` / `tests/ft010-provider-fixtures.test.ts`.
- [x] FT-034 — Done. `src/lib/pdf-migration.ts` (`matchPdfPages`: normalized-text and word-overlap matching with an order-keeping alignment, ≥ 0.85 matched, 0.35–0.85 or ties ambiguous; `planPdfRevision`/`applyPdfRevision`: a matched page keeps its section id, so its ink, notes and pictures stay with no row rewritten, and takes the new PDF page and order; an unmatched or ambiguous page with marks gets `migrationPending` and waits, without marks it goes; new pages become sections; `placeStagedAnnotations`, `keepStagedSection`), `src/lib/pdf-revise.ts` (reads the revised PDF's page text; uploads it only once the plan is accepted), `SectionData.migrationPending` (hidden from the notebook on the web, `liveSections`, and natively, `Entity.isOrphaned` in `ios/PadSync/Store/Queries.swift`). UI: **Update the PDF…** in the side panel (`src/components/UpdatePdfDialog.tsx`: pages that stay with their marks, pages whose ink waits with the likeliest new page, new pages; Cancel uploads and writes nothing) and the placement tray at the top of the notebook (`src/components/PlacementTray.tsx`: place on a page, likeliest first, or keep as its own page). `tests/pdf-migration.test.ts` 3 ✓ (the step's fixture: two slides inserted at the front, one rewritten; unchanged pages keep their exact stroke ids on their new pages; the rewritten page's ink is staged, then placed; kept as its own page instead).
- [x] FT-030 — Done. Bridge: `bridge/evidence.ts` `changedPassages` pairs a changed source's old and new units by concept, kind and shared wording and keeps pairs whose words differ (spacing, case and punctuation don't count); `bridge/pipeline.ts` adds them to the result as `changedPassages` when a source processed before is processed again. Web: `src/lib/evidence-diff.ts` (`traceChangedEvidence`: a text box on that concept's page, or citing its source, or a study summary on the concept, whose sentence shares ≥ 3 content words with the old passage becomes an `EvidenceReviewFlag` with that sentence verbatim, both passages and citations, and a short summary such as "now also: finite"; `wordDiff`; `courseNotes`; `recordFlags` on the course (`CourseData.evidence`, capped at 200, no duplicates); `setFlagStatus`). The refresh preview lists them; applying records them and never writes to a note. Beside the page (`src/components/EvidenceFlags.tsx` in the side panel): **Evidence changed**, your sentence as written, previous and revised passages side by side with removed and added words marked, "Note edited since the revision" when it no longer contains that sentence, **Edit my note** (opens the text box) and **Mark reviewed**. `tests/evidence-diff.test.ts` 4 ✓: the hypothesis change (`finite`) is found, spacing-only and unchanged passages aren't; the right sentence of the right note is flagged, not a note on another concept; through a refresh the preview flags the note without writing, apply records the flag, the note is byte-for-byte unchanged before and after marking it reviewed.

[Previous step](37-citation-navigation-and-evidence-checks.md) · [Next step](39-cross-device-study-continuity.md)
