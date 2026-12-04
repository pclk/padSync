# Reference corpus (FT-012)

Representative course and book material, each paired with what must survive conversion: page
order, and per page its text, maths, pictures, citations and notes. `manifest.json` lists them
(validated by `tests/helpers/corpus.ts`); clean fixtures must come through whole, degraded ones
(`"degraded": true`) must be reported exactly as `expectedMissing` says. The conversion preview
(FT-016, `src/lib/fidelity.ts`) is tested on the same degraded fixtures.

| Fixture | Through | Covers |
|---|---|---|
| `epub-clean/`, `epub-degraded/` (unzipped; zipped at test time) | `parseEpub` | MathML (PS-028), SVG pictures (PS-029), citations |
| `lesson-clean.html`, `lesson-degraded.html` | `parseHtmlPage`, `renderHtmlBody` | data-math and `\( \)` maths, pictures, removed frames, `data-source` citations |
| `deck.json` (built into a .pptx) | `bridge/extract.py` | slides in the deck's order, an orphaned slide (PS-037) |
| `study-page.md` | `bridge/pages.ts` `markdown()` | maths and code kept literal (PS-006), citations |
| `notebook-clean.json`, `notebook-degraded.json` | `exportReport`, `PrintNotebook` + `buildPdf` | folded pages (PS-025), HTML pages (PS-026), a 20-line note (PS-027), handwriting |
| `generated-study.json` | `renderMarkdown` | generated explanations and cards: citations, maths; judged with `RUBRIC.md` |

Run:

- `npx vitest run tests/corpus-fidelity.test.ts tests/corpus-export.test.ts` — the deterministic checks (part of `npm test`).
- `node scripts/corpus-check.mjs [--out dir]` — those, then every page drawn in Chromium (maths, pictures, notes past the edge or cut short, empty pages), screenshotted and built into a PDF by the export's `buildPdf`, read back for page count and order; plus `rubric.md` to fill in.
