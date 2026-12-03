# Studying with the AI: the study record

How the dialogues of the study flow (plan `anki-card-studio/docs/STUDY-PIPELINE-PLAN.md` §7–§8) are
kept. Code: `src/lib/study.ts`, `src/components/StudyPanel.tsx`; the dialogues themselves are the
chat and dialogue mode (`src/components/chat/`).

## The phases

Each section of a course's generated pages is studied in one phase, from the page it's on:

| Page | Phase | The AI is |
| --- | --- | --- |
| Week's **Overview** | Survey & Question | a guide: asks what you think a figure shows and what you'd want to know, and doesn't answer the material yet |
| Week's **Reference**, a concept's section | Read & Recite | a naive student: you explain, it asks "why?", catches jargon and gaps, and points to the quote or clip that answers, never explaining itself |
| The Reference's last section, **Consolidation & Review** (`review-wNN`) | Consolidation & Review | an examiner and peer: the one idea of the week, how the concepts connect, which preview questions you can now do |

Every chat or dialogue turn about one such section (the chat's *This section*, or the section
dialogue mode follows) sends `study.md` with it: the phase's way of talking, what you understood
last time, your open questions and gaps, misconceptions you've corrected, and whether new
material arrived since. The bridge needs no change for this; it's one more context file.

## The record

One `study` row per course concept (`notebookId` = the course folder, id
`study-<course>-<concept>`), synced like everything else:

- **questions**: what you asked in the Survey (or added by hand), open until answered in a dialogue
  or ticked off;
- **gaps**: what you couldn't explain, left out, or got wrong (a **misconception**), open until
  you explain it correctly;
- **satisfied**: yours (the box in the Study tab, your call) and the AI's judgement beside it (key
  ideas named, no open misconception, one problem attempted). Moving on with gaps open is fine: they
  stay recorded and raise the concept's priority;
- **summary**: what you understand now, written for the next conversation; **interpretation**: the
  explanation that clicked; **links**: concepts you kept relating it to;
- the conversations it came from (thread, phase, turns), and **reopened** when new material arrives.

Nothing is deleted: answered questions and resolved gaps are closed, and can be reopened.

## How it's recorded

The device that sent the turns (the Mac, in dialogue mode) keeps each finished turn about a
concept section. Once that conversation has been quiet for 90 seconds (or the page is left), it
sends the new turns to the Mac as a short `ask` job (`notebookId` = `study:<course>`, so it never
shows among the section's questions): `transcript.md`, the concept's page text and the record's
open items. The AI writes `out/study.json` with only what changed (new questions and gaps, the ids
of ones answered or resolved, its satisfied verdict, the summary). padSync applies that in code,
skipping repeats; a reading is never applied twice. Judgements come from what you said, not the AI.

**From the iPad app.** A prompt sent from the app about a concept section carries the same
`study.md`: the app builds it from its own store with `studyFile` (`src/lib/study-file.ts`, through
the bundled renderer's `padsyncStudy`). The app keeps no record itself; the Mac whose chat the app
pinged (`chatping-`, src/lib/chat-handoff.ts) keeps the app's finished turns in that chat as if it
had sent them, so they are recorded on the Mac.

## Where it shows

- **Study** tab in the side panel: the concept on screen: phase, *I'm satisfied*, your questions
  (add one, tick one off), open gaps, what's answered, where you are.
- **Priority** (Sources → By priority): mastery blends your cards' recall (60%) with the
  dialogues' verdict (40%: satisfied by you and the AI, reviewed, minus open gaps); the open count
  shows beside each concept.
- **Cards**: the cards chat gets `study.md` (misconceptions, gaps, questions per concept) for a
  notebook in a course: *Make cards from my gaps and misconceptions*.
- **Office-hours list** (Sources → Study pages): the open questions and gaps per concept, with where
  you are, as Markdown.
- **Links**: concepts your dialogues keep relating are suggested under the concept tree (Sources →
  Study pages → concepts). **Link** adds them as related: the pages then show *Related* on both
  concepts, and the week's review lists them under *It builds on*. **Not related** stops the
  suggestion.
- **New material**: when processing adds material to a concept you'd already recited, its record
  is marked reopened; the next recite dialogue starts with a short catch-up instead of a redo.

## Not yet

- Ink snapshots in the record: the AI doesn't read the ink (by decision).
- The record on the iPad and iPhone natively: it syncs, and the web screens show it.
