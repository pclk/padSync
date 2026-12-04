# padSync HTML pages

A padSync HTML page is a generated study page (figures, SVG, maths, quoted sources) shown on the
left of each section, with the normal drawing pad on the right. It is how the study pipeline's
weekly **Overview** and **Reference** documents reach padSync (plan:
`anki-card-studio/docs/STUDY-PIPELINE-PLAN.md`). Code: `src/lib/html-page.ts`.

```
┌──────────── one padSync section ─────────────┐
│ the page's <section data-concept="C5.1">     │ pad: write & draw │
│ (read-only HTML, scoped CSS, KaTeX, SVG)     │                   │
└──────────────────────────────────────────────┴───────────────────┘
```

## Importing

Drop the `.html` file on the library's import box (or *Choose files*). Each top-level
`<section data-concept="…">` becomes one padSync section; a page without any becomes one section.
Try `public/samples/cs1231s-week05.html`.

## The format

```html
<!doctype html>
<html>
<head>
  <title>CS1231S · Week 5 Reference</title>            <!-- the notebook's name -->
  <meta name="padsync-doc" content="cs1231s/w05/reference">
  <meta name="padsync-width" content="0.5">            <!-- the page's share of the width, 0.3–0.8 -->
  <style>/* any CSS; see "CSS" below */</style>
</head>
<body>
  <section data-concept="C5.1" data-title="Equivalence relations">
    <h2>Equivalence relations</h2>
    <p>Let <span data-math>R \subseteq A \times A</span> …</p>
    <div data-math="display">\forall x \in A,\; xRx</div>
    <svg viewBox="0 0 420 220">…</svg>
  </section>
  <section data-concept="C5.2">…</section>
</body>
</html>
```

| Part | Meaning |
| --- | --- |
| `data-concept` | The concept id from the course's concept tree. **Stable**: a regenerated page finds each section's ink again by it, so never reuse or renumber ids. One section per concept. |
| `data-title` | The section's name in padSync (else its first `h1`–`h3`). |
| `data-math` | LaTeX, rendered with KaTeX: inline on a `span`, display on a `div` or with `data-math="display"`. `\( … \)` and `\[ … \]` in text work too; `$` does not (it's too common in prose). |
| `data-source` | On any element taken from a course source (a quote, a figure): that source's id. Removing the source removes these elements first (docs/sources.md). |
| `data-frame` | Scaffolding (headings, labels): doesn't count as content when a removed source empties a section. |
| `meta padsync-doc` | The page's identity: the pipeline renders a page with the same id into the same notebook again, matching sections by `data-concept` (docs/pipeline.md). |
| `meta padsync-width` | How much of the section the page takes (default 0.5). |

### What is allowed

- Any HTML, inline SVG and MathML. Pictures as `https:` URLs or inline `data:image/…`, so the file
  is self-contained.
- **No scripts.** The page is rendered inline, not in an iframe, so the lasso's *Copy image*,
  exports and the iPad app's renderer capture it like any other content; scripts, iframes, forms,
  event handlers and `javascript:` links are removed (DOMPurify), on import and again on every
  render. Interactivity is what HTML and CSS do alone.
- Relative URLs are dropped (they would reach padSync's own server).

### CSS

All `<style>` elements are combined and scoped to the page column with `@scope (.html-page)`, so a
page can't restyle padSync. `html`, `body` and `:root` selectors mean the page column, so CSS
variables on `:root` work. `@font-face`, `@keyframes`, `@property` and `@counter-style` stay
global; `@import` is dropped; `url()` only takes `data:` and `https:`. padSync's defaults
(`globals.css`, `.html-page`) have zero specificity, so the page's rules always win. Pages are
light-themed: the page side is white, like the paper.

## Using a page

- **Write and draw** on the pad. Writing over the page side works too.
- **Lasso → pad**: pick the lasso tool twice for the rectangle lasso, draw around part of the page,
  then *Copy image*. The picture goes on the pad beside the page, level with what you took, and stays
  selected so you can move or resize it before annotating. (It is also on the clipboard.)
- **Ask AI**: the page's text (with maths as LaTeX) is part of what the chat sends for a section.

## Not yet

- Clickable widgets beyond disclosures: on the web a finger or mouse tap on a `<summary>` (a solution, a
  recall answer) or a **Work on it on its sheet** link reaches the page (`src/lib/page-taps.ts`); other
  controls still sit under the ink surface. The iPad app's snapshots take no taps.
- The iPad app shows the page as a still snapshot (`ios/renderer`, `BlockRenderer.swift`); its lasso
  *Copy image* → pad needs the same beside-the-page placement natively.
