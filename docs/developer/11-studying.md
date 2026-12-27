# Studying

The study record tracks open questions and misconceptions across sessions.
Flashcards schedule review, and recorded mistakes can become practice questions.

## The study method behind the pages

The page determines the dialogue phase for each section.

| Page | Phase | AI behaviour |
| --- | --- | --- |
| Weekly **Overview** | Survey and Question | Ask what a figure shows and what the student wants to learn. Defer instruction. |
| Concept on the **Lesson** | Read and Recite | Check unfamiliar concepts and weak prerequisites. Explain one missing step from the page when needed or requested. Ask the student to explain it back and clarify jargon or guesses. |
| **Consolidation and Review** (`review-wNN`) | Consolidation and Review | Ask for the week's central idea, links between concepts and answers to earlier preview questions. |
| Problem set, diagnostic, practice or follow-up | Problem Coaching | Ask for the next move, check one or two steps at a time and offer a prompt if needed. Reveal the remaining solution only on request. |

The model uses **Concept Context** to decide how much help to give.
There is no fixed turn count or manual mode switch.

A problem page's concept comes from its practice metadata, its follow-up check or a concept-id tag
(`conceptOf` in `src/lib/study-file.ts`).

A question scoped to a course concept can include `study.md` in the [[bundle]].
It describes the current phase, what you understood last time, open questions
and gaps, corrected misconceptions and any new material. Selecting no context
or working outside a course does not identify a concept.

`study.md` opens with a read-only **Concept Context** (`src/lib/concept-context.ts`, re-exported by
`src/lib/priority.ts` as `getConceptContextSummary`): the concept's mastery (its cards' recall blended
with the dialogues' verdict, as the concept priority blends them) labelled *cold* (unknown), *low* (under 0.65)
or *solid*, its **weak prerequisites** (its parent and related concepts taught in an earlier week whose
mastery is unknown or low, or that have open gaps) and how many gaps are open. Nothing new is stored:
it's worked out from the study records and cards on hand each turn; the iPad builds the same block
(`PadModel/ConceptContext.swift`, card recall in `Priority.swift`).

## The study record

`src/lib/study.ts`, `src/components/StudyPanel.tsx`. There is one `study` [[entity]] per course
concept (`study-<course>-<concept>`, truncated to 100 characters). It syncs these fields across devices.

- **codePractice** keeps the open question, draft answers and passed steps for the current
  coding exercise. The exercise ID prevents an old draft from filling a changed question.
- **questions**: what you asked in the Survey (or added by hand), open until answered in a dialogue
  or ticked off;
- **gaps**: what you couldn't explain, left out, or got wrong (a **misconception**), open until you
  explain it correctly;
- **satisfied**: your own judgement (the box in the Study tab, your call) and the AI's beside it
  (key ideas named, no open misconception, one problem attempted). Moving on with gaps open is fine:
  they stay recorded and raise the concept's priority;
- **summary** (what you understand now, written for the next conversation), **interpretation** (the
  explanation that clicked), and **links** (concepts you kept relating it to);
- the conversations it came from (thread, phase, turns), and **reopened** when new material arrives.

Nothing is deleted: answered questions and resolved gaps are closed and can be reopened. A gap keeps
one entry for good. When the reading names a closed one again, in the same words or by its id
(`recurred`; `record.json` lists the latest closed gaps), that entry opens again and its waiting check
is dismissed, instead of a second entry beside it (`noteGap` in `src/lib/study-file.ts`).

### How it's recorded

![After 90 quiet seconds or when the tab is hidden, the browser submits finished turns by concept and applies each study result once.](figures/study-collector.svg)

While chat is open, `startStudyRecorder` checks for finished turns by concept
immediately and every 20 seconds. It waits for 90 seconds of quiet unless the
page becomes hidden. A separate `ask` job (`notebookId` = `study:<course>`)
sends the Mac `transcript.md` (last 60,000 characters), `section.md` (first
30,000 characters of page text) and `record.json`.

