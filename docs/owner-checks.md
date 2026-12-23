# Checks waiting for the owner

What the finished plans left for a person: a real device, a real account or a live model. Collected
on 23 December 2026 when those plans were removed
([where to find them](developer/13-history.md)). Some may already be covered by everyday use. Delete a line once it's done, and
turn a repeatable failure into a test. Add new ones here when a change needs a check no script can do.

## iPad, with the Pencil

- Pencil and palm on a page with printed content, and the native harness's by-hand list: lock and
  unlock, Airplane Mode and a network switch while writing
  ([steps](../scripts/two-device/README.md#on-a-physical-ipad-cant-be-simulated)).
- Opening a notebook is instant, the side panel, and Cards as the display for the iPhone remote.
- "Open in padSync" from Files.
- GitHub sign-in through the system sheet.
- Submit a real exam paper and let the Mac mark it.

## iPhone

- Card gestures and haptics.
- The Review widget, the share sheet and the reminder's actions on the Lock Screen.
- The remote icon when a display is nearby.
- Capture with the real camera and microphone: the document scan, the level meter, Quick captures,
  and denying then allowing each permission.

## Either device

- VoiceOver on a real card review, and the rest of the
  [accessibility checklist](accessibility-review-checklist.md).
- Reinstall after the 7-day signature expires, with no data lost.

## Mac and browser, with the real bridge

- A prompt sent from the iPad shows "From your iPad" in the Mac's chat.
- Export a long notebook to PDF and cancel it midway.
- Copy image on a dense PDF page in the web editor.
- Sign in from a fresh browser and watch the sync badge fill.

## Course pages, with a live model

Run these with `scripts/pipeline-eval.ts`
([Checking quality](developer/10-courses-and-pipeline.md)).

- Record a baseline of one real week, such as MA1521 week 5, to compare later prompts against.
- Score 20 concepts by hand on the [rubric](../tests/fixtures/corpus/RUBRIC.md), then run `calibrate`.
  Until it says the judge is trusted, read `judge` scores as hints.
- Approve the reference corpus (`approval` in `tests/fixtures/corpus/manifest.json` is still pending).
- Write [reference concept trees](../tests/fixtures/trees/README.md) for two or three courses and run
  `tree-eval`.
- Time a course from **Process** to its first usable page.
- Read a *For you* block, and a section rewritten from *Pages to improve*, on a course you study.

## Not built

- Exam marks appearing question by question. The bridge marks the whole paper in one call and sends
  the grades together, so this needs a bridge change first.
