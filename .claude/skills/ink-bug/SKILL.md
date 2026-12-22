---
name: ink-bug
description: Fix padSync handwriting/ink bugs test-first — strokes that bounce, hop, blink, shift, enlarge, flicker on zoom, go missing, erase late, or lasso moves that don't show, on the iPad (native PencilKit) or the web ink engine. Reproduce with a Pencil fixture or a native stability scenario before touching code, check web and native together, and rerun the regression ledger so old ink bugs don't come back. Use for any report about writing, strokes, the eraser, the lasso, zoom flicker, smoothing or Pencil feel, and whenever the user pastes a pencil recording JSON.
---

# Ink bugs, test first

The user has seen the same ink bugs come back after "fixed" (section-grow hops and blinks, strokes shifting bottom-right, zoom flicker). So: **reproduce first, fix second, then rerun the ledger.**

```bash
I=.claude/skills/ink-bug/scripts/ink-repro.mjs
node $I new section-hop --symptom "strokes hop when the section grows" --template section-grow   # fixture + failing test + ledger row
node $I new lasso-lag --from ~/Downloads/pencil-recording-….json --symptom "…"                  # from the user's Pencil lab recording
node $I web section-hop                        # replay through the real ink engine (vitest)
node $I native section-hop --scenario section-grow   # native app in a simulator, canvas watched for hops/shifts/blinks
node $I both section-hop                       # both; flags when web and native disagree
node $I ledger [--native]                      # every past regression + all Pencil baselines
```

## Steps

1. **Classify.** Which device (iPad native app, Mac web, or both)? Which moment: while writing, at lift, during zoom or scroll, when the section grows, after lasso or erase? Ask the user for a Pencil lab recording if the bug is about stroke shape or feel: Settings → Troubleshooting → Pencil lab → Record → Save file.
2. **`new`** makes the fixture (from the recording, or a template close to the symptom), `tests/ink-regressions/<slug>.test.ts` with an assertion that fails on purpose, and a row in `tests/fixtures/pencil/REGRESSIONS.md`. Replace the failing assertion with one that **shows the bug**, and run `web` to see it fail for the right reason.
3. **Native:** run `native --scenario` with the closest scenario (`write`, `section-grow`, `lasso-move`, `erase`, `open` for ink missing when a page opens, or `fixture` to draw the recording's strokes). It polls the section's rendered strokes about every 40 ms and reports:
   - `jump` / `shift`: a stroke that wasn't moved changed its bounds.
   - `blink`: a stroke vanished and came back.
   - the Mac failing to converge.

   It saves frames plus `frames.html` and `snapshots.json` under `outDir`. **Look at the frames** (Read the PNGs) before and after the fix.
4. Fix the code. Rerun `both`. If web and native disagree, the bug or the fix only covers one renderer: check the other (`src/ink/` for the web, `ios/PadSync/Notebook/` for native).
5. `npm run test:pencil`. If a baseline changes, read the printed differences (for example `strokes[3].processed.endGap: 0 → 1.8`). Accept them with `PENCIL_UPDATE_BASELINES=1 npm run test:pencil` only when they're the intended improvement, and say why in the commit.
6. `ledger`. Nothing that was fixed may regress. Fill in your row's cause and fix commit, set its status to `fixed`, and commit the fixture, test and ledger with the fix.
7. Then the `verify` skill (`dev:ink`, plus `native-near-miss` for eraser work).

## Limits worth knowing

- PencilKit's tile races (`blank-tiles`) don't happen in the unit-test host, however often you try; they do in the harness app. Check that a test fails on the old code before trusting it.
- `drawStroke` in the native harness sets the canvas drawing directly. It exercises saving, re-layout, rendering and sync, but not PencilKit's live touch path. Bugs that only happen *during* a real Pencil stroke need a recording from the device, plus `-recordPencilOutcome` (see "Pencil fixtures, latency and profiling" in `docs/developer/12-testing-and-operations.md`), or the user's eyes. Say so instead of claiming a fix you couldn't observe.
- Touch-to-ink latency can't be measured in software. It needs the 240 fps camera procedure (`scripts/pencil-latency.mjs`).
- On a physical iPad, use the `ship` skill to install. Then ask the user to try the exact gesture that failed, and say which gesture.