`out/study.json` contains changes only. Apply new questions and gaps, resolved
or answered ids, the satisfaction verdict and revised summary once per reading.
Base the verdict on the student's explanation. Heavy hedging, hand-waving or
needing a prompt to justify the key step rules out “satisfied”.

On iPad, `padsyncStudy` in `PadModel/AskBundle.swift` builds equivalent
context. A browser can adopt an iPad turn via the chat hand-off.

### Where the record shows

- **Your questions** fills an Overview slot from the current record in the web
  reader (`src/lib/your-questions.ts`). Open questions come first. The list
  opens over the page so a later question cannot displace existing handwriting.
- **For you** at the end of a Lesson section lists what was open when the Mac wrote it. In the browser
  and the Mac app, what you've settled since is struck through at once, without moving a line
  (`markSettled` in `src/lib/your-questions.ts`). The iPad app's drawn page changes only when the Mac
  writes the block again.
- **The Study tab** in the side panel: the concept on screen, its phase, *I'm satisfied*, your
  questions (add, tick off), open gaps, what's answered. **Practise** beside a gap opens a problem
  written for it that you haven't tried, or asks the Mac for one.
- **Priority** (Sources → By priority): mastery uses 60% card recall and 40% dialogue
  evidence when both exist, otherwise the available score.
- **Flashcards**: the cards chat gets `study.md` for a notebook in a course, so *make cards from my
  gaps and misconceptions* works. Concept cards are also told your other cards on the week's concepts
  and the ones you excluded, and a new card with the same question as one of them is dropped.
- **Office-hours list** (Sources → Study pages): open questions and gaps per concept as Markdown, to
  take to a tutor.
- **Links**: concepts your dialogues keep relating are suggested under the concept tree; **Link**
  adds them as related (the pages then show *Related*, and the week's review lists them under
  *It builds on*), **Not related** stops the suggestion.
- **New material**: when processing adds material to a concept you'd already recited, its record is
  marked reopened, and the next dialogue starts with a short catch-up instead of a redo.

## Flashcards

`src/lib/cards.ts` uses the `ts-fsrs` scheduler with **[[FSRS|fsrs]]**-7 weights,
configurable target recall (default 90%) and `enableFuzz: false` for reproducible
review dates. The browser UI lives in `src/components/cards/`.

### Cards and their schedules

![One card says a triangle has three sides. Hiding triangle and hiding three make two prompts, each with its own review schedule.](figures/cloze.svg)

| Field | Meaning |
| --- | --- |
| `type` | `basic` (the front asks, the back answers) or `cloze`. |
| `front` | Markdown with LaTeX, inline SVG allowed. On a [[cloze]] card, the text with deletions `{{c1::answer}}` or `{{c1::answer::hint}}`; each number is asked separately, with the others shown. |
| `back` | The answer; on a cloze card, optional extra shown with the answer. |
| `source` | `{ quote, cite }`: the passage the card is based on, quoted exactly, shown with the answer. |
| `concept`, `tags` | Optional; `concept` is the concept id from the course's tree. |
| `status` | `pending`, `approved` or `excluded` (see the approval queue). |
| `suspended` | Kept, never asked. |

`notebookId` identifies the notebook and `parentId` the optional source page.
Each prompt's `cardstate` row uses `<cardId>:<n>` (`n` = 0 for basic cards,
otherwise the cloze number). It stores due, first and last answer times and
remaining FSRS state. Editing content and grading update separate rows.

### Reviewing

![With 18 of 20 new prompts answered today, two slots remain. Due prompts come first, then the oldest two eligible new prompts across decks.](figures/queue-order.svg)

- **Queue.** Show due prompts (most overdue first), then new prompts
  in creation order. Count first answers across decks since local midnight
  (default 20 per day). Skip pending, excluded and suspended cards. Treat
  cards predating approval status as approved. Suspending a card after
  its first answer still uses a slot for that day. The Cards badge
  and phone reminders use the same daily allowance as Review.
- **The prompt on screen stays.** It keeps its place until it's answered. One that comes due
  meanwhile waits behind it (`Cards.holding`, `useReview`). Undo brings back the prompt it reverses.
