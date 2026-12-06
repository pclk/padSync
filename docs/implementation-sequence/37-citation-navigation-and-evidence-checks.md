# 37 · Citation navigation and evidence checks

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

This step builds the **evidence and provenance layer** for study answers and flashcards: stable clickable citation anchors that open the exact slide, PDF region, or lecture recording timestamp beside the answer/card (`FT-017`), claim-by-claim verification of a learner's written explanation against course sources (`FT-028`), and conflict comparison that explicitly surfaces differing assumptions while defaulting to the lecturer's definition (`FT-029`).

- **Why grouped**: All three features share one foundational abstraction—a **structured citation anchor** linking generated text, cards, and explanations back to concrete `source` entities (`SourceData`), PDF pages/regions, and Lectern recording timestamps—and all three depend on source-role metadata (lecturer vs. textbook/external reference) already modeled in `bridge/compose.ts`.
- **Builds on**:
  - [Step 21 · Course scans and extraction](21-course-scans-and-extraction.md) and [Step 24 · Chat history and polling](24-chat-history-and-polling.md).
  - [Step 34 · Content reference corpus and conversion preview](34-content-reference-corpus-and-conversion-preview.md) (fixtures with citations and proofs).
- **Unlocks downstream**:
  - [Step 38 · Course revisions and annotation migration](38-course-revisions-and-annotation-migration.md) (`FT-030` traces changed evidence to cited claims in learner notes using these citation anchors).
  - [Step 40 · Writable problem sheets and weekly references](40-writable-problem-sheets-and-weekly-references.md) (source attribution on interleaved practice).

## Existing Foundations & Key Files

- **Chat rendering & structured annotations**: [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx), [`src/components/chat/Differences.tsx`](../../src/components/chat/Differences.tsx), [`src/lib/differences.ts`](../../src/lib/differences.ts) (`padsync-differences` fenced block + `markDifferences` DOM highlighting pattern), [`src/components/chat/useChat.ts`](../../src/components/chat/useChat.ts).
- **Cards & source quotes**: [`src/lib/types.ts`](../../src/lib/types.ts) (`CardData.source`, `LectureSource`, `SourceData`), [`src/components/cards/CardFace.tsx`](../../src/components/cards/CardFace.tsx), [`src/lib/concept-cards.ts`](../../src/lib/concept-cards.ts).
- **Source previews & lecture playback**: [`src/components/sources/SourcePreview.tsx`](../../src/components/sources/SourcePreview.tsx) (`PdfPreview`, `MarkdownPreview`, `sourceFileUrl`), [`src/lib/source-files.ts`](../../src/lib/source-files.ts), [`src/components/lecture/LecturePanel.tsx`](../../src/components/lecture/LecturePanel.tsx), [`src/components/lecture/LecturePlayer.tsx`](../../src/components/lecture/LecturePlayer.tsx), [`src/lib/lectern.ts`](../../src/lib/lectern.ts) (`WatchTarget`, `htmlLecternLinks`, `pdfLecternLinks`).
- **Pipeline composition & source roles**: [`bridge/compose.ts`](../../bridge/compose.ts) (`sourceKind`, `citeOf`, `{ t: "compare" }`), [`bridge/pages.ts`](../../bridge/pages.ts) (`data-source`, clip links), [`bridge/pipeline.ts`](../../bridge/pipeline.ts), [`src/lib/context.ts`](../../src/lib/context.ts), [`src/lib/prompts.ts`](../../src/lib/prompts.ts).
- **Side panel & workspace layout**: [`src/components/SidePanel.tsx`](../../src/components/SidePanel.tsx), [`src/components/MaterialPanel.tsx`](../../src/components/MaterialPanel.tsx), [`src/components/NotebookEditor.tsx`](../../src/components/NotebookEditor.tsx).
- **Design docs & tests**: [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`docs/developer/10-courses-and-pipeline.md`](../../docs/developer/10-courses-and-pipeline.md), [`docs/developer/11-studying.md`](../../docs/developer/11-studying.md), [`docs/developer/09-chat-and-voice.md`](../../docs/developer/09-chat-and-voice.md), [`tests/differences.test.ts`](../../tests/differences.test.ts), [`tests/lectern-bridge.test.ts`](../../tests/lectern-bridge.test.ts), [`tests/bridge-pipeline.test.ts`](../../tests/bridge-pipeline.test.ts).

