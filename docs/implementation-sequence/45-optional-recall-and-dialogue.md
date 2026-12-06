# 45 · Optional recall and dialogue

Follow the [sequence instructions](README.md). Read the assigned rows in [features.csv](../../features.csv) by ID before editing.

## Overview & Sequencing

These rows are candidates. Check each decision in features.csv or the user’s explicit instructions. Implement only individually approved items. Record unanswered items as pending and declined items as declined.

Handle each candidate independently according to its recorded decision. Do **not** couple FT-043 and FT-044: either can be approved, deferred, or declined without affecting the other.

If approved, these optional study interactions build on:
- **Step 35** ([35-notebook-recovery-and-practice-layers.md](35-notebook-recovery-and-practice-layers.md)) — separate handwriting layers and translucent comparison views (`FT-037`), which FT-043 reuses for blank-page reconstruction vs. original reveal.
- **Step 26** ([26-cards-and-study-correctness.md](26-cards-and-study-correctness.md)) and **Step 42** ([42-diagnostics-and-spaced-follow-up.md](42-diagnostics-and-spaced-follow-up.md)) — study record (`StudyData`), dialogue phases (`study-file.ts`), and spoken dialogue mode (`useDialogue.ts`), which FT-044 extends with an adversarial "confused AI student" roleplay mode.

Use a verified reference page or solution to evaluate any accepted interaction.

## Existing Foundations & Key Files