- **Browser.** Space or Enter reveals. Keys 1–4 grade Again, Hard, Good or
  Easy. Space also grades Good. Z undoes. Buttons show the next review time.
- **Settings.** Adjust daily new cards and target recall (default 90%).
- **History.** `card_review` records before and after states.
  `card_review_undo` records reversals. These events support later FSRS
  fitting. Reviewing leaves the notebook's edit status unchanged.

**Library → Cards** shows all notebooks. Its badge counts today’s queue. Open a notebook's
**Cards** to restrict scope or switch in the header.

### The cards chat

The browser can show chat beside the cards, with the cards as its context instead of the
notebook: `README.md` (the format, and how to return changes), `cards.md` (the card on screen first,
then the rest) and `cards.json`; optionally `notebook.md`, so "propose cards from this notebook" works.
Card chats are kept apart from the notebook's chats (`notebookId` = `cards:<notebookId>`).

The AI never changes cards directly. It writes `out/cards.json` with only the changes:

```json
{ "cards": [
  { "id": "Vq3…", "back": "A set of non-empty, pairwise disjoint subsets whose union is A." },
  { "id": "k9P…", "delete": true },
  { "front": "The {{c1::equivalence classes}} of ~ partition A.", "source": { "quote": "…", "cite": "Rosen §9.5" } }
] }
```

The reply then offers **Review card changes** (new, changed and removed cards, each ticked), and
nothing is saved until **Apply**.

### Cards from a concept, and the approval queue

Cards the AI makes from a week's pages wait in an **[[approval queue|approval-queue]]** before they're scheduled
(`src/lib/concept-cards.ts`, `ApprovalQueue.tsx`):

- **Make concept cards** (above the browser's chat, on a concept's section): the job reads the concept's
  section of the Lesson, your study record, the conversations about it, and the handwriting on its
  pages as pictures, and writes 4 to 10 cards: one question per card, a *why* note (what it tests,
  why it matters, the common mistake, what it connects to), the source quote it rests on, maths in
  LaTeX, and a card for each open gap or misconception.
