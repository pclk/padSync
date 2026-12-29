# Ink regressions

Every ink bug that reached the user, so a later fix can't bring it back. Each row names the fixture
(and `tests/ink-regressions/<slug>.test.ts` when there is one) that reproduces it. Rows are added
by `node .claude/skills/ink-bug/scripts/ink-repro.mjs new <slug>`, and
`ink-repro.mjs ledger [--native]` reruns them all, plus every Pencil fixture against its baseline
and, with `--native`, the native stability scenarios (no stroke hops, shifts or blinks while
writing, while a section grows, after a lasso move or an erase).

Status: `open` (reproduced, not fixed), `fixed` (its test passes), `no test` (from before this
ledger: fixed, but nothing automated guards it yet; add a test when that code is touched next).

| slug | symptom | platform | fixture | cause | fix | status |
| --- | --- | --- | --- | --- | --- | --- |
| stray-dots | quick flicks and resting tips leave dots; blobs at stroke ends | web | `ipad-handwriting-2026-11-18.pencil.json` | no stray-dot filter, lift-off tails kept | 049f0f0f, 09b8331e, 7fbb89a6 | fixed |
| cut-letters | parts of letters cut off | web | `ipad-math-2026-11-18.pencil.json` | ink-removing clean-up on by default | 6f106f90 | fixed |
| placeholder-pressure | stroke starts drawn thin/thick from Safari's placeholder pressure | web | `gesture-pressure.pencil.json` | first sample's pressure used | 524970bf | fixed |
| zoom-flicker | PDF pages and ink flash black/blank while zooming and resizing | web | (none) | tiles redrawn one by one at the new zoom | e7beabd9, e989d207, 6f819b18 | no test |
| notebook-jumping | the iPad's view teleports back and forth while writing near the bottom, scrolling or zooming | native | (none) | follow/scroll restore fighting the local scroll | 32e6ef7a | no test |
| section-grow-hop | strokes hop up and down, blink, change thickness when the section grows under the Pencil | both | (none; native scenario `section-grow`) | re-layout of the section re-rendered existing ink | (Nov 28, hybrid app) | no test |
| hover-shift | every stroke enlarges and shifts bottom-right on Pencil hover until the notebook reopens | web (hybrid) | (none) | stale transform on the canvas after a resize | (Nov 28, hybrid app) | no test |
| eraser-after-lift | erases reach the Mac only after the Pencil lifts | native | `gesture-eraser-hit.pencil.json` | erases saved at the lift | 366b0f42, 6fef858a | no test |
| eraser-near-miss | a stroke the eraser grazed vanishes on other devices but stays on the iPad | native | `gesture-eraser-near-miss.pencil.json` | provisional erase not restored when PencilKit kept the stroke | 912c2cb6 (PS-052, FT-005) | fixed |
| lasso-move-invisible | a lasso move isn't visible until leaving and reopening the notebook | native | (none; native scenario `lasso-move`) | moved strokes not redrawn in place | (Dec 7) | no test |
| missed-strokes | the iPad sometimes drops strokes | native | (none) | (see Dec 7 thread) | (Dec 7) | no test |
| blank-tiles | a block of handwriting is blank after a notebook opens, until it's zoomed or reopened | native | (none; native scenario `open`) | PencilKit loses tiles when canvases build at once or change while building; the page sized its canvas before its ink was read | ink first, one canvas at a time (`TileTurns`), lost tiles mended (2026-12-22) | fixed |
| late-letters | the Pencil moves on and a whole word appears at once | native | `InkConvergenceTests` (busy writer and page query plans) | SQLite saves waited on library-wide reads and the page reloaded its own writes | ordered background inserts, indexed page reads and local clock tracking (2026-12-25) | fixed |
| question-preview | opening Hint or Answer splits a calculation and closing it hides new working | both | `question-preview.test.ts`, `mac-artifacts.mjs` | reading a reply inserted a synced fold into the writing surface | preview over the question column, expand explicitly for annotations (2026-12-30) | fixed |
