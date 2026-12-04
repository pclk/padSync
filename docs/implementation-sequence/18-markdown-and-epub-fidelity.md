# 18 · Markdown and EPUB fidelity

Follow the [sequence instructions](README.md). Read the assigned rows in [project-issues.csv](../../project-issues.csv) by ID before editing.

## Overview & Sequencing

This step fixes four content-fidelity defects across study-page Markdown rendering (`bridge/pages.ts`) and EPUB textbook import (`src/lib/epub.ts`):
1. **PS-006** protects inline code and LaTeX math spans from `*`/`**` emphasis rewriting in `bridge/pages.ts` `inline()`.
2. **PS-015** splits adjacent ordered and unordered Markdown lists into separate `<ol>` and `<ul>` elements in `bridge/pages.ts` `markdown()`.
3. **PS-028** stops discarding `<math>` (MathML) elements during EPUB import, converting supported MathML to KaTeX-renderable LaTeX and emitting a readable fallback + warning for unsupported equations.
4. **PS-029** handles both external and inline SVG illustrations during EPUB import through a safe conversion path with alternative-text preservation and skipped-illustration reporting.

**Sequencing context:** Independent of native iOS steps 14–17; directly improves content quality before Step 19 ([19 · Notebook export fidelity and memory](19-notebook-export-fidelity-and-memory.md)) and Step 21 ([21 · Course scans and extraction](21-course-scans-and-extraction.md), which generates course study pages via `bridge/pages.ts`).

**Cross-cutting invariants:**
- `src/lib/epub.ts` MUST remain DOM-free (pure TypeScript operating on its XML/XHTML token stream) so Vitest runs the exact same parser in Node.
- Never allow raw untrusted SVG (scripts, `on*` handlers, `<foreignObject>`, external URLs) into stored HTML or data URLs; sanitize before rasterization/conversion.
- Preserve exact literal characters inside code spans and math spans in `bridge/pages.ts`, with HTML entities safely escaped.

## Key Files & References

- [bridge/pages.ts](../../bridge/pages.ts) — `esc`, `inline` (lines 100–118), `markdown` (lines 120–161).
- [src/lib/epub.ts](../../src/lib/epub.ts) — `SKIP`, `xhtmlPieces` (lines 111–222), `parseEpub` (lines 229–296), `bookSections` (lines 353–386).
- [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx) — `importBook` caller of `parseEpub` and `encodeImage` (lines 50–58).
- [src/lib/page-images.ts](../../src/lib/page-images.ts) — `encodeImage` / `encodeCover` browser image rasterization/encoding.
- [src/lib/markdown.ts](../../src/lib/markdown.ts) — `tex`, `blockMath` (`$$...$$`, `\[...\]`), `inlineMath` (`$...$`, `\(...\)`) (lines 32–56) showing the exact LaTeX delimiters rendered in notebooks.
- [tests/reading.test.ts](../../tests/reading.test.ts) — existing `parseEpub`, `xhtmlPieces`, and `bookSections` tests.
- [tests/bridge-course-material.test.ts](../../tests/bridge-course-material.test.ts) — existing `bridge/pages.ts` `markdown` and page-rendering tests.
- [tests/bridge-pipeline.test.ts](../../tests/bridge-pipeline.test.ts) — additional `bridge/pages.ts` tests.

## PS-006 · Emphasis processing changes literal math and code

**Medium · Confirmed · Bridge rendering** — Primary: [bridge/pages.ts](../../bridge/pages.ts) (near line 111)

