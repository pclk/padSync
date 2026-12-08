# Accessibility and study workflow review (FT-013)

The automated part runs with `node scripts/two-device/a11y-workflow.mjs` (accessible names, keyboard
tool switching and tab order, dialog focus, on the Mac), `NativeAccessibilityTests` (every
control the native editor shows is named) and `AccessibilityUITests` (Xcode's accessibility audit
of every main native screen on the iPad and the iPhone: labels, hit areas, contrast, clipping and
Dynamic Type; what it reports without failing, and why, is in the test). This is the human part: a person does the study loop
with each input method and records what happened. Repeatable failures become fixtures or tests
(note which file in the last column), tagged with the device and input method.

## The four tasks

1. **Import a lesson**: from the Library, import `public/samples/cs1231s-week05.html` (or a PDF).
2. **Write and erase**: open it, write a line beside the lesson, erase part of it, undo.
3. **Ask AI about a passage**: select a passage (lasso) or a section, ask a question from the
   prompts or the chat, read the reply.
4. **Review cards**: open Cards, reveal an answer, grade it, undo, switch to Browse and back.

## Input methods

| Method | Device | How |
| --- | --- | --- |
| voiceover | iPad (native app) and Mac (Safari) | Settings → Accessibility → VoiceOver; Mac: ⌘F5 |
| keyboard | Mac (and iPad with a keyboard) | Tab / Shift-Tab, Enter, Space, Escape, the tool shortcuts (P, H, E, L, T) |
| pencil | iPad | Apple Pencil for writing; check the writing feel |
| phone-remote | iPhone + Mac | Cards on the iPhone driving the Mac's review (`scripts/two-device/cards-phone.mjs` covers the mechanics) |
| voiceover (iPhone) | iPhone (native app) | Review a card with VoiceOver: the card reads its question, "Answer shown" after a double-tap, maths in words, and the Actions rotor lists every grade |
| large text | iPad and iPhone (native app) | Settings → Accessibility → Display & Text Size → Larger Text at the largest size: Library, Cards and Settings wrap rather than clip; printed pages keep their layout (by design, so ink stays put) |

## Record per task and method

```json
{
  "task": "write-and-erase",
  "device": "iPad Pro 13-inch (M4), iPadOS 26.6.2",
  "inputMethod": "voiceover",
  "completed": true,
  "focusOrderOk": true,
  "spokenLabelsIssues": ["the tool circle reads 'button' before its name"],
  "blockers": [],
  "readabilityVerdict": "pass",
  "writingFeelVerdict": "n/a",
  "fixture": "ios/PadSyncTests/NativeAccessibilityTests.swift (added check)"
}
```

Paste each record into the step 32 handoff. `readabilityVerdict` and `writingFeelVerdict` are
`pass`, `fail` with a note, or `n/a`.

## Voice retell (FT-009)

On the iPad (native) and the Mac (browser), open a book with reading mode on, pick **Retell** from
the prompts and read this passage aloud:

> The mitochondrion is the site of aerobic respiration. Glucose is broken down in a series of
> steps, releasing energy that the cell stores as ATP. Without oxygen, the cell falls back on
> fermentation, which yields far less energy.

Check: the first time, the microphone prompt appears; denying it shows a message saying how to turn
it on, and allowing it then records. Play the sent attachment back (the chat shows it): no
clipping, silence or truncation. The turn carries the current section and nothing past where you
have read. Compare the transcript with the passage and record `pass`/`fail` with notes, the device,
and the microphone used. During a recording, start a call (or Siri) once: the recording stops with a
message and nothing is sent.
