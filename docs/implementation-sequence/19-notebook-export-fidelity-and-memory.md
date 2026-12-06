# 19 · Notebook export fidelity and memory

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step hardens both notebook PDF/PNG export entry points — the in-editor `SidePanel` export (`notebookPdf` / `copySectionImage`) and the off-screen `Library` export (`notebooksPdf`) — so exported pages are complete, uncropped, faithful to imported HTML lessons, and bounded in memory.

- **Builds on**: [18 · Markdown and EPUB fidelity](18-markdown-and-epub-fidelity.md) (shared `SectionContent` / HTML / markdown rendering fidelity).
- **Depended on by**: [20 · Renderer and offline asset builds](20-renderer-and-offline-asset-builds.md) (any shared `SectionContent` / CSS adjustments used by export must stay in sync with the iOS bundled renderer) and later study export features ([44 · Study exports and daily sessions](44-study-exports-and-daily-sessions.md)).
- **Cross-cutting invariants & pitfalls**:
  - `src/lib/export.ts` (`sectionPng`) is shared by **three** callers: `copySectionImage` (`SidePanel.tsx`), `sectionPages` (`pdf-export.ts` → both `SidePanel.tsx` and `PrintNotebook.tsx`), and `src/lib/ask-bundle.ts` (AI context screenshots). Any height-measurement or DOM-capture change in `sectionPng` must remain safe under CSS `zoom` in the editor (`SectionView.tsx` wraps `<section>` in `style={{ width: PAGE_WIDTH, zoom }}`) AND at `zoom: 1` off-screen (`PrintNotebook.tsx`).
  - Both `PS-025`, `PS-026`, `PS-027`, and `PS-030` converge on a single architectural opportunity: `PrintNotebook.tsx` (`PrintSection`) can serve as the canonical, single-section-at-a-time off-screen renderer for both library export and collapsed/unmounted sections during editor export.
  - Because `sectionPng` uses `html-to-image`'s `toCanvas` and composites PDF pages + ink strokes onto a 2D `<canvas>`, always release `ImageBitmap` (`bmp.close()`) and reset temporary `<canvas>` dimensions (`canvas.width = 0; canvas.height = 0`) after JPEG encoding so Safari/iPadOS releases backing stores promptly.

## Key Files & References

- [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) — `notebookPdf`, `sectionPages`, `buildPdf`, `PdfPage`
- [src/lib/export.ts](../../src/lib/export.ts) — `sectionPng`, `copySectionImage`, `sectionSource`, `RenderOmit`
- [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) — `PrintSection`, `notebooksPdf`
- [src/components/SidePanel.tsx](../../src/components/SidePanel.tsx) — editor `exportPdf` (line 132) and `copyImage` (line 119)
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) — `questionsOnly`, `packMap`, `questionColumn`, `els` ref map (`sectionEl`)
- [src/components/SectionView.tsx](../../src/components/SectionView.tsx) — live editor markup for `section.data.html`, `TextBox` (`data-textbox="1"`), `height` calculation
- [src/components/SectionContent.tsx](../../src/components/SectionContent.tsx) — `SectionHeader`, `MarginColumn`, `Blocks`, `HtmlColumn`, `HtmlBackdrop`, `htmlPx`
- [src/components/Library.tsx](../../src/components/Library.tsx) — library multi-notebook `notebooksPdf` caller (line 692)
- [src/lib/pack.ts](../../src/lib/pack.ts) — `questionColumn`, `PackPage`, `parsePack`
- [src/lib/ask-bundle.ts](../../src/lib/ask-bundle.ts) — secondary caller of `sectionPng`
- [tests/pack.test.ts](../../tests/pack.test.ts) — existing annotation pack / `questionColumn` tests
- [tests/html-page.test.ts](../../tests/html-page.test.ts) — existing HTML page parser/sanitizer tests
- [docs/developer/10-courses-and-pipeline.md](../../docs/developer/10-courses-and-pipeline.md) — padSync HTML page layout and CSS scoping contract

---

## PS-025 · Questions only can omit collapsed pages from a whole-notebook PDF

**High · Confirmed · Editor PDF export** — Primary: [src/lib/pdf-export.ts](../../src/lib/pdf-export.ts) (near line 18)