- [src/lib/types.ts](../../src/lib/types.ts) — `SectionData`, `StrokeData`, `StudyData`, `StudyPhase`, `HtmlSide`.
- [src/lib/study-file.ts](../../src/lib/study-file.ts) — `STUDY_PHASES` (`survey`, `recite`, `review`), `phaseOf`, `studyFile` (note how `recite` already instructs the AI to act as a "curious, slightly naive student"; FT-044 adds a distinct structured error-spotting dialogue mode).
- [src/lib/study.ts](../../src/lib/study.ts) — `studyContext`, `noteTurn`, `recordQuiet`, `applyUpdate`.
- [src/lib/dialogue.ts](../../src/lib/dialogue.ts) and [src/components/chat/useDialogue.ts](../../src/components/chat/useDialogue.ts) — spoken dialogue control/status (`dialogue-on-`, `dialogue-status-`), VAD utterance capture, sentence streaming, and karaoke subtitles.
- [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx) and [src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx) — chat/dialogue mode toggles and bundle assembly.
- [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) and [src/components/SectionView.tsx](../../src/components/SectionView.tsx) — web section rendering (HTML/PDF/blocks + ink canvas + layer visibility from Step 35).
- [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) and [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — native iPad PencilKit canvas, PDF/block background layers, and layer controls.
- [docs/developer/11-studying.md](../../docs/developer/11-studying.md) and [docs/developer/09-chat-and-voice.md](../../docs/developer/09-chat-and-voice.md).
- [tests/dialogue.test.ts](../../tests/dialogue.test.ts), [tests/study.test.ts](../../tests/study.test.ts).

---

## FT-043 · Blank-page handwritten recall

**Candidate — needs confirmation · Practice** — Environment & input: Annotated reference page and Pencil | Related issues: None listed.

> **Decision gate**: Proceed only if `FT-043` is explicitly approved in [features.csv](../../features.csv) or user instructions. Otherwise mark pending or declined in Handoff and skip code changes.

### User & System Goal
Enable active free-recall practice directly on any annotated reference page: hide the page’s printed content and prior annotations to present a clean blank writing surface, let the learner reconstruct key ideas or diagrams in ink from memory, and then reveal the original page beside or beneath the recall attempt (translucent overlay or split comparison) while preserving the recall attempt durably.

### Codebase Integration Points
- **Practice layers (Step 35 `FT-037`)**: Reuse the stroke layer tagging/visibility mechanism introduced in Step 35 so the recall attempt is stored as a distinct, named layer (e.g., `layerId: "recall-<timestamp>"`) on the same `SectionEntity` rather than mutating or erasing original annotations.
- **Web editor**: [src/components/SectionView.tsx](../../src/components/SectionView.tsx) and [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx) — add a per-section **Blank-page recall** toggle that masks the underlying PDF/HTML/blocks and non-recall ink layers with a clean paper template (`plain` / `dots` / `grid`) while keeping the ink canvas active on the new recall layer.
- **Native iPad editor**: [ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift) and [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift) — mirror the hide-original / reveal-compare state so Apple Pencil Pro writes smoothly onto the recall layer, then toggles original visibility (full or translucent overlay) without losing any PencilKit strokes.
- **Persistence & events**: Save recall strokes via the normal `putEntities` / `AppDatabase.save` path so the attempt syncs and survives cold reopen; log `recall_attempt_revealed` via `logEvent` ([src/lib/store.ts](../../src/lib/store.ts)).

### Architecture, Data Model & Edge Cases
- **Recall session state**:
  - While **Recalling (hidden)**:
    - Original page content (`pdf`, `html`, `blocks`) and all prior ink/textbox/image layers are visually hidden (`opacity: 0` / masked behind the paper template; never deleted from storage).
    - New strokes drawn during recall are tagged with the recall attempt’s `layerId` (reusing Step 35’s layer field on `StrokeData`).
    - A floating non-intrusive bar displays `Blank-page recall active · Reveal original`.
  - On **Reveal original**:
    - Restores the original page and prior annotations while keeping the recall attempt visible in a selectable comparison mode: **Overlay** (recall ink on top with adjustable original opacity, e.g., 45%–100%, or distinct tint) or **Toggle / Side-by-side** so the learner can inspect what they remembered vs. missed.
    - The recall layer remains saved in the section’s layer list and survives sync and cold reopen.
- **Edge cases**:
  - *Cold reopen mid-recall*: If the app/browser reloads while a recall attempt has strokes, never hide the original page permanently on relaunch—default to normal view with the recall layer preserved and selectable in the layer switcher.
  - *Ask AI during recall*: While hidden, `sectionSource` / Ask AI should not leak the hidden original page if the learner asks for a hint; after reveal, both original and recall layer can be compared.
  - *Undo/erase during recall*: Eraser and undo must scope strictly to the active recall layer so erasing a recall line can never tombstone hidden original ink underneath.

### Step-by-Step Implementation Plan
1. **Recall layer helpers (`src/lib/recall-mode.ts`)**:
   - Define helpers to start a recall layer on a section (`createRecallLayer(sectionId)`), toggle hidden/revealed comparison mode, and enforce eraser/lasso scoping to the active recall layer only.
2. **Web UI ([src/components/SectionView.tsx](../../src/components/SectionView.tsx), [src/components/NotebookEditor.tsx](../../src/components/NotebookEditor.tsx))**:
   - Add **Blank-page recall** action in the section header/toolbar.
   - Mask original PDF/HTML/blocks and prior ink layers during recall; on **Reveal original**, show the comparison control (opacity slider / toggle recall vs. original) while retaining all recall strokes.
3. **Native iPad UI ([ios/PadSync/Notebook/SectionView.swift](../../ios/PadSync/Notebook/SectionView.swift), [ios/PadSync/Notebook/NotebookViewController.swift](../../ios/PadSync/Notebook/NotebookViewController.swift))**:
   - Implement the same hide-original / reveal-compare controls on `SectionView`, ensuring PencilKit strokes persist under the recall `layerId` and hidden original ink is immune to eraser hits.
4. **Tests (`tests/recall-mode.test.ts` and native XCTest if iOS modified)**:
   - Test starting recall hides original content without deleting any entities, drawing creates strokes tagged with the recall `layerId`, erasing in recall mode leaves original strokes untouched, and revealing restores the original while retaining the recall attempt across reload.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/recall-mode.test.ts`:
  - Seed an annotated reference page with existing strokes and blocks.
  - Enter blank-page recall → assert original content and prior strokes are hidden in view state but intact in storage.
  - Draw a diagram on the recall layer, trigger **Reveal original** → assert both original content/ink and the recall attempt strokes are present and survive simulated cold reopen.
- **Device / Pencil check**: On iPad (or touch Chromium), hide an annotated diagram page, draw from memory with Pencil, tap **Reveal original**, and verify visual comparison works cleanly and the recall attempt persists after reopening the notebook.

---

## FT-044 · Teach a confused AI student

**Candidate — needs confirmation · Dialogue** — Environment & input: Course problem with a verified solution | Related issues: None listed.

> **Decision gate**: Proceed only if `FT-044` is explicitly approved in [features.csv](../../features.csv) or user instructions. Otherwise mark pending or declined in Handoff and skip code changes.

### User & System Goal
In chat or spoken dialogue mode, let the AI adopt the persona of a confused peer/student who presents an intentionally flawed worked solution to a course problem (grounded in a verified reference solution) and asks the learner to find, explain, and fix the mistake. The AI must hold back the real fix while the learner diagnoses the error, then evaluate the learner’s explanation against the verified reasoning.

### Codebase Integration Points
- **Dialogue & study context**: Extend [src/lib/study-file.ts](../../src/lib/study-file.ts) and [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx) / [src/components/chat/useDialogue.ts](../../src/components/chat/useDialogue.ts) to attach a structured `confused-student.md` (or mode section in `developer/10-studying.md`) when this dialogue mode is active on a problem section that has a verified `SectionData.solution` (or verified reference solution).
- **Verified solution grounding**: Read `SectionData.solution` via `sectionSource(section, true)` ([src/lib/export.ts](../../src/lib/export.ts))—marked strictly hidden from the learner UI—so the bridge/lead model knows *both* the verified solution and the exact injected flaw.
- **Voice / dialogue compatibility**: Works seamlessly in both text chat and spoken dialogue mode ([docs/developer/09-chat-and-voice.md](../../docs/developer/09-chat-and-voice.md)); ensure the confused student’s spoken turns stay concise (2–4 sentences) and never leak internal rubric/JSON blocks into `speakable()` ([src/lib/dialogue.ts](../../src/lib/dialogue.ts)).

### Architecture, Data Model & Edge Cases
- **Structured flaw-injection contract (`src/lib/confused-student.ts`)**:
  - Require a verified solution before enabling the mode (`hasVerifiedSolution(section)` checks non-empty `section.data.solution` or a verified reference solution attachment); if absent, explain clearly that a verified solution is required rather than hallucinating an unverified flaw.
  - Two-stage flow:
    1. **Generate plausible flawed attempt**: Given the problem, verified solution, and any relevant `StudyData.gaps` / common mistakes, produce `{ flawedSolutionMd, injectedErrorStep, trueErrorExplanation, keyReasoningChecks: string[] }`. Only `flawedSolutionMd` is shown/spoken to the learner; `injectedErrorStep`, `trueErrorExplanation`, and `keyReasoningChecks` stay in the private tutor context file (`confused-student-rubric.json`) sent to the bridge on subsequent turns.
    2. **Interactive diagnosis turns**:
       - System instructions require the AI to stay in character as a confused student ("Wait, why can’t I cancel that term?", "Oh, so if I change that sign, what happens to the next line?"), waiting for the learner’s diagnosis without volunteering the answer.
       - Once the learner identifies the flaw and explains the correct reasoning, check their explanation against `keyReasoningChecks` and the verified solution. If their diagnosis is vague or wrong (e.g., blaming a valid step or missing the underlying reason), push back gently in character; once solid, exit character briefly (or celebrate) and confirm the verified reasoning.
- **Edge cases**:
  - *Accidental second error*: Validate in the generation prompt (and optionally via a quick self-check step) that `flawedSolutionMd` contains **one** clear, plausible conceptual/algebraic error rather than garbled nonsense.
  - *Learner blames the wrong step*: The AI must not capitulate to a wrong correction! Grounding every turn in `confused-student-rubric.json` + the verified solution prevents sycophantic agreement with an incorrect learner diagnosis.
  - *Study record accuracy*: Ensure [src/lib/study.ts](../../src/lib/study.ts) (`RECORD_PROMPT`) knows when a transcript is a confused-student roleplay so it does not misattribute the AI’s *intentionally flawed* steps as the learner’s own misconceptions.

### Step-by-Step Implementation Plan
1. **Confused-student controller & prompt builder (`src/lib/confused-student.ts`)**:
   - Implement `hasVerifiedSolution(section)` and Zod schema for `ConfusedStudentSession` (`flawedSolutionMd`, `injectedErrorStep`, `trueErrorExplanation`, `keyReasoningChecks`, `status: "awaiting_diagnosis" | "resolved"`).
   - Implement `buildConfusedStudentContext(session, verifiedSolution)` emitting the per-turn roleplay instructions + hidden rubric file (`confused-student.md`) for `Composer.tsx` / `useDialogue.ts`.
   - Update `RECORD_PROMPT` / transcript header in [src/lib/study.ts](../../src/lib/study.ts) to tag confused-student sessions so study-record extraction only scores the learner’s diagnostic reasoning.
2. **UI integration ([src/components/chat/ChatPanel.tsx](../../src/components/chat/ChatPanel.tsx), [src/components/chat/Composer.tsx](../../src/components/chat/Composer.tsx), [src/components/DialogueControl.tsx](../../src/components/DialogueControl.tsx))**:
   - Add a **Teach confused AI** toggle/launcher on problem sections with a verified solution.
   - Display the AI student’s flawed worked solution card cleanly (rendered with KaTeX/Markdown), wait for the learner’s text or spoken diagnosis, and show a subtle status pill (`Finding the flaw` → `Diagnosis verified`) once confirmed.
3. **Tests (`tests/confused-student.test.ts`)**:
   - Test gating: refuse to launch when no verified solution exists.
   - Test Zod parsing of a generated flawed solution + rubric, asserting `injectedErrorStep` and `trueErrorExplanation` are excluded from the learner-facing prompt/speech text (`speakable()`).
   - Test `buildConfusedStudentContext` includes anti-sycophancy instructions and verified solution, and test study-record tagging so AI flaws are not recorded as learner gaps.

### Acceptance & Verification Plan
- **Automated test**: `npx vitest run tests/confused-student.test.ts tests/dialogue.test.ts tests/study.test.ts`:
  - Assert a problem without a verified solution is blocked with a clear message.
  - Assert a problem with a verified solution produces a learner-facing flawed solution while withholding `injectedErrorStep` / `trueErrorExplanation` from learner display and TTS speech.
  - Assert per-turn context bundles include the verified solution and rubric to check the learner’s diagnosis.
- **Manual / dialogue verification**: Launch **Teach confused AI** on a verified course problem (text or voice dialogue), confirm the AI presents a plausible faulty step and waits, test giving a *wrong* diagnosis (verify the AI doesn’t blindly agree), then give the *correct* diagnosis and verify the AI confirms the reasoning against the verified solution.

---

## Step-Wide Verification Gate

Only run checks for individually approved items (if neither candidate is approved, verify no source files were changed and record statuses in Handoff):
```bash
npm run typecheck
npm run lint
npm test
```
If **FT-043** is approved: run `npx vitest run tests/recall-mode.test.ts` (and `xcodebuild test` if native Swift files were edited).
If **FT-044** is approved: run `npx vitest run tests/confused-student.test.ts tests/dialogue.test.ts tests/study.test.ts`.

## Handoff

- [ ] FT-043 — **Decision: pending** (2026-12-05) — `features.csv` still lists it as "Candidate — needs confirmation" and no approval was given, so nothing was built. Approve it (in `features.csv` or by asking) to have it implemented.
- [ ] FT-044 — **Decision: pending** (2026-12-05) — `features.csv` still lists it as "Candidate — needs confirmation" and no approval was given, so nothing was built. Approve it (in `features.csv` or by asking) to have it implemented.

[Previous step](44-study-exports-and-daily-sessions.md) · [Next step](46-optional-offline-explanations-and-clipping.md)