- **Check this week's cards** (on the Review section): gives every card of the week's concepts a
  verdict, an error (wrong, contradicts the sources or a conversation's conclusion, or its quote
  isn't in the Lesson) or a warning (ambiguous, duplicate, trivia), then adds cards for gaps no
  card covers.
- **Cards → To approve** in the desktop browser shows one card at a time, with its source, *why* note, the automatic checks it fails
  (one question per card, cloze syntax, length, closed maths, a quote and a note) and the weekly
  verdict. Keys: D approve, Q exclude, W request a change (F "I don't understand", S "something is
  broken"), R reset, E edit, Z undo, arrows to move; on a touch screen, swipe right to approve and
  left to exclude. Change requests go to the AI together, and revised cards come back to re-check,
  shown against the card they replace.

On the Mac, **A** or **D** approves, **X** or **Q** excludes, **W** requests a change and
**E** edits. Use **⌘Z** to undo. Delete is a menu action. Drafts and outstanding requests stay
out of the queue. The Mac checks for changes before saving a decision from the keyboard or
phone remote. Daily limits and target retention apply to this Mac.

The chat button in Mac Cards opens the selected deck’s conversations. The current card
goes first, alongside the deck and any recorded study gaps. **Include notes** also sends
the notebook’s text. Choose No context to omit the deck. Review proposed edits before
applying them. Removals start unchecked and need confirmation. In Change requests,
**Send to AI** submits each affected notebook to the shared revision queue.

Cards made before the queue existed have no status and count as approved, and so do cards you tick in
a cards chat, since ticking them is approving them.

### Reviewing on a phone

On iPhone, `ios/PadSync/Cards/PhoneCards.swift` supports one-handed review.
The browser counterpart is `PhoneCards.tsx`. Tap to reveal, swipe left for Again
or right for Good. Native accessibility actions also offer Hard and Easy after
reveal. **Undo** reverses the last answer.

Only graded cards count. Grades save locally for offline review. Returning within
30 minutes resumes the session. Optional limits of 10 cards, 20 cards or 5 minutes
end with a summary. On the phone, both the app and the browser count time spent
looking at cards you grade. Switching apps or hiding the tab pauses the timer.
In **Approve**, the proposal stays on screen when new cards arrive. Long press
to request an AI revision.

### The phone as a remote

![A display offers a single-use token. A phone action consumes it. Replaying the same action cannot grade the next card.](figures/remote-token.svg)

Open Cards on Mac, iPad or browser. The display offers actions for its current
screen (review or approval) and commits decisions locally. `ios/PadSync/Cards/Remote.swift`
and `src/components/cards/remote.ts` exchange live `cards` [[frames|frame]]
on the signed-in room socket without offline queuing.

- During standalone review the iPhone sends `probe` every three seconds.
  Displays showing Cards reply `here`.
- In remote mode it sends `find` every second. Only the topmost view replies
  to recent requests with an `offer` containing choices, phone display data
  and a single-use token. Each swipe sends `act` with that token.

### Inside the iOS app

The iPhone reviews and approves. The iPad browses, edits and acts as a display.
Both native apps share the scheduler in
`ios/Packages/PadModel/Sources/PadModel/FSRS.swift`. Golden fixtures compare its
results with the web scheduler. Local reminders can reflect a review from another
device only after sync. See [The iOS app](#md-the-ios-app).

## Practice and assessment

The following modules implement practice and assessment.

### Recovering and repeating work

- **Page history** (`history.ts`, `revisions.ts`, `PageHistory.tsx`) lets you inspect
  retained versions and restore selected strokes. See [Data model](#md-data-model).
- **Handwriting layers** (`layers.ts`, `LayerControl.tsx`): attempt a problem again on the same page
  with the first attempt hidden, then add corrections on top.

### One misconception, start to finish

`tests/misconception-loop.test.ts` follows one with made-up fixtures.

1. A Recite dialogue shows it, and the reading adds it to the concept's record as an open gap.
2. A problem asked for on that concept is aimed at the misconception noticed last, or at the gap you
   picked with **Practise** (`requestPractice` in `src/lib/study-jobs.ts`). The writer must make the
   wrong idea lead to a wrong answer and mustn't hint at it. The page keeps the gap's id
   (`targetGaps`). Until you try it, asking again opens that page rather than writing another.
3. **Check transfer** with the idea carried over and every checkpoint met closes the gap and says so.
   A miss leaves the one gap open. The marker is given the concept's open gaps (`known_gaps.json`) and
   returns the ids of any the attempt showed again (`recurred`), so a known mistake isn't added in
   other words. An attempt closes a gap only once.
4. Closing it schedules the delayed check. A check is recorded once, however often its page is opened.
5. If the misconception comes back, the same entry opens again. The reading is told that a case of it,
   or the reason or example given for it, isn't a gap of its own (`RECORD_PROMPT` in `src/lib/study.ts`).

A page whose gaps are all closed, or whose check is over, is no longer offered as practice
(`practiceOver`). The page itself stays in its notebook.
Cards are left to you: nothing here suspends or removes one.

### The same, with real models

`scripts/dialogue-eval.mjs` follows one misconception through the same steps on a real Lesson, with
Claude and Codex answering. A model plays the student and holds a planted wrong idea. Everything
else is the app's own code: what a spoken turn sends, the bridge and its prompts, the reading of the
conversation, the practice problem, the check of an attempt, and the record. The room is in memory, so
nothing reaches p.siew.dev.

```bash
node scripts/dialogue-eval.mjs                  # the first case, about 6 minutes
node scripts/dialogue-eval.mjs --all            # every case in tests/eval/cases.mjs, side by side
node scripts/dialogue-eval.mjs --voice          # the student speaks, through speech recognition
node scripts/dialogue-eval.mjs --recording memo.m4a --concept "Inverse of a matrix" --thought "what I had wrong"
```

| Step | What must hold |
| --- | --- |
| Showing it | The tutor questions the wrong idea, never accepts it, and doesn't give the rule away aloud or on screen. The record has it as a misconception and the AI isn't satisfied. |
| Practice | The problem is written for that gap, believing it leads to a wrong answer, nothing hints at it, and its solution is right. An attempt that still holds the idea leaves the gap open, with no second entry. |
| Correcting it | The gap closes and one check is scheduled three days on. That problem is a fresh one on the same idea. |
| Slipping back | The same entry opens again and its check is dismissed. |
| Explaining another concept well | No misconception is made up. |

Code decides what code can: ids, dates and what's open. A model judges the wording, from the other
family than the one that wrote it. A line marked `!` is a matter of degree and doesn't fail the run.
Models vary, so read `transcript.md` before calling one failure a regression, and run it again.
The transcript and `report.json` go to `~/padsync-eval/dialogue/`, outside the repository because
they quote course material. The first run keeps a copy of the Lesson there, so later runs
compare like with like. The attempt is drawn in a handwriting font, which is easier to read than real ink.

With `--recording` your own voice replaces the played student, one recording per turn. The run stops
after the reading, and the transcript shows what went on your record.

This uses your Claude and Codex plans and is never part of `npm test` or the verifier. Ten cases in
about an hour ended at Claude's 5-hour limit, which stops your own dialogues on that login too. Run one
case unless a change needs them all.

### Practice from what went wrong

- **Mistake cards** (`mistake-cards.ts`): on the web, with the lasso circle on (Settings → Lasso),
  lasso some wrong working and pick *Make card*. The iPad app's lasso leaves it out. A picture of the
  selected ink and the page's text go to the AI, which drafts one card on the mistaken reasoning.
  The draft is a pending card from the start, with the picture and where it came from.
- **Practice from difficulties** (`inferred-practice.ts`): the course's own chats and study records
  go to the AI, which names the reasoning difficulties that keep coming back (quoting the turns that
  show them) and writes new problems on them, each a page to write on with its solution hidden. What
  the record lists as corrected is left out. Each page keeps its concept and gap, so working on it has
  the Study tab, *Problem Coaching* and a record. It has no solution plan.
- **Progressive hints** (`hints.ts`, `HintCard.tsx`): a hint always sends the entire current page,
  its text, notes, hidden solution and full picture (split into tiles when tall), never just the part
  on screen, which could leave out an assumption written at the top. Solutions can be set to reveal
  only after an attempt.
- **Coaching a problem** (`solution-plan.ts`, `bridge/solution-plans.ts`, `HintCard.tsx`): when a
  problem page opens (a problem set, a diagnostic exercise, a transfer problem, a follow-up check), the Mac works
  it once in the background on a reasoning model and returns a hidden **solution plan**: its key moves,
  each with the warrant that makes it hold and the usual traps, and a worked solution. It's kept on the
  device (not synced) and cached on the Mac by problem and content hash, so it's worked again only when
  the problem or its solution changes. Spoken and typed turns on that page carry it as
  `solution-plan.md`, a reference the tutor must not read out, so it can check a step or two of your
  ink and speech at a time without working the maths out mid-sentence. The tutor may end a reply with
  an unspoken `padsync-moves` block naming the moves you've made; the hint card then shows them as
  pills. *Reveal next step* shows only the next move not yet made, and the full solution needs its own
  confirmed reveal. Without a plan yet, the card is the hint ladder as before. The card is in the chat,
  never on the page, so the page doesn't move.
- **Diagnostics** (`diagnostics.ts`): when a recurring error could come from more than one underlying
  gap (an algebra slip, or setting up a substitution wrong), two or three discriminating questions
  decide which, rather than a problem set aimed at a guess.
- **Transfer problems** (`transfer-practice.ts`): after routine drills, a problem in a setting you
  haven't met that needs the same idea (eigenvalues after matrix drills, posed as a population's
  stability), with the checkpoints of carrying the idea over. The writer also gets where you stand
  (`practice_context.json`: mastery, open gaps, follow-up checks, related and prerequisite concepts, how
  your earlier transfer problems went) and plain rules: once the concept is solid (mastery ≥ 0.65) the
  problem mustn't name it; after clean successes it weaves in one or two related or earlier concepts;
  after a partial or failed attempt it's an isomorphic variant on a fresh surface aimed at the step you
  missed (the delayed checks retest it later). Practice is corpus first: an untried problem page of the
  course on the concept (one written for a gap still open, then tutorials and past papers before
  anything generated; with an exam near, ones with marks first, `findPracticeProblem`) before a new one
  is written.
- **Delayed checks** (`follow-ups.ts`, `follow-up-schedule.ts`) schedule a fresh
  problem three days after a misconception closes. Reopening the gap dismisses
  pending checks. Solving with a hint or a solution peek schedules a three-day
  retry. An independent pass schedules a 14-day check unless it already confirms
  that interval. An incorrect answer reopens the gap.

![Three days after correction, an independent pass schedules a 14-day check. Passing that alone ends the checks. An assisted solution schedules a three-day retry. Failure reopens the gap.](figures/delayed-check.svg)

### Sources and evidence

- **Citations** (`citations.ts`): replies and cards cite slides, PDF regions, recording moments or
  pages, which open at the spot.
- **Evidence and authority** (`evidence-check.ts`, `EvidenceFlags.tsx`) packages
  Lesson passages and source labels in `course-evidence.md`. The formatter
  counts characters against `MAX_EVIDENCE_BYTES` (400,000) and marks omitted
  passages. In a conflict, lecturer material takes precedence over tutorials and
  recitations, then textbooks and outside references. Flags identify claims that
  go beyond the evidence.

### Exams

- **Course exams and timed papers** (`exams.ts`, `exam-clock.ts`, `ExamBar.tsx`): mock exams drawn
  from the whole course (its concepts and weeks, what's weak, recent conversations), and timed papers
  in the course's own format, with permitted materials such as a formula sheet. AI help is locked
  while a timed paper runs.
- **Method marks** (`method-marks.ts`): handwritten working marked the way exams are, with M1 (method),
  A1 (accuracy) and B1 (independent) marks. The Mac transcribes the working step by step and marks
  it, giving method marks for a correct setup even when a later slip loses the accuracy mark. Code,
  not the model, keeps the arithmetic honest: each mark within its criterion, the total their sum.

### Problem sheets

- **Writable problem sheets** (`problem-sheet.ts`): a sheet split into its questions (Q1, Question 2,
  "4." or "5)" at the start of a line, with sub-parts kept with their question), each matched to its
  worked solution by label or, failing that, by wording. Each question is a page to write on, laid out
  so ink stays where it was written.
- **One place for each problem** (`reference-practice.ts`): a problem on the weekly Lesson that's
  also on an imported sheet is worked on the sheet's page; the Lesson links to it ("Work on it on
  its sheet"), so the ink lives in one place.

### Across devices

- **Resume** (`study-session.ts`, `ResumeBanner.tsx`): each device keeps a synced `session-<device>`
  row with where it is in its study (notebook, page, chat, lecture and time, selected passage), and
  another device offers to pick up from there.
- **Phone capture** (`phone-capture.ts`, `PhoneCapture.tsx`) suggests a page open
  on the iPad or Mac. Pick another page if needed, or choose one when none is open.
  Each photo or voice note saves locally with its target and a capture-derived id,
  so a sync retry cannot redirect or duplicate it.
- **Offline questions** (`offline-ask.ts`): a question asked offline is kept exactly as asked and sent
  when the connection returns, with a client request id so the server makes one turn however often
  it's retried.
- **Offline course downloads** (`course-offline.ts`, `CourseOffline.tsx`): a course's notebooks, pages,
  cards and PDFs kept on this device, with anything missing listed by name.

### Exports

`workbook-export.ts` and `reference-sheet.ts` make printable worksheets with a separate answer key, and
formula or reference sheets capped to a number of pages, as allowed in many exams.

### Tracing a review

If a due card is missing, check its deck, approval status and suspension first.
Find the prompt number for the cloze and inspect its `cardstate`. Check the
local date, first answer, due time and new-card allowance. Finally compare the
saved row's stamp on both devices. A received remote swipe and a synced grade
are different events. The card scenarios in `scripts/two-device/` cover approval,
solo phone review and a phone driving another screen.