### Problem & Root Cause
- In `src/components/SidePanel.tsx` (lines 132–141), `exportPdf` calls `notebookPdf(p.sections, p.sectionEl, ...)` passing **all** sections of the notebook (`p.sections`) and the editor's DOM lookup `p.sectionEl` (which reads `els.current.get(id)` in `src/components/NotebookEditor.tsx`, populated by `SectionView`'s `sectionRef` callback).
- When `questionsOnly` is enabled on an annotation-pack notebook (`NotebookEditor.tsx` lines 167–173), `questionColumn(sections, packMap, expanded)` (`src/lib/pack.ts`) collapses runs of non-question pages (answers, sheets, reading material) into fold bars instead of mounting `<SectionView>` for them. Those collapsed sections have no mounted DOM element, so `sectionEl(s.id)` returns `undefined`.
- In `src/lib/pdf-export.ts` (lines 14–18), `sectionPages` silently skips missing elements:
  ```ts
  const el = sectionEl(s.id);
  if (!el) continue;
  ```
- **Impact**: Exporting a whole-notebook PDF while "Questions only" is active succeeds without error while silently dropping all collapsed answer/material pages and any ink/typed annotations on them.

### Affected Callers & Edge Cases
- `SidePanel.tsx` (`exportPdf`) is the primary caller of `notebookPdf`. `PrintNotebook.tsx` (`notebooksPdf`) calls `sectionPages` directly.
- Edge cases:
  - Partially expanded annotation pack: some collapsed runs expanded by the user, others still folded. Every section in `p.sections` must appear in original `order`, not just mounted ones.
  - All sections collapsed (or a filter hiding every page): `buildPdf([])` previously threw `"Nothing to export"`, whereas the notebook actually has sections.
  - Sections with ink strokes, pasted images, typed notes, PDF backgrounds, or `section.data.html` that are currently folded must render identically to when unfolded.
  - Do **not** toggle `questionsOnly` UI state visibly on screen during export (which would jump scroll position and mutate persisted `padsync.questionsOnly.<id>` state).

### Implementation Plan
1. **Never silently drop requested sections in `sectionPages`** (`src/lib/pdf-export.ts`):
   - If `sectionEl(s.id)` returns `undefined` (or if the exported `pages.length !== sections.length`), fail explicitly with a descriptive error (e.g., `throw new Error(\`Could not render section ${i + 1} of ${sections.length}\`)`) rather than `continue`.
2. **Render editor PDF exports independently of the active `questionsOnly` filter**:
   - Either route `SidePanel.tsx`'s `exportPdf` through the off-screen per-section exporter (`notebooksPdf([p.notebookId], ...)` once `PS-026`, `PS-027`, and `PS-030` are in place so it supports HTML pages, accurate textbox height, and bounded memory), **or** give `sectionPages` / `notebookPdf` an off-screen fallback renderer for any section where `sectionEl(s.id)` is missing.
   - Routing `SidePanel.tsx` to the unified off-screen single-section renderer (or passing a per-section mount helper from `PrintNotebook.tsx`) guarantees identical output regardless of `questionsOnly`, zoom level, active `TextEditor` focus, or viewport culling.
3. **Assert completeness**:
   - Verify `pages.length === expectedSectionCount` before calling `buildPdf(pages)` so any future regression that drops a section fails loudly.

### Verification & Regression Tests
- Add a unit test (e.g., `tests/pdf-export.test.ts`) verifying:
  - `sectionPages` throws instead of silently skipping when `sectionEl` returns `undefined` for one of several sections.
  - Exporting a mixed question + answer annotation-pack notebook with `questionsOnly` ON vs OFF produces the exact same page count, section order, and annotations.
- Run: `npx vitest run tests/pdf-export.test.ts tests/pack.test.ts`

---

## PS-026 · Library PDF export drops imported HTML lesson content

