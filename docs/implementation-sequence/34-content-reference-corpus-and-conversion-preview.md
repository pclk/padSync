# 34 · Content reference corpus and conversion preview

Follow the [sequence instructions](README.md) and [AGENTS.md](../../AGENTS.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

Step 34 ensures padSync **never silently drops equations, diagrams, reordered slides, multiline notes, or collapsed pages** during import, export, or study-material generation.

These two features are grouped in strict sequence:
- **FT-012** builds a human-approved **reference corpus** of representative course/book fixtures (equations, diagrams, reordered PPTX slides, handwriting, multiline textboxes, and citations) paired with expected page order, text, math, illustrations, and citations, plus an automated structural checker and a human rubric for factual/pedagogical quality.
- **FT-016** builds the user-facing **content fidelity preview** that runs before committing an import or downloading an export, surfacing missing or unsupported equations, diagrams, annotations, and collapsed/omitted pages with their exact locations and letting the user cancel cleanly before anything is written or downloaded.

**Builds directly upon:**
- [18 · Markdown and EPUB fidelity](18-markdown-and-epub-fidelity.md) (`PS-006`, `PS-015`, `PS-028`, `PS-029`) — protecting math/code spans from emphasis parsing, MathML conversion/fallback in `epub.ts`, and SVG illustration/alt-text preservation.
- [19 · Notebook export fidelity and memory](19-notebook-export-fidelity-and-memory.md) (`PS-025`, `PS-026`, `PS-027`, `PS-030`) — exporting collapsed "Questions only" sections, rendering imported HTML lessons in `PrintNotebook.tsx`, measuring actual multiline textbox bottoms in `export.ts`, and bounded-memory export.
- [21 · Course scans and extraction](21-course-scans-and-extraction.md) (`PS-037`) — preserving PowerPoint slide relationship order in `bridge/extract.py`.

**Unlocks downstream steps:** Every content-heavy feature downstream — **Step 37** (citation anchors `FT-017`), **Step 38** (course revision previews `FT-022`, `FT-034`), **Step 40** (writable problem sheets `FT-035`), and **Step 44** (printable workbooks & exam reference sheets `FT-038`, `FT-039`) — can reuse both the reference corpus fixtures and the fidelity-preview discrepancy model.

## Existing Foundations & Key Files

- [src/lib/epub.ts](../../src/lib/epub.ts) — `parseEpub()`, `bookSections()`, `Book`, `ImageResolver`, MathML/SVG handling
- [src/lib/html-page.ts](../../src/lib/html-page.ts) — `parseHtmlPage()`, `htmlText()`, `isHtmlFile()`
- [src/lib/markdown.ts](../../src/lib/markdown.ts) — `renderMarkdown()`, KaTeX math rendering
- [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) — `notebookPdf()`, `sectionPages()`, `buildPdf()`
- [src/lib/export.ts](../../src/lib/export.ts) — `sectionPng()`, `sectionSource()`, `copySectionImage()`
- [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) — `PrintSection`, `notebooksPdf()` off-screen export renderer
- [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) — `PdfImportHandle`, `importBook()`, `importOne()`, import progress/dialog
- [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) — editor PDF export trigger and "Questions only" filter
- [bridge/extract.py](../../bridge/extract.py) — `office_pages()`, `graphic_boxes()`, `ocr_page()` for PPTX/PDF extraction
- [bridge/pages.ts](../../bridge/pages.ts) — `markdown()`, `inline()` generated study page renderer
- [bridge/pipeline.ts](../../bridge/pipeline.ts) — `runPipeline()` study page and card generation
- [scripts/pipeline-eval.ts](../../scripts/pipeline-eval.ts) — standalone course pipeline evaluation script
- [tests/html-page.test.ts](../../tests/html-page.test.ts), [tests/pdf-import.test.ts](../../tests/pdf-import.test.ts), [tests/markdown-document.test.ts](../../tests/markdown-document.test.ts), [tests/pipeline.test.ts](../../tests/pipeline.test.ts) — existing import/render/pipeline tests
- [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md), [docs/developer/04-web-app.md](../../docs/developer/04-web-app.md), [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — format and pipeline specifications

---

## FT-012 · Reference corpus for import, export and generated study material

**After issue fixes · Content fidelity** — Environment & input: Human selects representative material and approves expected answers. Structural checks are automated. | Related issues: PS-006, PS-025, PS-026, PS-027, PS-028, PS-029, PS-037

### User & System Goal
Establish a versioned, human-approved **reference corpus** covering the real edge cases that break study tools — inline/display equations, SVG/raster diagrams, reordered PowerPoint slides, handwriting, tall multiline textboxes, collapsed answer sections, and citations — paired with an automated structural checker that pinpoints missing elements **by page** and a rubric template for human reviewers to catch factual errors or unusable cards.

### Codebase Integration Points
- **Corpus directory & manifest**: Create `tests/fixtures/corpus/` with a typed manifest (`manifest.json` validated by Zod) where each fixture pairs:
  - `input`: path to source file (EPUB with MathML + SVG, HTML lesson with images + math, PPTX with reordered slide relationships + unreferenced slide, notebook JSON with handwriting + 20-line multiline textbox + collapsed answer section, course prompt fixture for generated explanations/cards).
  - `expected`: `{ pageOrder: string[], perPage: [{ pageIndex, requiredText: string[], requiredMath: string[], requiredIllustrations: string[], requiredCitations: string[], requiredAnnotations?: string[] }] }`.
  - `approvedBy`: human reviewer sign-off metadata + rubric notes for generated study material.
- **Automated structural evaluator**: Add `scripts/corpus-check.mjs` (and a Vitest runner `tests/corpus-fidelity.test.ts`) that runs each fixture through the real production pipelines:
  - EPUB -> [src/lib/epub.ts](../../src/lib/epub.ts) `parseEpub()` + `bookSections()`
  - HTML -> [src/lib/html-page.ts](../../src/lib/html-page.ts) `parseHtmlPage()` + [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx)
  - PPTX -> [bridge/extract.py](../../bridge/extract.py) `office_pages()`
  - Bridge study pages -> [bridge/pages.ts](../../bridge/pages.ts) `markdown()` / `inline()`
  - Notebook export -> [src/lib/export.ts](../../src/lib/export.ts) `sectionPng()` + [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) `notebookPdf()` (with Chromium screenshot capture in `scripts/corpus-check.mjs` for visual diff / pixel-bounds check of multiline notes and exported PDF pages).
- **Human quality rubric**: Pair the structural JSON report with a Markdown rubric (`factualAccuracy`, `mathNotationIntegrity`, `citationGrounding`, `cardUsability`, `missingNuance`) that a reviewer completes for generated explanations and flashcards produced via [scripts/pipeline-eval.ts](../../scripts/pipeline-eval.ts).

### Architecture, Data Model & Edge Cases
- **Per-page missing-element reporting**: Never return a bare boolean pass/fail. The checker MUST output `{ fixtureId, passed, pageOrderMismatch?, missingByPage: [{ pageIndex, kind: "text" | "math" | "illustration" | "citation" | "annotation", expected, detail }] }`.
- **Degraded & clean fixtures**: Include both clean fixtures (expected 0 missing elements) and intentionally degraded fixtures (unsupported exotic MathML, missing SVG reference, collapsed section) so `FT-016` can reuse the exact same fixtures to verify discrepancy detection.
- **Deterministic vs LLM-generated layers**: Keep structural import/export checks 100% deterministic in `npm test`; keep LLM-generated explanation/card outputs captured as versioned snapshots evaluated both structurally (citations/math/markdown syntax) and via the human rubric.

### Step-by-Step Implementation Plan
1. Define the corpus manifest schema and structural report types in `src/lib/corpus-types.ts` (or `tests/helpers/corpus.ts`).
2. Author/curate the reference fixtures under `tests/fixtures/corpus/` covering all 7 related issue scenarios (`PS-006`, `PS-025`, `PS-026`, `PS-027`, `PS-028`, `PS-029`, `PS-037`).
3. Implement `tests/corpus-fidelity.test.ts` (deterministic Vitest structural checks) and `scripts/corpus-check.mjs` (adds headless Chromium screenshot & exported-PDF page-count/text/crop checks).
4. Add a Markdown rubric report generator for generated study explanations and cards, run a human review pass on sample generated outputs, and record the reviewer's findings in Handoff.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/corpus-fidelity.test.ts` passes on all clean fixtures and accurately reports page-indexed missing elements on degraded test cases.
  - `node scripts/corpus-check.mjs` verifies stored content, rendered screenshots, and exported PDF page order/completeness.
- **Human review**: Human approves fixture selection/expected answers and records rubric verdicts (including any factual errors or unusable cards missed by structural checks) in Handoff.

---

## FT-016 · Content fidelity preview

**After issue fixes · Import and export** — Environment & input: User compares source and preview when a discrepancy is flagged | Related issues: PS-025, PS-026, PS-027, PS-028, PS-029

### User & System Goal
Give users a clear **before-you-commit conversion preview** for imports (EPUB, HTML, PDF) and exports (editor PDF, library PDF) that inspects the converted output, flags missing or unsupported equations, diagrams, annotations, or collapsed/omitted pages with their **exact page/section location**, and lets the user **cancel with zero side effects** or proceed knowingly.

### Codebase Integration Points
- **Shared fidelity diagnostics model**: Create `src/lib/fidelity.ts` defining a structured `ConversionReport`:
  - `direction: "import" | "export"`
  - `sourceName: string`
  - `totalPages: number`
  - `pages: Array<{ index: number; label: string; previewSnippet?: string; thumbnailDataUrl?: string }>`
  - `issues: Array<{ id: string; severity: "warning" | "error"; kind: "missing-math" | "unsupported-math" | "missing-illustration" | "svg-fallback" | "cropped-annotation" | "collapsed-page" | "omitted-html" | "oversized-section"; pageIndex: number; locationLabel: string; detail: string }>`
- **Import instrumentation**:
  - Extend [src/lib/epub.ts](../../src/lib/epub.ts) (`parseEpub`) to return non-breaking `diagnostics` alongside `Book` whenever it encounters unsupported MathML (`PS-028`), unrenderable/fallback SVG illustrations (`PS-029`), or truncated chapter counts (`MAX_BOOK_SECTIONS`).
  - Extend [src/lib/html-page.ts](../../src/lib/html-page.ts) (`parseHtmlPage`) to emit diagnostics for stripped unsafe elements, missing images, or oversized sections (`PS-038`).
  - Wire [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) so that when `issues.length > 0` (or when the user clicks "Preview before importing"), it pauses **before** calling `createNotebook()` or uploading to `/api/pdfs` and opens the `FidelityPreviewDialog`.
- **Export instrumentation**:
  - Extend [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) (`sectionPages` / pre-flight inspection) and [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (`notebooksPdf`) to run a fast pre-flight check before `buildPdf()` / download trigger: detect collapsed/filtered sections (e.g., "Questions only" hiding answer sections per `PS-025`), missing HTML bodies (`PS-026`), or textboxes/annotations clipped against section bounds (`PS-027`).
  - Wire [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) and [src/components/Library.tsx](../../src/components/Library.tsx) export triggers to show `FidelityPreviewDialog` when any discrepancy is detected (or on user request) before triggering file download.
- **Preview UI component**: Create `src/components/FidelityPreviewDialog.tsx` reusing [src/components/Dialog.tsx](../../src/components/Dialog.tsx) showing:
  - Summary banner (page count, discrepancy count by category).
  - Clickable issue list grouped by page/section (`"Chapter 2, page 4 — Unsupported MathML equation"`, `"Section 3 — Illustration fell back to alt text"`, `"Section 5 — Collapsed answer section would be omitted"`).
  - Page preview pane highlighting the affected location so the user can compare against the source.
  - Explicit **Cancel** (commits nothing / downloads nothing) and **Continue anyway** (or **Include all pages** quick fix for collapsed sections) buttons.

### Architecture, Data Model & Edge Cases
- **Zero side effects on Cancel**:
  - **Import cancel**: No `notebook` or `section` entity is written to Dexie (`db.entities`), no `PadEvent` is logged, no PDF bytes are uploaded to `/api/pdfs` or cached in IndexedDB.
  - **Export cancel**: No Blob URL download is triggered, and any temporary off-screen `PrintNotebook` DOM host is unmounted cleanly.
- **Clean conversions stay fast**: When a conversion has **zero** detected discrepancies, do not force unnecessary friction (proceed directly unless the user explicitly requested "Preview"), while still exposing a "Preview" option.
- **Accessibility**: `FidelityPreviewDialog` must trap focus, support Escape to cancel, and announce discrepancy counts via `role="status"` / accessible headings (consistent with `FT-013`).

### Step-by-Step Implementation Plan
1. Implement `src/lib/fidelity.ts` with `ConversionReport`, `FidelityIssue`, and analyzer functions for EPUB import, HTML import, and notebook PDF export.
2. Emit structured diagnostics from `src/lib/epub.ts`, `src/lib/html-page.ts`, `src/lib/pdf-export.ts`, and `src/components/PrintNotebook.tsx`.
3. Build `src/components/FidelityPreviewDialog.tsx` with per-page issue jump list, affected-location display, and Cancel/Confirm controls.
4. Integrate `FidelityPreviewDialog` into `src/components/PdfImport.tsx`, `src/components/SidePanel.tsx`, and `src/components/Library.tsx`.
5. Add Vitest tests (`tests/fidelity-preview.test.ts`) and a Playwright check exercising the three required fixtures (missing/unsupported math, SVG illustration discrepancy, collapsed page) — verifying location display, zero-side-effect Cancel, and clean Confirm.

### Acceptance & Verification Plan
- **Automated**:
  - `npx vitest run tests/fidelity-preview.test.ts` passes for missing math, illustration fallback, and collapsed page fixtures.
  - Verify clicking **Cancel** leaves IndexedDB entity count unchanged (import) and triggers zero downloads (export).
  - Verify clicking **Confirm** completes the import/export cleanly.
- **Interactive check**: User inspects the preview on a degraded EPUB and a filtered notebook export, confirms the affected page/section location is immediately clear, cancels once, then confirms.

---

## Step-Wide Verification Gate

Before marking Step 34 complete, run:
1. `npm run typecheck`
2. `npm test`
3. `npx vitest run tests/corpus-fidelity.test.ts tests/fidelity-preview.test.ts`
4. `npm run build` and `node scripts/corpus-check.mjs`
5. Record human corpus approval, generated-material rubric review (`FT-012`), and interactive discrepancy-preview check (`FT-016`) in Handoff.

## Handoff

Update each checkbox only after recording the outcome, changed paths, exact commands run, and results below the checklist.

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (159 files, 1,507 tests, 1 skipped: the `CORPUS_SHOTS` PDF check, which only `corpus-check.mjs` runs); `npx vitest run tests/corpus-fidelity.test.ts tests/fidelity-preview.test.ts tests/corpus-export.test.ts` ✓ (13 + 8 + 2); `npm run build` ✓; `node scripts/corpus-check.mjs` ✓ (exit 0: 9 fixtures structurally, 22 pages drawn in Chromium, 22-page PDF read back in order); `node scripts/build-ios-renderer.mjs` left the bundle unchanged.

- [ ] FT-012 — Corpus, checker and rubric done; **pending: a reviewer approves the fixtures and expected answers, replaces `generated-study.json` with a real `scripts/pipeline-eval.ts` run and records rubric verdicts** (`tests/fixtures/corpus/RUBRIC.md`; `manifest.json` `approval.status` is `pending`). `tests/fixtures/corpus/`: 9 fixtures in a Zod-validated `manifest.json` — EPUB clean/degraded (MathML inline, display and TeX-annotated; SVG file and inline SVG; citations; degraded: content MathML it can't convert, a picture missing from the book), HTML lesson clean/degraded (`data-math`, `\( \)`, an inline SVG picture, `data-source` citations; degraded: a relative-path picture, an iframe), a PPTX built from `deck.json` with slides made out of order and an orphan (PS-037), a bridge study page (maths and `*` in code kept literal, PS-006), notebooks clean/degraded (handwriting, a 20-line note, an answer page Questions only folds, an HTML page; degraded: a note past the edge, the HTML page empty), and generated explanations/cards. `tests/helpers/corpus.ts` runs each through production code (`parseEpub`, `parseHtmlPage`/`htmlText`/`renderHtmlBody`, `bridge/extract.py`, bridge `markdown()`, `exportReport`, `renderMarkdown`) and reports `{ fixtureId, passed, pageOrderMismatch?, missingByPage[{ pageIndex, kind, expected, detail }] }`, counting the FT-016 preview's findings as losses at their page. `tests/corpus-fidelity.test.ts`: clean fixtures lose nothing; degraded ones report exactly `expectedMissing`; the checker catches swapped slides, a missing page and each element kind. `tests/corpus-export.test.ts`: both notebooks through the real `sectionsPdf`/`notebooksPdf` + `buildPdf` (capture stubbed) give one PDF page per section, folded ones included, in order. `scripts/corpus-check.mjs`: the structural run, then every page drawn in Chromium (KaTeX errors, pictures that didn't load, notes past the 1,376 px page or cut short, empty pages; each sheet grown to its lowest note as the export does), JPEG screenshots built into `corpus.pdf` by `buildPdf` and read back, and `rubric.md` for the reviewer. Screenshots inspected: maths renders, the 20-line note is whole, handwriting and SVGs drawn. Found on the way: generated pages write maths as `\( \)` (`bridge/compose.ts`), which `renderHtmlBody` draws; `$…$` there would stay literal, so the study-page fixture uses the delimiters the pipeline asks for.
- [ ] FT-016 — Preview done and tested; **pending: the interactive check** (open a degraded EPUB — `tests/fixtures/corpus/epub-degraded/` zipped — and a notebook with Questions only on, confirm the page/section location is clear, cancel once, then continue). `src/lib/fidelity.ts`: `ConversionReport`/`FidelityIssue` and `bookReport`, `htmlReport`, `pdfReport`, `exportReport`, `issueCounts`. `src/lib/epub.ts` returns `diagnostics` per chapter (unsupported MathML, SVG kept as its description, a picture missing or unreadable); `src/lib/html-page.ts` returns `diagnostics` per section from the page before sanitising (pictures that can't load, removed frames/objects/forms), plus its existing warnings (scripts removed, section split). `src/components/FidelityPreviewDialog.tsx` (on `Dialog`: focus trapped, Escape cancels, focus starts on Cancel, `role="status"` summary): counts by kind, issues by page as buttons that show that page with a snippet, Cancel / Import or Export anyway / an optional alternative. `PdfImport.tsx`: after an EPUB, HTML page or PDF is read and before `createNotebook`, upload or local caching, a report with issues (or the new "Preview before importing" / "Preview first" option) waits on the dialog; Cancel throws `DeclinedAtPreview` — the file is reported "Not imported: cancelled at the preview." and a shared file stays in the inbox; the import's own Cancel still aborts while it waits; with no import box on screen nothing waits (the existing notice says what was lost). Exports: `exportCheck` (`PrintNotebook.tsx`) builds the report from the notebooks' sections and notes before anything renders; `SidePanel.tsx` shows it when something's flagged or on "Check first", with "Export shown pages only" when Questions only folds pages (the editor passes what's folded); `Library.tsx` shows it when something's flagged. Cancel renders and downloads nothing. `tests/fidelity-preview.test.ts` (8): reports for missing maths and a missing picture (EPUB), a picture and a frame (HTML), a folded page, a note past the edge and an empty page (notebook), each at its page with its label; the dialog's summary, page jump, Escape; a degraded EPUB import — Cancel writes no notebook, Import anyway writes one; a clean HTML page imports without stopping; a Library export — Cancel renders and downloads nothing, Export anyway downloads once, a clean export goes straight through.

[Previous step](33-staging-services-and-real-bridge-checks.md) · [Next step](35-notebook-recovery-and-practice-layers.md)