### Problem & Root Cause
In [bridge/pages.ts](../../bridge/pages.ts#L112-L118):
```ts
export function inline(s: string) {
  return esc(s)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>");
}
```
Emphasis regexes run across the entire escaped string **before** inline code spans are extracted and **without** protecting LaTeX math spans (`\(...\)`, `\[...\]`, `$$...$$`, `$...$`). As a result:
- Multiplication inside LaTeX such as `\(a * b * c\)` or `\[x * y * z\]` has `<em>` tags injected into the equation, breaking KaTeX rendering and altering notation.
- Inline code spans such as `` `**literal**` `` or `` `*italic*` `` become `<code><strong>literal</strong></code>` and `<code><em>italic</em></code>`, corrupting programming and Markdown examples.

### Affected Callers & Edge Cases
- **All callers of `inline` in `bridge/pages.ts`**: `markdown()` headings (line 132), table cells (line 142), list items (line 153), and paragraphs (line 158).
- **Precedence & nesting**:
  - Inline code spans (`` `...` ``) must protect everything inside them (including `$`, `\(`, `*`, `**`, `<`, `>`, `&`) and emit `<code>${esc(inner)}</code>`.
  - Math spans (`\(...\)`, `\[...\]`, `$$...$$`, and single-line `$...$` where content does not start/end with whitespace) must protect everything inside them (including `*`, `**`, `` ` ``) and emit `esc(rawMath)` verbatim for KaTeX.
  - Unmatched backticks or lone `$` currency signs (e.g., `"costs $5 and $10"`) must remain normal prose and still allow emphasis outside them.
- **No placeholder collisions**: Prefer scanning/splitting the raw string into a sequence of typed tokens (`{ kind: "prose" | "code" | "math", text: string }`) rather than inserting magic placeholder strings that could collide with user text.
- **Escaping safety**: Every token—prose, code, and math—must pass through `esc(...)` so `<script>` or raw HTML inside code or math can never inject HTML.

### Implementation Plan
1. In [bridge/pages.ts](../../bridge/pages.ts#L112-L118), rewrite `inline(s: string)` to scan `s` left-to-right (single combined regex or scanner) recognizing:
   - Inline code: `` `([^`\n]+)` `` -> `<code>${esc(m[1])}</code>`
   - Display/inline LaTeX: `\\\[[\s\S]+?\\\]`, `\\\([\s\S]+?\\\)`, `\$\$[\s\S]+?\$\$`, and `(?<!\\)\$(?!\s)(?:\\\$|[^$\n])+?(?<!\s)\$` -> `esc(raw)`
   - Prose slices between protected tokens -> `esc(prose)` followed by the `**...**` (`<strong>`) and `*...*` (`<em>`) replacements.
2. Verify `markdown()`'s paragraph joining (`para.join(" ")`, line 158) still works cleanly with multi-word math and code spans.

### Verification & Regression Tests
- Add unit tests in [tests/bridge-course-material.test.ts](../../tests/bridge-course-material.test.ts):
  - `inline("\\(a * b * c\\)")` -> `"\\(a * b * c\\)"` (no `<em>`).
  - `inline("\\[x * y * z\\] and **bold**")` -> `"\\[x * y * z\\] and <strong>bold</strong>"`.
  - `inline("`**literal**` and `*em*` and `<tag>`")` -> `"<code>**literal**</code> and <code>*em*</code> and <code>&lt;tag&gt;</code>"`.
  - `inline("$a * b * c$ with *real italic*")` -> `"$a * b * c$ with <em>real italic</em>"`.
  - Currency prose `inline("costs $5 and *saves* $10")` -> preserves `$5` and `$10` and renders `<em>saves</em>`.
- Run: `npx vitest run tests/bridge-course-material.test.ts`.

---

## PS-015 · Mixed ordered and unordered Markdown lists use the first list style

**Low · Confirmed · Bridge rendering** — Primary: [bridge/pages.ts](../../bridge/pages.ts) (near line 145)

### Problem & Root Cause
In [bridge/pages.ts](../../bridge/pages.ts#L145-L155):
```ts
const item = /^\s*(?:[-*•]|\d+[.)])\s+/;
if (item.test(line)) {
  const ordered = /^\s*\d/.test(line);
  const items: string[] = [];
  for (; i < lines.length && (item.test(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i]))); i++) {
    if (item.test(lines[i])) items.push(lines[i].replace(item, ""));
    else items[items.length - 1] += ` ${lines[i].trim()}`;
  }
  out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
  continue;
}
```
The loop checks `item.test(lines[i])`, which matches **both** ordered (`1. `, `2) `) and unordered (`- `, `* `, `• `) list markers. When an unordered item immediately follows an ordered list (or vice versa), it is absorbed into the first list's `<ol>` or `<ul>` tag.

### Affected Callers & Edge Cases
- **Adjacent mixed lists in both directions**:
  - `1. One\n2. Two\n- Bullet` -> `<ol><li>One</li><li>Two</li></ol><ul><li>Bullet</li></ul>`.
  - `- Bullet A\n- Bullet B\n1. Step 1` -> `<ul><li>Bullet A</li><li>Bullet B</li></ul><ol><li>Step 1</li></ol>`.
- **Continuation lines**: An indented continuation line (`  continued text`) still belongs to the current item, **unless** it starts with the opposite list marker (e.g., `  - sub-bullet` or `  1. sub-step` should not silently merge into the text of the previous item as plain text if it's an indented list item—check `!otherItem.test(lines[i])` on continuation lines).
- **Paragraph terminator**: Line 157 (`!item.test(lines[i])`) should continue checking both ordered and unordered markers so paragraphs still end cleanly before either list type.

### Implementation Plan
1. In [bridge/pages.ts](../../bridge/pages.ts#L145-L157):
   - Define:
     ```ts
     const orderedItem = /^\s*\d+[.)]\s+/;
     const unorderedItem = /^\s*[-*•]\s+/;
     const anyItem = /^\s*(?:[-*•]|\d+[.)])\s+/;
     ```
   - When `anyItem.test(line)` matches, set `const ordered = orderedItem.test(line);`, `const sameItem = ordered ? orderedItem : unorderedItem;`, `const otherItem = ordered ? unorderedItem : orderedItem;`.
   - Loop while `i < lines.length && (sameItem.test(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i]) && !otherItem.test(lines[i])))`.
   - Use `sameItem` when stripping the marker (`lines[i].replace(sameItem, "")`).

### Verification & Regression Tests
- Add tests in [tests/bridge-course-material.test.ts](../../tests/bridge-course-material.test.ts):
  - Ordered followed immediately by unordered (`1. A\n2. B\n- C`) -> `<ol><li>A</li><li>B</li></ol><ul><li>C</li></ul>`.
  - Unordered followed immediately by ordered (`- A\n* B\n1. C\n2) D`) -> `<ul><li>A</li><li>B</li></ul><ol><li>C</li><li>D</li></ol>`.
  - Multi-line wrapped list item followed by opposite list type -> wrapped text stays in its item, opposite marker starts a new list.
- Run: `npx vitest run tests/bridge-course-material.test.ts`.

---

## PS-028 · Import removes MathML equations from textbook prose

**High · Confirmed · EPUB import** — Primary: [src/lib/epub.ts](../../src/lib/epub.ts) (near line 112)

### Problem & Root Cause
In [src/lib/epub.ts](../../src/lib/epub.ts#L112):
```ts
const SKIP = new Set(["head", "script", "style", "title", "noscript", "template", "math"]);
```
`xhtmlPieces` treats `<math>` identically to `<script>` and `<style>`, incrementing `skip` on `<math>` and discarding all tokens until `</math>`. In EPUB 3 textbooks, both inline (`<math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math>`) and display (`<math display="block">...</math>`) equations vanish silently from the saved Markdown blocks, leaving broken prose with no warning.

### Affected Callers & Edge Cases
- **DOM-free requirement**: `src/lib/epub.ts` intentionally avoids DOM APIs so tests run identically in Node and browser. Implement MathML parsing directly on the existing `tokens()` generator (building a tiny lightweight `MathNode` tree while inside `<math>...</math>`).
- **Embedded TeX annotations (highest fidelity)**: Many EPUB 3 publishers wrap Presentation MathML in `<semantics>...<annotation encoding="application/x-tex">E = mc^2</annotation></semantics>` (also `encoding="TeX"` or `"LaTeX"`). Check for TeX `<annotation>` first and prefer it directly!
- **Presentation MathML → LaTeX coverage**: Support the core Presentation MathML elements:
  - Tokens: `<mi>`, `<mn>`, `<mo>`, `<mtext>`, `<ms>`, `<mspace>` (mapping common Unicode operators/Greek/symbols cleanly or preserving Unicode that KaTeX accepts; note `escapeMd` must NOT run on emitted LaTeX!).
  - Grouping: `<mrow>`, `<mstyle>`, `<mpadded>`, `<mphantom>`, `<semantics>` (first child when no TeX annotation).
  - Scripts & fractions: `<msup>` (`{a}^{b}`), `<msub>` (`{a}_{b}`), `<msubsup>` (`{a}_{b}^{c}`), `<mfrac>` (`\frac{a}{b}`), `<msqrt>` (`\sqrt{a}`), `<mroot>` (`\sqrt[b]{a}`).
  - Limits & accents: `<mover>`, `<munder>`, `<munderover>` (handling big operators like `∑`/`∫`/`lim` as `_{}^{}` and accents like `^`/`¯`/`→` as `\hat`/`\overline`/`\vec`, else `\overset`/`\underset`).
  - Fences & matrices: `<mfenced open="(" close=")" separators=",">`, `<mtable>`/`<mtr>`/`<mtd>` (`\begin{matrix}...\end{matrix}`).
- **Inline vs. display delimiters**:
  - Inline `<math>` (no `display="block"`): append `$${latex}$` (single-line; collapse internal newlines to spaces so `inlineMath` in [src/lib/markdown.ts](../../src/lib/markdown.ts#L52) matches it!) into the current paragraph buffer, with proper spacing around adjacent prose.
  - Display `<math display="block">`: `flush()` current paragraph, emit `{ md: `$$\n${latex}\n$$` }`.
- **Unsupported / fallback MathML**: If `<math>` contains unsupported elements (e.g., Content MathML `<apply>`, `<csymbol>`, or malformed arity) without a TeX `<annotation>`:
  - Use `<math alttext="...">` if present, otherwise extract readable plain text from token descendants, emit an escaped readable fallback (e.g., `escapeMd(fallbackText)` or `[equation: ${escapeMd(fallbackText)}]`), and append a warning to `warnings` (e.g., `"Some MathML equations used plain-text fallback."`).
- **Surfacing warnings**: Add `warnings?: string[]` to `Book` ([src/lib/epub.ts](../../src/lib/epub.ts#L16-L22)) and surface them in `importBook` ([src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L50-L58)) via notebook description or `showNotice` / `problems`.

### Implementation Plan
1. In [src/lib/epub.ts](../../src/lib/epub.ts):
   - Remove `"math"` from `SKIP` (line 112).
   - Add a dedicated pure-TS `mathmlToLatex(node: MathNode): { latex: string; fallback?: boolean }` converter (can live in `src/lib/epub.ts` or a new sibling module `src/lib/mathml.ts` imported by `epub.ts`).
   - In `xhtmlPieces(xhtml)`: when encountering `<math ...>` (while `!skip && !hidden`), collect the nested token subtree until the matching `</math>`, determine `display = tok.attrs.display === "block"`, convert via `mathmlToLatex` (falling back to `tok.attrs.alttext` or plain text + pushing a warning when unsupported), and emit either inline `$...$` into `stack[stack.length - 1].buf` or display `$$\n...\n$$` as its own block piece.
   - Return `{ pieces, heading, warnings }` from `xhtmlPieces` and aggregate `warnings` onto `Book` in `parseEpub`.
2. In [src/components/PdfImport.tsx](../../src/components/PdfImport.tsx#L50-L58):
   - If `book.warnings?.length`, include the warnings in the notebook's description or surface a non-blocking import notice so the user knows if any equations fell back.

### Verification & Regression Tests
- Expand [tests/reading.test.ts](../../tests/reading.test.ts):
  - Inline `<math>` (`E = mc²` via `<mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup>`) inside a `<p>` -> verify `xhtmlPieces` retains surrounding prose AND `$E = m{c}^{2}$` (or equivalent valid KaTeX) and `renderMarkdown(...)` renders KaTeX HTML without losing `E`, `m`, `c`, `2`.
  - Display `<math display="block">` with `<mfrac>` and `<msqrt>` -> verify `$$...$$` block is emitted and renders via `renderMarkdown`.
  - `<semantics>` with `<annotation encoding="application/x-tex">\int_0^1 x^2\,dx</annotation>` -> verify exact TeX is preserved.
  - Unsupported Content MathML with `alttext="f(x)"` -> verify readable fallback survives AND `warnings` records the fallback.
- Run: `npx vitest run tests/reading.test.ts`.

---

## PS-029 · SVG illustrations and their alternative text disappear during import

**Medium · Confirmed · EPUB import** — Primary: [src/lib/epub.ts](../../src/lib/epub.ts) (near line 282)

### Problem & Root Cause
Two paths in [src/lib/epub.ts](../../src/lib/epub.ts) silently drop SVG illustrations and their alternative text:
1. **External SVG files (`<img src="diagram.svg" alt="Circuit">` or `<image href="diagram.svg"/>`)**: At line 282, `parseEpub` explicitly resolves `"image/svg+xml"` to `Promise.resolve(null)`. Then line 285 (`if (src) blocks.push(...)`) skips emitting the block entirely—dropping both the diagram and `p.alt` with no warning.
2. **Inline `<svg>` elements (`<svg aria-label="Graph"><title>Graph</title><path .../></svg>`)**: `xhtmlPieces` has no `<svg>` handler. Because `"title"` is in `SKIP` (line 112), `<svg><title>...</title></svg>` is discarded, `aria-label` is ignored, and all vector primitives are ignored. An illustration-only chapter ends up with `blocks.length === 0` and is skipped at line 287 (or causes `parseEpub` to throw `"This EPUB has no readable chapters."`).

### Affected Callers & Edge Cases
- **Security (XSS / SSRF prevention)**: SVGs can contain `<script>`, `on*` event attributes (`onload`, `onclick`), `javascript:` URLs, `<foreignObject>`, or external `<image href="https://...">`. **Never** store raw unsanitized SVG or render it inline in DOM. Before passing SVG bytes to a rasterizer (browser `Image` -> `<canvas>` -> PNG/WebP data URL in `encodeImage`), sanitize the SVG string by stripping `<script>`, `<foreignObject>`, `on*=` attributes, and external `http(s):` / `javascript:` `href`/`xlink:href` references!
- **EPUB cover wrapper `<svg><image href="cover.jpg"/></svg>`**: Many EPUBs wrap a raster cover/illustration inside `<svg viewBox="..."><image xlink:href="cover.jpg"/></svg>`. If an inline `<svg>` contains ONLY an `<image>` referencing a raster file in the zip (and no vector shapes like `<path>`, `<circle>`, `<rect>`, `<line>`, `<polygon>`, `<polyline>`, `<text>`), preserve the existing `<image>` reference path so raster images aren't degraded!
- **Inline `<svg>` alternative text extraction**: Extract alt text from `aria-label`, `<title>` inside `<svg>`, and `<desc>` inside `<svg>` (in priority order, trimming whitespace). Make sure `<title>` inside `<svg>` is NOT swallowed by `SKIP`!
- **Fallback when conversion returns `null`**: When `image(svgBytes, "image/svg+xml", path)` returns `null` (e.g., default Node `ImageResolver` in tests, or browser rasterization failure on a malformed SVG):
  - Emit a readable Markdown fallback block instead of dropping the piece: e.g., `p.alt ? `*[Illustration: ${escapeMd(p.alt)}]*` : "*[Illustration omitted]*"`.
  - Record a warning in `book.warnings` noting skipped/fallback SVG illustrations.
  - This guarantees illustration-only chapters still produce at least one block and survive `if (!blocks.length) continue`.
- **Browser rasterization in `src/lib/page-images.ts`**: Verify `encodeImage(blob)` handles `image/svg+xml` blobs cleanly (converting via `Blob` URL -> `HTMLImageElement` -> `<canvas>` -> PNG/WebP, respecting `viewBox` / intrinsic dimensions, with a sensible default size like `800 × 600` when an SVG omits explicit `width`/`height`!).

### Implementation Plan
1. In [src/lib/epub.ts](../../src/lib/epub.ts):
   - Add a pure-TS `sanitizeSvg(svg: string): string` helper that strips `<script>...</script>`, `<foreignObject>...</foreignObject>`, `on[a-z]+\s*=...` event handlers, and `javascript:` / `https?:` `href`/`xlink:href` attributes.
   - Update `Piece` union to include `{ svg: string; alt: string }` for inline vector SVGs.
   - In `xhtmlPieces(xhtml)`:
     - When encountering `<svg ...>` (while `!skip && !hidden`), capture the raw `<svg>...</svg>` subtree, extract `alt` from `aria-label` / `<title>` / `<desc>`, and check whether it is merely a single-raster `<image href="...">` wrapper. If it's a wrapper, emit `{ image, alt }`; otherwise `flush()` and emit `{ svg: rawSvg, alt }`.
   - In `parseEpub`:
     - For external `image/svg+xml` references (line 282): read bytes from zip, sanitize the UTF-8 SVG text, and pass the sanitized bytes with `"image/svg+xml"` to `image(bytes, "image/svg+xml", path)`.
     - For inline `{ svg, alt }` pieces: sanitize `svg`, encode as UTF-8 `Uint8Array`, and call `image(bytes, "image/svg+xml", `${item.href}#svg-${idx}`)`.
     - Whenever `src` is `null` for an SVG (external or inline), emit a fallback Markdown block (`*[Illustration: ${escapeMd(alt)}]*` or `*[Illustration omitted]*`) and record a warning in `book.warnings`.
2. In [src/lib/page-images.ts](../../src/lib/page-images.ts) (check `encodeImage`):
   - Verify `image/svg+xml` blobs rasterize cleanly to PNG/WebP via canvas (note: `createImageBitmap` does not support `image/svg+xml` in all browsers, so ensure the `HTMLImageElement` fallback path handles SVGs with `viewBox` and no explicit pixel `width`/`height`).

### Verification & Regression Tests
- Expand [tests/reading.test.ts](../../tests/reading.test.ts):
  - **Prose + external labeled SVG** (`<img src="fig.svg" alt="Phase diagram"/>`):
    - With a stub `image` resolver returning `"data:image/png;base64,AAAA"`: verify an `image` block with `src` and `alt: "Phase diagram"` is emitted, and verify `<script>` / `onload` inside `fig.svg` were stripped before reaching the resolver.
    - With the default `null` resolver: verify the fallback Markdown block preserves `"Phase diagram"` and `book.warnings` reports the skipped illustration.
  - **Inline `<svg>` with `<title>` / `aria-label`**: verify `<title>` is extracted as `alt` (not discarded by `SKIP`) and survives both with a resolver and with fallback.
  - **Illustration-only chapter** (chapter containing only an SVG): verify the chapter is NOT dropped and survives with either the converted image block or the alt-text fallback.
  - **Cover-wrapper `<svg><image href="cover.jpg"/></svg>`**: verify it continues resolving `cover.jpg` as a raster image.
- Run: `npx vitest run tests/reading.test.ts tests/page-images.test.ts`.

## Step-Wide Verification Gate

Before marking Step 18 complete, run:
```bash
npm run typecheck
npx vitest run tests/bridge-course-material.test.ts tests/bridge-pipeline.test.ts tests/reading.test.ts tests/page-images.test.ts
npm test
```

## Handoff

Verification run (2026-12-04): `npm run typecheck` ✓; `npx vitest run tests/bridge-course-material.test.ts tests/bridge-pipeline.test.ts tests/reading.test.ts tests/page-images.test.ts` ✓ (83 tests); `npm test` ✓ (140 files, 1,323 tests); `npm run lint` ✓.

- [x] PS-006 — Fixed. `inline()` in `bridge/pages.ts` scans the raw text for code spans and maths (`\[…\]`, `\(…\)`, `$$…$$`, and `$…$` that hugs its content, isn't escaped and isn't followed by a digit, so prices stay prose); those are escaped and kept exactly, and `**`/`*` apply only to the prose between them, which is escaped too. Tests in `tests/bridge-course-material.test.ts`: `\(a * b * c\)`, `\[x * y * z\] and **bold**`, code spans with `**`, `*` and `<tag>`, `$a * b * c$ with *real italic*`, `$$…$$`, `costs $5 and *saves* $10`, `$x$` inside code, an unmatched backtick, and `<script>` all come out as specified ✓.
- [x] PS-015 — Fixed. `markdown()` takes a list's kind from its first marker and continues only with the same kind; an indented line that starts with the other kind's marker isn't folded into the previous item. Tests: `1. A/2. B/- C` → `<ol>…</ol><ul>…</ul>`; `- A/* B/1. C/2) D` → `<ul>…</ul><ol>…</ol>`; a wrapped ordered item followed by an indented bullet; a paragraph still ends before either list ✓.
- [x] PS-028 — Fixed. New `src/lib/mathml.ts` (DOM-free) converts Presentation MathML to one-line LaTeX: tokens with Greek, operators and named functions mapped, `mrow`/`mstyle`/`mpadded`/`mphantom`, scripts, fractions, roots, under/over (limits for big operators, accents), `mmultiscripts`, `mfenced`, `menclose`, tables; a TeX `<annotation>` in `<semantics>` wins (its own `$`/`\(` delimiters stripped). Anything else (Content MathML, wrong arity) gives null, and `mathFallback` uses `alttext`, else the characters. In `src/lib/epub.ts`, `math` left `SKIP`; `xhtmlPieces` reads the `<math>` subtree, puts inline maths into the sentence as `$…$` (not passed through `escapeMd`) and display maths in a `$$\n…\n$$` block, and counts fallbacks (escaped as prose). `parseEpub` adds `Book.warnings`, and `importBook` (`src/components/PdfImport.tsx`) shows them in a notice after the book is saved. Tests in `tests/reading.test.ts`: inline `E = mc²` keeps its sentence and renders through `renderMarkdown` with no `katex-error`; display `\frac{1}{\sqrt{x}}`; the TeX annotation `\int_0^1 x^2\,dx` kept exactly; sums, accents, functions, Greek, fences, matrices, roots and `mtext` convert and render; Content MathML with `alttext="f(x)"` falls back to readable text and the book warns "1 equation couldn't be converted and is shown as plain text." ✓.
- [x] PS-029 — Fixed. `xhtmlPieces` reads an inline `<svg>` as written (tokens now carry their source offsets), with its description from `aria-label`, else `<title>`, else `<desc>` (no longer lost to `SKIP`). An `<svg>` that only frames raster `<image>`s stays those pictures; a drawing becomes a `{ svg, alt }` piece. `parseEpub` passes both inline drawings (path `chapter#svg-n`) and SVG files to the image resolver after `sanitizeSvg` (removes doctype/entities, script, foreignObject, iframe, animation and `set`, `on*` handlers, `javascript:`, `@import`, and every `href` or `url()` that isn't a `#id` or an embedded `data:image/…`; adds the namespaces an inline drawing borrowed from its page). When the resolver gives nothing, an `*Illustration: …*` (or `*Illustration omitted*`) block keeps its place and `Book.warnings` counts it, so a drawing-only chapter survives. (`\[…\]` was the first choice, but it is display maths in the notebook's Markdown.) `encodeImage` (`src/lib/page-images.ts`) draws SVG through an `<img>` (Chrome's `createImageBitmap` can't decode SVG), sized by the new `sizedSvg` (width/height, else viewBox, else 800×600; at least 1,200 px on the long side, at most `MAX_IMAGE_PX`, with a viewBox added so it scales) on white. Tests: an SVG file with alt is converted with its script and `onload` gone, or falls back to its description with a warning; an inline drawing's title, `aria-label` and `desc` priority; a drawing-only chapter kept both ways, with an external `<image>` stripped and a `#id` reference kept; an `<svg>` cover frame still resolves `eyes.png`; the sanitizer on a hostile SVG; `sizedSvg` sizes ✓. In a real browser (Playwright with the cached Chromium build, the bundled `encodeImage`): a viewBox-only 100×50 SVG became a 1,200×600 PNG with black ink at the circle and white paper elsewhere ✓. Not run in WebKit here (the cached WebKit build doesn't match the installed Playwright); the iPad's web view gets checked whenever a book with drawings is next imported there.

[Previous step](17-native-observers-and-handwriting-search.md) · [Next step](19-notebook-export-fidelity-and-memory.md)