**High · Confirmed · Library PDF export** — Primary: [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (near line 19)

### Problem & Root Cause
- Imported HTML lessons (parsed by `parseHtmlPage` in `src/lib/html-page.ts` via `PdfImport.tsx`) and pipeline-generated course pages store their content in `section.data.html` (`{ body, css, width, ... }`) with `section.data.blocks = []`.
- In `src/components/SectionView.tsx` (lines 122–135), the live editor branches on `section.data.html`:
  ```tsx
  {section.data.html ? (
    <>
      <HtmlBackdrop html={section.data.html} />
      <div ref={contentRef} className="section-content absolute left-0 top-0">
        <HtmlColumn html={section.data.html} />
      </div>
    </>
  ) : (
    <div ref={contentRef} className={`section-content absolute top-0 px-14 pt-8 pb-6${section.data.chapter ? " book-prose" : ""}`} ...>
      {!section.data.pdf && <SectionHeader section={section} index={p.index} />}
      <Blocks blocks={section.data.blocks} />
    </div>
  )}
  ```
- In `src/components/PrintNotebook.tsx` (lines 13–38), `PrintSection` unconditionally renders `<SectionHeader>` and `<Blocks blocks={section.data.blocks} />` and **never checks `section.data.html`** (nor applies `book-prose` when `section.data.chapter` is set).
- **Impact**: Library PDF export outputs the lesson title/header and any ink/textboxes on a blank page, completely dropping the HTML lesson text, scoped styles, and embedded images.

### Affected Callers & Edge Cases
- `Library.tsx` (`notebooksPdf`) and, if unified under PS-025, `SidePanel.tsx`.
- Edge cases:
  - HTML pages with scoped `<style>` (`scopeCss` in `HtmlColumn`) and embedded `<img>`s (data URIs or blob/HTTP URLs): `img.decode()` must wait for images inside `HtmlColumn` to finish decoding before `sectionPng` captures.
  - Layout height: in `SectionView.tsx`, `.section-content` for HTML pages is `absolute left-0 top-0`, which does not expand its parent `<section>`'s `minHeight` unless explicitly measured. In `PrintSection`, either keep `.section-content` in normal flow (non-absolute, as in `ios/renderer/main.tsx` lines 20–27) OR measure `contentEl.offsetHeight` after mount and update the `<section>` height before calling `sectionPng`. Keeping `.section-content` in normal flow (`relative` with `z-0` above `HtmlBackdrop`) lets the browser compute the exact height automatically AND ensures `sectionEl.offsetHeight` covers the full HTML lesson!
  - Also preserve `section.data.chapter ? " book-prose" : ""` on non-HTML `.section-content` so exported EPUB chapters match editor typography.

### Implementation Plan
1. Update `PrintSection` in `src/components/PrintNotebook.tsx` to import `HtmlBackdrop` and `HtmlColumn` from `./SectionContent` and mirror `SectionView.tsx`'s `section.data.html` branch:
   - When `section.data.html` is truthy, render `<HtmlBackdrop html={section.data.html} />` and `<div className="section-content relative"><HtmlColumn html={section.data.html} /></div>` (without `<SectionHeader>` / `<Blocks>`, matching `SectionView.tsx` and `ios/renderer/main.tsx`).
   - When `section.data.html` is falsy, include `${section.data.chapter ? " book-prose" : ""}` on `.section-content` alongside `<MarginColumn>`, `<SectionHeader>`, and `<Blocks>`.
2. Ensure `sectionPng` (`src/lib/export.ts` lines 23–29) measures `.section-content` height accurately for HTML sections: `<HtmlColumn>` renders `<div data-html-page className="html-page">` as a direct child of `.section-content`, so `k.offsetTop + k.offsetHeight` (or `content.offsetHeight`) includes the full rendered HTML lesson height.

### Verification & Regression Tests
- Add a test in `tests/pdf-export.test.ts` (or a Playwright/jsdom test) that mounts `PrintSection` for a section with `data.html` containing distinctive text, scoped CSS, and an `<img>`, plus ink/textbox annotations:
  - Assert `[data-html-page]` and `[data-html-backdrop]` render with the lesson text and image beneath the annotations.
  - Assert `sectionPng` receives a non-trivial height covering the HTML content.
- Manual/Chromium check: import an HTML lesson with text and images, annotate it, export from Library, reopen the PDF, and verify both the HTML lesson (text + images) and annotations appear.

---

## PS-027 · Export crops tall typed notes at the bottom of a section

**Medium · Confirmed · PNG and PDF export** — Primary: [src/lib/export.ts](../../src/lib/export.ts) (near line 31)

### Problem & Root Cause
- In `src/lib/export.ts` (lines 31 and 34):
  ```ts
  const textBottom = texts.reduce((m, t) => Math.max(m, t.data.y + 60), 0);
  const imageBottom = (await liveChildren<ImageEntity>(section.id, "image")).reduce((m, t) => Math.max(m, t.data.y + t.data.h), 0);
  const height = Math.ceil(Math.min(sectionEl.offsetHeight, Math.max(section.data.pdf?.height ?? 0, contentBottom, inkBottom, textBottom, imageBottom) + 48));
  ```
- `TextBoxData` stores `{ x, y, w, text, fontSize, color }` with **no stored height** — height depends on wrapped markdown/KaTeX layout. Hardcoding `t.data.y + 60` underestimates any multiline or wrapped note: as confirmed in the CSV evidence, a 20-line note at `y = 100` extending to `y = 580` produced `textBottom = 160` and `height = 160 + 48 = 208` CSS px in both unit tests and real Chromium, cropping the bottom lines.
- Secondary clamp bug:
  - `src/components/PrintNotebook.tsx` line 56 estimates `minHeight` before mount using `t.data.y + 200`. If a tall note at `y = 100` is 500 px tall (`bottom = 600`), `sectionEl.offsetHeight` is only `300` (if `section.data.minHeight` is smaller), and `Math.min(sectionEl.offsetHeight, ...)` in `export.ts` line 34 would **still clamp and crop it** unless `PrintSection` (and `SectionView.tsx`) expands to fit measured textbox bottoms, or `sectionPng` does not clamp below the measured textbox bottom!
  - Similarly in `src/components/SectionView.tsx` line 76, `textBottom` uses `t.data.y + 120` (+ 200 padding = `y + 320`), so a note taller than 320 px can overflow `<section style={{ height }}>` in the editor too.

### Affected Callers & Edge Cases
- `sectionPng` (`src/lib/export.ts`) is called by:
  - `copySectionImage` (`src/components/SidePanel.tsx`)
  - `sectionPages` (`src/lib/pdf-export.ts` → `SidePanel.tsx` and `PrintNotebook.tsx`)
  - `src/lib/ask-bundle.ts` (lines 76, 96) — note `omit.notes` may be `true` here! When `omit.notes` is `true`, `[data-textbox]` elements are filtered out and must **not** inflate `textBottom`.
- Edge cases:
  - **CSS `zoom` in `SectionView.tsx`**: `offsetTop` and `offsetHeight` on `[data-textbox="1"]` (positioned `absolute` directly inside `<section className="relative">`) are in unzoomed CSS layout pixels relative to `sectionEl`, which is zoom-invariant! Verify `tbEl.offsetParent === sectionEl`; if using `getBoundingClientRect()` as a fallback, divide by the effective scale (`sectionEl.getBoundingClientRect().width / PAGE_WIDTH`).
  - **KaTeX / web fonts**: wait for `document.fonts.ready` (already done in `PrintNotebook.tsx`; ensure layout has settled before measuring).
  - **Active `TextEditor` (`<textarea data-textbox="1">`)**: `TextEditor` also carries `data-textbox="1"` and sets `el.style.height = scrollHeight`, so measuring `[data-textbox]` covers both rendered `TextBox` `<div>`s and active `<textarea>`s.
  - **Fallback when no DOM textbox is measured** (e.g., jsdom where `offsetHeight === 0`): keep `Math.max(domBottom, t.data.y + 60)` as a minimum floor so zero-layout test environments don't collapse to `y + 0`.

### Implementation Plan
1. **Measure actual rendered textbox bounds in `src/lib/export.ts`**:
   - When `!omit.notes`, query `sectionEl.querySelectorAll<HTMLElement>("[data-textbox]")`.
   - For each element, compute its bottom relative to `sectionEl`: `el.offsetTop + el.offsetHeight` (or `Math.max(el.offsetHeight, el.scrollHeight)`), taking the max across all `[data-textbox]` elements and keeping the `texts.reduce((m, t) => Math.max(m, t.data.y + 60), 0)` floor for environments without layout.
2. **Avoid premature clamping to an underestimated `sectionEl.offsetHeight`**:
   - In `PrintNotebook.tsx`, after mounting a section and awaiting `document.fonts.ready` + image decode, measure `[data-textbox]` bottoms and, if `measuredBottom + 48 > sectionEl.offsetHeight`, update `sectionEl.style.minHeight` (or re-render with updated `minHeight`) before calling `sectionPng` so the `<section>` background/paper template covers the full note.
   - In `src/lib/export.ts` line 34, compute `needed = Math.max(section.data.pdf?.height ?? 0, contentBottom, inkBottom, textBottom, imageBottom) + 48` and allow `height` to reach `needed` when a textbox overflows `sectionEl.offsetHeight` (or ensure `sectionEl` is grown first), while keeping `Math.min(sectionEl.offsetHeight, ...)` only for blank trailing space.

### Verification & Regression Tests
- Add a regression test in `tests/pdf-export.test.ts` (and/or a Playwright script if Chromium is available) with a 20-line wrapped textbox at `y = 100` (mocking `offsetTop = 100`, `offsetHeight = 480` in jsdom, plus real Chromium layout check):
  - Assert `toCanvas` is called with `height >= 628` (`580 + 48`), not `208`.
  - Assert `omit: { notes: true }` excludes the textbox from `textBottom`.
- Manual/Chromium check: export a page ending in a 20-line typed note via both Copy Image (PNG) and Export PDF (editor + library) and confirm the final line is intact with bottom padding.

---

## PS-030 · Large exports mount and decode an entire notebook before capture

**Medium · Risk · Library export performance** — Primary: [src/components/PrintNotebook.tsx](../../src/components/PrintNotebook.tsx) (near line 51)

### Problem & Root Cause
- In `src/components/PrintNotebook.tsx` (lines 48–68), `notebooksPdf` processes each notebook by:
  1. Calling `await Promise.all(sections.map(...))` (lines 51–61) to load all `stroke`, `textbox`, and `image` entities for **every section in the notebook** into memory simultaneously.
  2. Calling `flushSync(() => root.render(<>{pages.map(...)}</>))` (line 62) to mount **every `<PrintSection>`** in the notebook into the DOM at once.
  3. Calling `await Promise.all([...host.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)))` (line 64) to decode **every image in the entire notebook** concurrently before capturing even page 1.
  4. Only then calling `sectionPages(sections, ...)` sequentially, while all mounted DOM nodes and decoded bitmaps remain alive in `host` until the entire notebook finishes.
- **Impact**: On large illustrated notebooks (e.g., 32–200+ pages with pasted images or HTML figures), peak DOM + decoded-image bitmap memory scales linearly with total notebook size, risking UI jank or Safari/iPadOS tab termination (`OOM`) before export completes.

### Affected Callers & Edge Cases
- `Library.tsx` (line 692) calls `notebooksPdf(nbs, onProgress)`.
- If `SidePanel.tsx` also uses this single-section off-screen path (for `PS-025`), both entry points benefit immediately.
- Edge cases:
  - **Progress reporting**: `onProgress(done, total)` must still report smooth, monotonic progress across all notebooks and sections (same contract as `n + done / total, notebookIds.length` or total-section progress).
  - **Section ordering & index**: `<SectionHeader section={section} index={i} />` displays `Section ${index + 1}` when `title` is absent; pass the true 0-based section index `i` even when rendering one section at a time.
  - **Event-loop responsiveness**: yielding one frame (`requestAnimationFrame` / `setTimeout(0)`) between sections keeps the progress UI responsive during large exports.
  - **Canvas backing-store cleanup**: in `src/lib/pdf-export.ts` (`sectionPages`, lines 21–32), explicitly zero out `canvas.width = 0; canvas.height = 0;` after `canvas.toBlob(...)` completes so WebKit releases the GPU/RAM backing buffer immediately instead of waiting for GC.
  - **Fonts**: `await document.fonts.ready` only needs to run once (or after mounting a section with new font families/KaTeX).
  - **Empty notebooks**: a notebook with 0 sections is skipped; if all selected notebooks are empty, `buildPdf([])` still throws `"Nothing to export"`.

### Implementation Plan
1. **Refactor `notebooksPdf` in `src/components/PrintNotebook.tsx` to stream one section at a time**:
   - Load `const sections = await liveSections(id)`.
   - Loop `for (const [i, s] of sections.entries())`:
     - Load only `s`'s `strokes`, `texts`, and `images` from Dexie.
     - Compute initial `minHeight` and `flushSync(() => root.render(<PrintSection key={s.id} section={s} index={i} minHeight={minHeight} texts={texts} images={images} />))`.
     - Await `Promise.all([...host.querySelectorAll("img")].map((img) => img.decode().catch(() => undefined)))` and `await document.fonts.ready`.
     - Adjust height if measured `[data-textbox]` / `.section-content` exceeds `minHeight` (per `PS-026` / `PS-027`).
     - Capture the single section via `sectionPages([s], (sid) => (sid === s.id ? el : undefined))` (or a dedicated `renderSectionPage(s, el)` helper exported from `src/lib/pdf-export.ts`).
     - Push the resulting `PdfPage` into `parts`, then unmount/clear (`flushSync(() => root.render(null))`) before starting the next section so DOM nodes and decoded image bitmaps are eligible for immediate release.
     - Call `onProgress?.(n + (i + 1) / sections.length, notebookIds.length)`.
2. **Release temporary canvas memory in `src/lib/pdf-export.ts`**:
   - In `sectionPages` / `renderSectionPage`, wrap `bmp` and `canvas` cleanup in `try / finally` (`bmp.close(); canvas.width = 0; canvas.height = 0;`).

### Verification & Regression Tests
- Add a unit test in `tests/pdf-export.test.ts` verifying:
  - During `notebooksPdf` over a multi-section notebook (e.g., 10 sections), at most 1 `[data-section-id]` element is mounted in `document.body` at any capture point.
  - Output `PdfPage` order matches the notebook's `sections` order across multiple notebooks, and `onProgress` advances monotonically.
- Benchmark in headless Chromium with 1, 8, and 32 illustrated pages: record peak JS heap / mounted DOM node count / total export time before and after, and reopen the generated PDF to verify page count, order, and completeness.

---

## Step-Wide Verification Gate

Run before marking Step 19 complete:
```bash
npm run typecheck
npx vitest run tests/pdf-export.test.ts tests/pack.test.ts tests/html-page.test.ts
npm test
npm run lint
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/pdf-export.test.ts tests/pack.test.ts tests/html-page.test.ts` ✓ (29 tests, 9 of them new in `tests/pdf-export.test.ts`, jsdom); `npm test` ✓ (141 files, 1,332 tests); `npm run lint` ✓. Real Chromium (Playwright with the cached Chromium build; `PrintSection` + `sectionPng` bundled with Vite, the store stubbed, the layout classes inlined): a 20-line note at y = 100 in a 300 px section measured a bottom of 628 and was captured 676 px tall (628 + 48; the old estimate gave 208); an HTML lesson grew its section to 1,182 px, the height of its `[data-html-page]`, and was captured at 1,182 px with its scoped style ✓.

- [x] PS-025 — Fixed. `sectionPages` (`src/lib/pdf-export.ts`) throws `Could not render section i of n` for a section without an element and checks the page count, instead of skipping. The editor's Export PDF (`src/components/SidePanel.tsx`) now uses `sectionsPdf` (`src/components/PrintNotebook.tsx`), which renders every section of the notebook off screen, so pages folded by Questions only (or not mounted) are exported with their notes and ink, and the on-screen filter is never touched. Copy image still captures the section on screen. Tests: a missing element fails the export; `sectionsPdf` over a question/answer/question/sheet pack takes all four pages in order, with the answer page's note; no sections → "Nothing to export" ✓.
- [x] PS-026 — Fixed. `PrintSection` (now exported) renders `section.data.html` like the editor — `HtmlBackdrop` and `HtmlColumn` — with `.section-content` in normal flow (`relative`), so the section is as tall as the lesson; other sections keep `book-prose` for book chapters. Images inside the lesson are decoded before capture (all `<img>` in the host). Tests: the printed lesson has its text, scoped `<style>`, `<img alt>` and backdrop under a note; a chapter gets `book-prose`; library export of an HTML section captures it with `[data-html-page]` and `[data-html-backdrop]` ✓; Chromium check above ✓.
- [x] PS-027 — Fixed. `textBoxBottom(sectionEl)` (`src/lib/export.ts`) measures every `[data-textbox]` (rendered notes and the one being typed) in layout pixels relative to the section (offsets are unaffected by the editor's CSS zoom). `sectionPng` uses it, with `y + 60` kept as the floor where there's no layout, ignores notes when `omit.notes`, and lets the capture run past the section's own height when a note does (blank space is still cropped). `printOne` grows a printed section's `minHeight` to cover its measured notes. Tests: a 480 px note at y = 100 → capture height 628 (was 208), also in a 300 px section; `omit.notes` → 48 and no text boxes captured; no layout → 208 floor; a printed section grows to 848 px for a 700 px note ✓. Not changed: the editor's own section height still estimates notes at `y + 120` (+ 200); a very long note can overhang the paper on screen, but it now exports whole.
- [x] PS-030 — Fixed. `notebooksPdf` and `sectionsPdf` share `printSections`: one section's children are loaded, it is mounted, its pictures decoded, fonts awaited, captured with `sectionPage` and unmounted before the next, with a yield between sections and progress per section (`n + done / sections`). `sectionPage` releases its bitmap and zeroes the canvas in `finally`. Tests: across notebooks of 10, 0 and 2 sections, pages come in order, at most one `[data-section-id]` is mounted at each capture, progress only rises and ends at 1, and nothing is left mounted ✓. Peak memory in a browser wasn't benchmarked here (no illustrated fixture notebooks in a browser profile); what's alive at capture is now bounded by construction, one section's DOM and pictures.

[Previous step](18-markdown-and-epub-fidelity.md) · [Next step](20-renderer-and-offline-asset-builds.md)