---

## FT-017 · Open a citation at its source

**After issue fixes · Evidence** — Environment & input: Accessible course source and stable citation anchor | Related issues: None listed.

### User & System Goal

Let the learner click/tap any citation inside an AI chat answer or flashcard to open the exact cited **slide**, **PDF page/region**, or **recording timestamp** *beside* the originating answer or card, and return cleanly to where they were. When a cited source is unavailable (e.g., Mac bridge offline or source deleted), display the human-readable citation reference gracefully instead of failing silently.

### Codebase Integration Points

- **Citation schema**: Extend `CardData["source"]` in [`src/lib/types.ts`](../../src/lib/types.ts) (currently `{ quote: string; cite?: string }`) with an optional structured `anchor?: CitationAnchor` while keeping backward compatibility with plain `cite` strings.
- **Chat citation parsing & rendering**: [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx) and a new pure module `src/lib/citations.ts` (following the same pure-parser pattern as [`src/lib/differences.ts`](../../src/lib/differences.ts)).
- **Card rendering**: [`src/components/cards/CardFace.tsx`](../../src/components/cards/CardFace.tsx) (line 45 currently renders `card.source.cite` as plain `<span>`).
- **Beside-viewer surfaces**:
  - **PDF / Slide**: Reuse `PdfPreview` in [`src/components/sources/SourcePreview.tsx`](../../src/components/sources/SourcePreview.tsx) (add `initialPage` and optional normalized `region?: { x: number; y: number; w: number; h: number }` highlight overlay) or local PDF cache via `openPdf` ([`src/lib/pdf.ts`](../../src/lib/pdf.ts)) when the source is an imported notebook PDF.
  - **Recording timestamp**: Reuse `LecturePanel` / `LecturePlayer` ([`src/components/lecture/LecturePanel.tsx`](../../src/components/lecture/LecturePanel.tsx)) via `WatchTarget` (`{ module, id, t, end? }`).
  - **Side-by-side drawer/pane**: Open the source in a split/beside drawer in [`src/components/SidePanel.tsx`](../../src/components/SidePanel.tsx) (for notebook chat) and [`src/components/cards/CardsView.tsx`](../../src/components/cards/CardsView.tsx) (for cards) with a **Back to answer / card** control that preserves scroll position and card reveal state.

### Architecture, Data Model & Edge Cases

1. **Stable `CitationAnchor` type (`src/lib/citations.ts` & `src/lib/types.ts`)**:
   ```ts
   export type CitationAnchor =
     | { kind: "pdf"; sourceId?: string; documentId?: string; course?: string; path?: string; page: number; region?: { x: number; y: number; w: number; h: number }; label: string; quote?: string }
     | { kind: "slide"; sourceId?: string; documentId?: string; course?: string; path?: string; slide: number; label: string; quote?: string }
     | { kind: "recording"; sourceId?: string; module: string; recordingId: string; t: number; end?: number; label: string; quote?: string }
     | { kind: "section"; notebookId: string; sectionId: string; concept?: string; label: string; quote?: string };
   ```
   - Every anchor carries a human-readable `label` (e.g., `"L09 notes.pdf, p. 14"`, `"L09 recording at 12:34"`) so unavailable sources always display a clear reference.
2. **Emitting & parsing anchors**:
   - In chat answers, support a structured fenced block (e.g., ```` ```padsync-citations ````) or inline `[cite:c1]` tokens mapped to an anchor table, parsed purely in `src/lib/citations.ts` and rendered as interactive citation chips in [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx).
   - In [`src/lib/concept-cards.ts`](../../src/lib/concept-cards.ts) and [`bridge/pages.ts`](../../bridge/pages.ts), preserve `sourceId`, `page`/`slide`, or `t` when generating cards and Reference quotes so `CardData.source.anchor` is populated automatically.
3. **Resolution & unavailable fallback**:
   - Resolution order for PDF/slide: (1) locally cached PDF in `db.meta` (`pdf-bytes:${documentId}`) if imported as a notebook, (2) live Mac bridge file via `sourceFileUrl(host, course, path)` if `host` is reachable and `source.data.state !== "deleted"`.
   - Resolution for recording: `lecternApi` / `LecturePlayer` at timestamp `t` when bridge/Lectern is reachable.
   - **Unavailable state**: If the source row is marked `deleted`, the Mac bridge is offline, or the PDF is not cached locally, open the beside panel in an **Unavailable source** state showing the full `label`, `quote` (if present), and the reason (e.g., *"Source file is on your Mac — reconnect bridge or download course for offline viewing"*), with a **Return** button.
4. **Edge cases**:
   - Returning to a card must NOT reset the card's revealed state or advance the FSRS queue.
   - Returning to a chat answer must restore the exact message scroll offset.
   - PDF region highlight coordinates must be normalized `[0..1]` relative to page width/height so they scale cleanly across zoom levels and device pixel ratios.

### Step-by-Step Implementation Plan

1. **Data model & pure parser (`src/lib/citations.ts`, `src/lib/types.ts`)**:
   - Define `CitationAnchor`, parser/serializer for chat citation blocks + inline markers, and resolver helper returning `{ status: "ready" | "unavailable", reason?, target? }`.
2. **Source viewer upgrades (`src/components/sources/SourcePreview.tsx`, `src/components/lecture/LecturePanel.tsx`)**:
   - Add `initialPage?: number` and `highlightRegion?: { x: number; y: number; w: number; h: number }` props to `PdfPreview` so it jumps immediately to the cited page/slide and draws a translucent highlight box.
   - Expose a reusable `CitationViewer` component that renders PDF/slide, recording (`LecturePlayer` seeked to `t`), notebook section, or the unavailable-source reference card, with a prominent **Back** button.
3. **Wire into Chat and Cards (`src/components/chat/Message.tsx`, `src/components/cards/CardFace.tsx`, `src/components/SidePanel.tsx`, `src/components/cards/CardsView.tsx`)**:
   - Render clickable citation chips in `Message.tsx` and `CardFace.tsx`.
   - Open `CitationViewer` beside the chat or card without unmounting the originating view.
4. **Tests (`tests/citations.test.ts`)**:
   - Test parsing/rendering of slide, PDF region, and recording timestamp citations, jump target resolution, return-to-origin state preservation, and unavailable-source fallback UI.

### Acceptance & Verification Plan

- **CSV criteria**: *"Open each supported citation type and return to the originating answer or card. Unavailable sources show their reference."*
- **Automated checks**:
  - `npx vitest run tests/citations.test.ts` — covers all 3 citation types (slide, PDF region, recording timestamp), return-to-origin state preservation, and unavailable source rendering with full reference text.
  - Component/Playwright check verifying clicking a citation in both an AI chat message and a revealed flashcard opens the beside viewer at the right page/region/timestamp and clicking **Back** returns without losing card reveal state or chat scroll position.

---

## FT-028 · Check my explanation against course evidence

**After issue fixes · Evidence** — Environment & input: Written explanation and course materials | Related issues: None listed.

### User & System Goal

Let a learner submit a written explanation or proof (typed notes, handwritten working, or a selected passage) and have the AI audit each reasoning step against the course's actual definitions, theorems, and notes—flagging unsupported steps or silent assumptions (e.g., silently assuming symmetry in a proof) and attaching clickable course citations (`FT-017`) to the applicable definition or theorem.

### Codebase Integration Points

- **Prompt & context pipeline**: [`src/lib/prompts.ts`](../../src/lib/prompts.ts) (`DEFAULT_PROMPTS`), [`src/lib/context.ts`](../../src/lib/context.ts) (`buildBundle`), [`src/lib/study.ts`](../../src/lib/study.ts) (`courseOf`, `studyContext`), [`src/lib/sources.ts`](../../src/lib/sources.ts) (`courseNotebooks`, `courseSources`).
- **Structured verdict rendering**: Reuse the fenced-block + inline-mark architecture from [`src/lib/differences.ts`](../../src/lib/differences.ts) and [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx).
- **Citation navigation**: `CitationAnchor` and `CitationViewer` from `FT-017`.

### Architecture, Data Model & Edge Cases

1. **Course evidence context bundling**:
   - When the learner triggers **Check against course evidence** (a dedicated prompt action in [`src/lib/prompts.ts`](../../src/lib/prompts.ts) and the chat composer/section menu), assemble a bundle via [`src/lib/context.ts`](../../src/lib/context.ts) that includes:
     - The learner's current section working (typed notes + rendered ink image + optional lasso crop).
     - Relevant course Reference sections (`data-concept` sections from the course's Reference notebooks, carrying `data-source` ids and source citations) as `course-evidence.md` so the model can cite exact course definitions/theorems rather than generic knowledge.
2. **Structured evidence-check output (`padsync-evidence-check` fenced block)**:
   - Instruct the model to evaluate each claim/step in the learner's explanation and emit a structured block alongside its concise prose:
     ```ts
     export interface EvidenceFinding {
       step: string; // quoted phrase or step label from the learner's work
       status: "supported" | "unsupported" | "missing_assumption" | "contradicts_course";
       explanation: string; // e.g., "Assumes R is symmetric, which is not given by the hypothesis"
       citations: CitationAnchor[]; // links to the applicable course definition/theorem
     }
     ```
   - Parse with a pure helper (`parseEvidenceCheck` in `src/lib/citations.ts` or `src/lib/evidence-check.ts`) so malformed/streaming JSON never breaks message rendering.
3. **UI presentation in `Message.tsx`**:
   - Render a compact **Evidence check** summary card under the AI reply listing each flagged step with a status badge (`Missing assumption`, `Unsupported`, `Contradicts course`, `Supported`), the explanation, and clickable citation chips that open the exact course definition via `FT-017`.
4. **Edge cases**:
   - **No course attached**: If the notebook is outside a course folder, still allow checking against the notebook's own earlier sections and explicitly note `"No course sources linked — checked against this notebook only."`
   - **Handwritten-only proof**: Rely on the section render (`renders: true` in `ContextOptions`) and quote the step by line/formula description so the learner can locate it immediately.
   - **Unverified / hallucinated citation**: Validate that every `sourceId` or `concept` in `citations` exists in the supplied course evidence; downgrade unmatched citations to an explicit `"Unverified reference"` label rather than a broken link.

### Step-by-Step Implementation Plan

1. **Evidence context builder (`src/lib/evidence-check.ts`)**:
   - Build `courseEvidenceFile(notebookId, sectionId)` pulling the course's Reference definitions/theorems (with their `data-source` IDs and page/timestamp citations) within `MAX_BUNDLE_BYTES`.
   - Define `EvidenceFinding` schema, prompt instructions, and pure `splitEvidenceCheck(output)` parser.
2. **Prompt & UI integration (`src/lib/prompts.ts`, `src/components/chat/Composer.tsx`, `src/components/chat/Message.tsx`)**:
   - Add a **Check against course** action in the prompt menu / chat composer when inside a course notebook.
   - Render `EvidenceCheckCard` in `Message.tsx` with clickable `FT-017` citation chips.
3. **Tests (`tests/evidence-check.test.ts`)**:
   - Fixture test: a proof that silently assumes symmetry alongside a course definition of relations/equivalence relations; verify `courseEvidenceFile` includes the course definition, `splitEvidenceCheck` extracts the `missing_assumption` finding, and the citation anchor resolves to the course definition.

### Acceptance & Verification Plan

- **CSV criteria**: *"On a proof that silently assumes symmetry, flag the relevant step and link the applicable course definition."*
- **Automated checks**:
  - `npx vitest run tests/evidence-check.test.ts` — verifies context assembly, structured finding parsing, citation validation, and UI rendering of the flagged step + clickable definition link.
- **Live/bridge check**: Run the **Check against course** prompt on a seeded proof notebook with a silent symmetry assumption and verify the returned card flags the assumption step and opens the course definition beside the reply.

---

## FT-029 · Compare conflicting sources using the lecturer’s definition by default

**After issue fixes · Evidence** — Environment & input: Identifiable lecturer and reference sources | Related issues: None listed.

### User & System Goal

When course materials contain conflicting definitions or conventions (for example, the lecturer's slides/recording vs. a textbook defining "path" or "natural numbers" differently), explain the difference in assumptions, show **both** sources with citations, and **use the lecturer's definition/convention by default** in course answers when available.

### Codebase Integration Points

- **Source authority classification**: [`bridge/compose.ts`](../../bridge/compose.ts) (`sourceKind(u)` lines 55–61 already distinguishes `"the lecturer, in a recording (speech recognition)"`, `"the course's lecture summary"`, `"a textbook"`, `"a recitation"`, etc., and `{ t: "compare", ids, text, cite }` blocks).
- **Source metadata**: [`src/lib/types.ts`](../../src/lib/types.ts) (`SourceData` — add optional `authority?: "lecturer" | "course" | "textbook" | "external"` inferred from path/class and editable on the Sources page).
- **Pipeline & chat prompts**: [`bridge/compose.ts`](../../bridge/compose.ts) (Reference composition prompt), [`src/lib/context.ts`](../../src/lib/context.ts) / `src/lib/evidence-check.ts` (new module from `FT-028`, chat prompt instructions when course sources are attached).
- **Comparison UI**: [`bridge/pages.ts`](../../bridge/pages.ts) (side-by-side `.compare` blocks in Reference HTML) and [`src/components/chat/Message.tsx`](../../src/components/chat/Message.tsx) (structured comparison block for chat answers).

### Architecture, Data Model & Edge Cases

1. **Deterministic source authority precedence**:
   - Define a shared precedence order in `bridge/compose.ts` and `src/lib/sources.ts`:
     1. `lecturer` (lecture recordings, lecture slides/notes, lecturer's own summaries)
     2. `course` (recitations, tutorials, official course handouts)
     3. `textbook` / `external` (textbooks, outside reference books — matching `OUTSIDE` regex in `bridge/compose.ts` or user-tagged)
   - Allow overriding a source's authority in `SourceData.authority` on [`src/components/sources/SourcesView.tsx`](../../src/components/sources/SourcesView.tsx) if filename heuristics misclassify a file.
2. **Prompt & composition contract**:
   - In [`bridge/compose.ts`](../../bridge/compose.ts), explicitly instruct the composer: when two sources conflict in definition, convention, or assumptions, emit a `{ t: "compare", ids, text, cite }` block explaining the assumption difference, **adopt the lecturer's definition as the default convention** in all `say`/worked-example/recall blocks, and cite both sources.
   - In course chat answers (`course-evidence.md` / system instruction), tag every supplied passage with its authority (`[Lecturer]`, `[Course]`, `[Textbook]`) and enforce the rule: *"When the lecturer's source and a textbook or reference source disagree, use the lecturer's convention in your answer, state which convention you are using, explain how the assumptions differ, and cite both sources."*
3. **Structured conflict display in chat**:
   - Support an optional `padsync-source-comparison` fenced block (or extend the comparison card in `Message.tsx`) showing:
     - **Default used**: Lecturer's convention (with clickable `FT-017` citation)
     - **Alternative source**: Textbook/reference convention (with clickable `FT-017` citation)
     - **Key difference in assumptions**: 1–2 crisp sentences.
4. **Edge cases**:
   - **No lecturer source available**: If only textbook/external sources define the term, state `"Using textbook convention (no lecturer definition found in course sources)"` rather than claiming it is the lecturer's.
   - **Two lecturer sources disagree** (e.g., Week 2 slide vs. Week 7 errata): Prefer the newer `modifiedAt` / later week and flag the revision explicitly.

### Step-by-Step Implementation Plan

1. **Source authority metadata (`src/lib/types.ts`, `src/lib/sources.ts`, `bridge/compose.ts`)**:
   - Add `SourceAuthority = "lecturer" | "course" | "textbook" | "external"` and `inferSourceAuthority(path, sourceClass)`.
   - Include authority labels in `bridge/compose.ts` unit JSON and in `courseEvidenceFile`.
2. **Composer & chat prompt rules (`bridge/compose.ts`, `src/lib/evidence-check.ts`)**:
   - Update composer prompt and course-chat prompt to require lecturer-default precedence + explicit assumption comparison + dual citations.
3. **Comparison rendering (`bridge/pages.ts`, `src/components/chat/Message.tsx`)**:
   - Label the lecturer's column as **Course default (Lecturer)** in `.compare` blocks and render the structured source-comparison card with `FT-017` citation links in `Message.tsx`.
4. **Tests (`tests/source-precedence.test.ts`, `tests/bridge-pipeline.test.ts`)**:
   - Unit test `inferSourceAuthority` across lecture recordings, slides, tutorials, and textbooks.
   - Fixture test: lecturer defines a "path" as allowing repeated vertices while textbook defines a "path" as simple (no repeated vertices); verify the prompt/composer input orders lecturer first, the parsed comparison card marks lecturer as default, and both citations resolve.

### Acceptance & Verification Plan

- **CSV criteria**: *"Where the lecturer and textbook define paths differently, use the lecturer’s convention in the answer and cite both definitions."*
- **Automated checks**:
  - `npx vitest run tests/source-precedence.test.ts tests/evidence-check.test.ts tests/citations.test.ts tests/bridge-pipeline.test.ts`
- **Rubric/live check**: Seed a course with a lecturer slide and textbook excerpt defining "path" differently, ask a course question about paths, and verify the answer applies the lecturer's convention, explains the differing assumptions, and provides clickable citations to both sources.

---

## Step-Wide Verification Gate

Run all of the following before marking Step 37 done:

```bash
npm run typecheck
npm test
npm run build
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npm run lint` ✓; `npm test` ✓ (1,553 tests, 1 skipped, before the last two test files; then `npx vitest run tests/citations.test.ts tests/evidence-check.test.ts` ✓ 7 + 7); `xcodebuild test` ✓ (211 tests in 60 suites); `npm run build:ios-renderer` (chip styles) then `npm run check:ios-renderer` ✓; `npm run build`, `npm run serve:devices`, `node scripts/two-device/citations.mjs` ✓ (3 checks, added to `npm run check:devices`) and `course-offline.mjs` ✓ again (its PDF helpers moved to `scripts/two-device/pdf-fixture.mjs`).

- [x] FT-017 — Done. `src/lib/citation-types.ts` (`CitationAnchor`: pdf with normalised region, slide, recording, section; every one with a readable label) and `src/lib/citations.ts`: `parseAnchor` (untrusted JSON, regions clamped to [0,1]), `splitCitations` (a reply's ```padsync-citations block, hidden while unfinished), `markCitations` (`[cite:id]` → chip buttons, not inside code), `resolveAnchor` (cached PDF → the Mac bridge's file → recording via the bridge → notebook page; otherwise unavailable with a reason: source removed, bridge off, PDF not on this device), `anchorForQuote` + `placeInCite` (a quote from the course's Reference page → its `data-source`, the page/slide/time its citation names, a clip's `data-watch`). Cards get anchors automatically when saved from proposals (`cards.ts` `anchorQuotes`; `CardData.source.anchor`). `src/components/CitationViewer.tsx`: the cited PDF/slide page with the region marked (`PdfPageView`, from this device's copy or the bridge's file), `LecturePlayer` at the cited second, the notebook page, or the reference in full with why; Back (and Escape). Opened through a `padsync:citation` event: over the chat panel (`ChatPanel.tsx`, the chat stays mounted underneath, scroll kept) or beside the card (`CardsView.tsx` aside, the card stays as it was). Chips in replies (`Message.tsx`) and on cards (`CardFace.tsx`). The chat agent is told the format (`bridge/harness-tools.ts`); spoken replies drop citations (`bridge/speech-text.ts`). Tests: `tests/citations.test.ts` (each kind parsed and refused, block splitting, places in citations, anchors from a Reference page for a PDF, a slide deck and a lecture clip, every resolution path, a reply's chips opening the viewer with the bridge off — reference, quote and reason shown — and Back with the same reply element still there, tokens without anchors and in code left alone). Browser (`citations.mjs`): a revealed card's citation opens its uploaded PDF's page beside it with the region marked (60% of the page's width, as anchored); Back returns to the card still revealed, no review written; a card citing a removed source shows "Old slides, slide 3", its quote and "removed from the course". Not run live: a recording citation in a real Lectern session (needs the bridge; resolution and the player are reused), and a chat answer from a real model carrying citations.
- [ ] FT-028 — Built and tested; **pending: the live check** — "Check against course" on a seeded proof notebook with a real bridge and model, confirming the flagged step and the definition opening beside the reply. `src/lib/evidence-check.ts`: `courseEvidenceFile` (`course-evidence.md`: every passage of the course's Reference pages with `[source:id] [Authority] (concept)` and its citation, lecturer's first, capped at 400 kB; outside a course, this notebook's pages and "No course sources linked — checked against this notebook only."), the answer format, `splitEvidenceCheck`, `verifyCitations` / `knownEvidence` (a citation counts only when its source or concept is the course's; else "Unverified reference"). New built-in prompt "Check against course" (`src/lib/prompts.ts` and `ios/PadSync/Controls/DeviceSettings.swift`, kept equal; the defaults are now 8, which is `MAX_PROMPTS`, so adding a ninth custom prompt needs one removed first); `useChat.ts` sends `course-evidence.md` with that prompt or a question asking to check against the course. `EvidenceCheckCard` (`src/components/chat/EvidenceCards.tsx`) under the reply: status badges, explanation, citation chips opening beside the chat. Tests: `tests/evidence-check.test.ts` (the fixture proof assuming symmetry: the course definition is in the evidence first and tagged Lecturer; the `missing_assumption` finding is parsed and its definition link is verified and opens `src-notes` p. 12; an invented source shows as unverified; outside a course; the prompt and free wording).
- [ ] FT-029 — Built and tested; **pending: the live check** with a course whose lecturer and textbook disagree (a real Reference composed, and a chat answer). `sourceAuthority` (set on the Sources page — a select beside the open file, `SourceData.authority` — else from path and kind: recordings and lecture material → lecturer, tutorials/recitations/problems → course, Textbooks/Readings folders → textbook), `AUTHORITY_RANK`, `LECTURER_FIRST` in the evidence file; the Reference composer is told the lecturer's convention decides, with a `compare` block (`bridge/compose.ts`); `splitSourceComparison` puts the higher-authority side first whatever the model's order, and `SourceComparisonCard` shows "Used here · Lecturer" beside "Also in your sources · Textbook" with citations and the difference. Tests in `tests/evidence-check.test.ts` (inference and override; the textbook-first block shown lecturer-first).

[Previous step](36-course-downloads-and-iphone-cards.md) · [Next step](38-course-revisions-and-annotation-migration.md)
