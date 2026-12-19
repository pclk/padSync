# Studying

Once a course has pages, padSync helps you study them: spoken and typed dialogues that keep a record
of what you understand, flashcards with spaced repetition, and practice generated from your own
mistakes. This chapter explains the study record, the flashcard system, and the practice and
assessment features built on them.

## The study method behind the pages

Each section of a generated page is studied in one **phase**, chosen from the page it's on. The
phase decides how the AI behaves:

| Page | Phase | The AI is |
| --- | --- | --- |
| The week's **Overview** | Survey and Question | a guide: asks what you think a figure shows and what you'd want to know, and doesn't teach the material yet |
| A concept's section on the **Reference** | Read and Recite | a tutor that fades into a naive student: it checks the foundations first when the concept is cold or low or a prerequisite is weak, explains one small step (grounded in the page) when one is missing or you ask, then has you explain it in your own words, asks "why?", catches jargon and hedged guesses |
| **Consolidation and Review** (`review-wNN`) | Consolidation and Review | an examiner and peer: the week's one idea, how the concepts connect, which preview questions you can now do |
| A **problem** page about a concept (a problem set, diagnostic exercise, practice or follow-up check) | Problem Coaching | a coach, not a solver: asks for your next move, checks each step or two you write or say, nudges when you're stuck, and keeps the rest of the solution hidden unless you ask |

You still learn by explaining: the AI explains only the one missing step, then hands the floor back
with a check question. How much it scaffolds is its judgement, made from the Concept Context below;
there is no mode switch or turn counter.

A problem page's concept comes from its practice metadata, its follow-up check or a concept-id tag
(`conceptOf` in `src/lib/study-file.ts`).

Every chat or dialogue turn about one of these sections (the chat's *This section*, or the section
dialogue mode follows) sends `study.md` with it: the phase's way of talking, what you understood last
time, your open questions and gaps, misconceptions you've corrected, and whether new material arrived
since. The bridge needs no special handling; it's one more file in the [[bundle]].

`study.md` opens with a read-only **Concept Context** (`src/lib/concept-context.ts`, re-exported by
`src/lib/priority.ts` as `getConceptContextSummary`): the concept's mastery (its cards' recall blended
with the dialogues' verdict, as the concept priority blends them) labelled *cold* (unknown), *low* (under 0.65)
or *solid*, its **weak prerequisites** (its parent and related concepts taught in an earlier week whose
mastery is unknown or low, or that have open gaps) and how many gaps are open. Nothing new is stored:
it's worked out from the study records and cards on hand each turn; the iPad builds the same block
(`PadModel/ConceptContext.swift`, card recall in `Priority.swift`).

## The study record

`src/lib/study.ts`, `src/components/StudyPanel.tsx`. There is one `study` [[entity]] per course
concept (`study-<course>-<concept>`), synced like everything else. It holds:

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

Nothing is deleted: answered questions and resolved gaps are closed and can be reopened.

### How it's recorded

The AI never edits the record directly. Instead:

1. The device that sent the turns (usually the Mac) keeps each finished turn about a concept section.
2. Once that conversation has been quiet for 90 seconds (or you leave the page), it sends the new
   turns to the Mac as a short `ask` job, with `notebookId` set to `study:<course>` so it never shows
   up among the page's own questions. The job includes `transcript.md`, the concept's page text and
   the record's open items.
3. The AI writes `out/study.json` with only what changed: new questions and gaps, the ids of ones
   answered or resolved, its "satisfied" verdict, the new summary.
4. padSync applies that in code, skipping repeats, and never applies one reading twice. Judgements
   come from what you said, not from what the AI thinks you know: an explanation that leaned on
   heavy hedging, hand-waving, or being prompted for the key step's warrant is not "satisfied".

Turns sent from the iPad app carry the same `study.md` (`padsyncStudy` in
`PadModel/AskBundle.swift`, the Swift twin of `src/lib/study-file.ts`, checked against its goldens), and the Mac whose chat the iPad handed them to records them as if it had sent them.

### Where the record shows

- **The Overview's *Your questions***: each concept's slot lists the questions you asked about it,
  open first, then answered (`src/lib/your-questions.ts`). The page carries only the slot; padSync
  fills it from the record when the page is shown, on any device, so a question asked on the iPad
  appears on the Mac without the page being made again. It is one line in the hint's own height
  (the slot is a flow root, measured to the fraction of a pixel) and opens to the list over the
  page, so ink never moves. The iPad app's snapshot renderer takes the questions as an optional
  argument; until the app passes them, the iPad shows the hint, at the same height.
- **The Study tab** in the side panel: the concept on screen, its phase, *I'm satisfied*, your
  questions (add, tick off), open gaps, what's answered.
- **Priority** (Sources → By priority): mastery blends your flashcards' recall (60%) with the
  dialogues' verdict (40%).
- **Flashcards**: the cards chat gets `study.md` for a notebook in a course, so *make cards from my
  gaps and misconceptions* works.
- **Office-hours list** (Sources → Study pages): open questions and gaps per concept as Markdown, to
  take to a tutor.
- **Links**: concepts your dialogues keep relating are suggested under the concept tree; **Link**
  adds them as related (the pages then show *Related*, and the week's review lists them under
  *It builds on*), **Not related** stops the suggestion.
- **New material**: when processing adds material to a concept you'd already recited, its record is
  marked reopened, and the next dialogue starts with a short catch-up instead of a redo.

## Flashcards

`src/lib/cards.ts`, `src/components/cards/`. Flashcards are reviewed with **[[fsrs]]** (version 7 of
the algorithm, through the `ts-fsrs` library with its default parameters and no random fuzz), an
algorithm that predicts when you're about to forget each card and schedules it just before.

### Cards and their schedules

| Field | Meaning |
| --- | --- |
| `type` | `basic` (the front asks, the back answers) or `cloze`. |
| `front` | Markdown with LaTeX, inline SVG allowed. On a [[cloze]] card, the text with deletions `{{c1::answer}}` or `{{c1::answer::hint}}`; each number is asked separately, with the others shown. |
| `back` | The answer; on a cloze card, optional extra shown with the answer. |
| `source` | `{ quote, cite }`: the passage the card is based on, quoted exactly, shown with the answer. |
| `concept`, `tags` | Optional; `concept` is the concept id from the course's tree. |
| `status` | `pending`, `approved` or `excluded` (see the approval queue). |
| `suspended` | Kept, never asked. |

A card's `notebookId` is the notebook it belongs to; its `parentId` is the page it came from, if any.
Each thing a card asks (the card itself, or one cloze number) has its own `cardstate` entity, id
`<cardId>:<n>` (`n` is 0 for a basic card): when it's due, when it was first and last answered, and the
rest of the FSRS state. Content and schedule are separate rows so that editing a card on the Mac
while reviewing it on the iPad never overwrites either change.

### Reviewing

- **The queue**: due prompts first, most overdue first; then new prompts in the order they were made,
  up to the day's allowance (default 20; a prompt counts against the day it was first answered).
  Only approved cards are scheduled.
- **Keys**: Space or Enter shows the answer; 1 to 4 answer Again, Hard, Good, Easy (Space = Good);
  Z undoes. The buttons show when each answer would bring the card back.
- **Settings**: target recall (default 90%) and new cards a day.
- **Logging**: every answer is logged as a `card_review` event with the state before and after; an
  undo logs `card_review_undo`. That history is enough to fit FSRS's parameters to you later.
- Reviews don't count as editing a notebook.

Getting there: **Library → Cards** for every notebook's cards (the badge counts what's waiting today),
or a notebook's **Cards** for that notebook's. The header switches between them.

### The cards chat

The right side of the cards screen is the chat, with the cards as its context instead of the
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

Cards the AI makes from a week's pages wait in an **[[approval-queue]]** before they're scheduled
(`src/lib/concept-cards.ts`, `ApprovalQueue.tsx`):

- **Make concept cards** (on a concept's section in the Study strip): the job reads the concept's
  section of the Reference, your study record, the conversations about it, and the handwriting on its
  pages as pictures, and writes 4 to 10 cards: one question per card, a *why* note (what it tests,
  why it matters, the common mistake, what it connects to), the source quote it rests on, maths in
  LaTeX, and a card for each open gap or misconception.
- **Check this week's cards** (on the Review section): gives every card of the week's concepts a
  verdict, an error (wrong, contradicts the sources or a conversation's conclusion, or its quote
  isn't in the Reference) or a warning (ambiguous, duplicate, trivia), then adds cards for gaps no
  card covers.
- **Cards → Approve**: one card at a time, with its source, *why* note, the automatic checks it fails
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

On a phone, Cards opens straight into one-handed, full-screen review (`PhoneCards.tsx`): tap for the
answer, swipe left for Again or right for Good (Hard and Easy are left to the keyboard). A tap only
ever reveals, never grades, and **Undo** takes back the last answer. Sessions can be dropped at any
moment (nothing counts until a card is graded, and coming back within half an hour continues the same
session), and can have a length (10 or 20 cards, or 5 minutes) that ends with a summary. Answers are
saved on the phone first, so review works offline. The **Approve** view works the same way, with a
long press to ask the AI for a change.

### The phone as a remote

To review lying back, with the iPhone in your hand and the card on the Mac's screen: open Cards on the
Mac, and the phone offers **Use as remote**. The phone's card follows your finger with a stamp of the
choice; the Mac shows the card large and answers each swipe with the same stamp. Remote mode works for
review, the approval queue, and reviewing a chat's proposed card changes.

How it works (`CardRemote.tsx`, `remote.ts`, with the swipe card in `Swipe.tsx`): the devices talk
through the room's `cards` [[frame]]s, relayed like live ink and never stored.

1. A phone reviewing on its own asks every few seconds whether any screen is showing Cards (`probe`);
   a page with cards answers (`here`).
2. In remote mode the phone asks for a display every second (`find`). A Mac page answers with an
   `offer` (a single-use token, the choices, and what the phone should show) only while a phone has
   asked recently, and only from its topmost view.
3. The phone's swipe (`act`) names that token, so a late or repeated swipe can never grade the next
   card.

### Inside the iOS app

The app reviews and approves cards on its own native screens, from its own store, with the same
scheduler (ported to Swift and checked against the TypeScript by golden fixtures). It schedules reminders from the same store
(see [The iOS app](#md-the-ios-app)). A free Apple ID can't receive push notifications, so a review on
another device moves the reminders only once the phone has synced.

## Practice and assessment

These features were added in steps 30 to 44 of the implementation sequence. Each lives mostly in one
module whose opening comment explains it in full; this is the map.

### Recovering and repeating work

- **Page history** (`history.ts`, `revisions.ts`, `PageHistory.tsx`): see a page at any moment and
  bring back chosen strokes. See [Data model](#md-data-model).
- **Handwriting layers** (`layers.ts`, `LayerControl.tsx`): attempt a problem again on the same page
  with the first attempt hidden, then add corrections on top.

### Practice from what went wrong

- **Mistake cards** (`mistake-cards.ts`): lasso some wrong working and pick *Make card*. A picture of
  the selected ink and the page's text go to the AI, which drafts one card on the mistaken reasoning.
  The draft is a pending card from the start, with the picture and where it came from.
- **Practice from difficulties** (`inferred-practice.ts`): the course's own chats and study records
  go to the AI, which names the reasoning difficulties that keep coming back (quoting the turns that
  show them) and writes new problems on them, each a page to write on with its solution hidden.
- **Progressive hints** (`hints.ts`, `HintCard.tsx`): a hint always sends the entire current page,
  its text, notes, hidden solution and full picture (split into tiles when tall), never just the part
  on screen, which could leave out an assumption written at the top. Solutions can be set to reveal
  only after an attempt.
- **Coaching a problem** (`solution-plan.ts`, `bridge/solution-plans.ts`, `HintCard.tsx`): when a
  problem page opens (a problem set, a diagnostic exercise, practice, a follow-up check), the Mac works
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
  course on the concept (tutorials and past papers before anything generated; with an exam near, ones
  with marks first, `findPracticeProblem`) before a new one is written.
- **Delayed checks** (`follow-ups.ts`, `follow-up-schedule.ts`): after you correct a misconception, a
  fresh problem on the same reasoning comes back later. Solving it alone passes (one more check in two
  weeks); with a hint or a peek it's assisted (another in three days); otherwise it fails and the gap
  reopens.

### Sources and evidence

- **Citations** (`citations.ts`): replies and cards cite slides, PDF regions, recording moments or
  pages, which open at the spot.
- **Evidence and authority** (`evidence-check.ts`, `EvidenceFlags.tsx`): the chat can receive
  `course-evidence.md`, every passage of the course's Reference pages with its source and its
  authority: the lecturer's own material first, then the course's (tutorials, recitations), then
  textbooks and outside references. When sources disagree, the lecturer wins, and explanations are
  flagged where they go beyond the evidence.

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
- **One place for each problem** (`reference-practice.ts`): a problem on the weekly Reference that's
  also on an imported sheet is worked on the sheet's page; the Reference links to it ("Work on it on
  its sheet"), so the ink lives in one place.

### Across devices

- **Resume** (`study-session.ts`, `ResumeBanner.tsx`): each device keeps a synced `session-<device>`
  row with where it is in its study (notebook, page, chat, lecture and time, selected passage), and
  another device offers to pick up from there.
- **Phone capture** (`phone-capture.ts`, `PhoneCapture.tsx`): a whiteboard photo or voice note taken
  on the phone goes to the page the iPad or Mac is on, decided when you take it, not when the phone
  reconnects. It's saved locally at once under an id made from the capture's own id, so however often
  sync retries, it lands once.
- **Offline questions** (`offline-ask.ts`): a question asked offline is kept exactly as asked and sent
  when the connection returns, with a client request id so the server makes one turn however often
  it's retried.
- **Offline course downloads** (`course-offline.ts`, `CourseOffline.tsx`): a course's notebooks, pages,
  cards and PDFs kept on this device, with anything missing listed by name.

### Planning

- **Daily session** (`daily-session.ts`, `DailySession.tsx`): today's plan, worked out on the device so
  it opens at once and offline, from the study records and cards alone: delayed checks first
  (corrected misconceptions slip), then at most one **diagnostic** (the highest-priority concept under
  0.65 mastery with two or more open gaps, not diagnosed in the last 7 days), then due cards, then the
  concept with the most open gaps (not the one being diagnosed), then up to two **practice** items
  (one when more than 30 cards are due: the highest-priority concepts that are solid or that the AI
  judged explained, whose record is over 4 days old or that have no check due; exam style when an
  assessment is within two weeks), then exam preparation. Priority is the course's (importance ×
  urgency × (1 − mastery)); mastery blends card recall with the dialogues. *Start* on a diagnostic or
  practice opens the course page with the tool running (`StudyTools.tsx`, `?tool=…`); on the iPad
  practice opens the untried problem page directly. The iPad and the Mac app work out the same plan
  (`PadModel/Today.swift`, checked against `tests/fixtures/daily-tutor.ts` through the Today goldens).
  Done and skipped items are remembered for the day.
- **Study exports** (`workbook-export.ts`, `reference-sheet.ts`): printable worksheets with a separate
  answer key, and formula or reference sheets capped to a number of pages, as allowed in many exams.

### Optional features

Steps 45 and 46 (blank-page recall, teaching a confused AI student, offline card explanations on the
iPhone, clipping images into a notebook) are candidates implemented only after explicit approval,
recorded in `features.csv`.

### Not done yet

- Cards proposed automatically at the end of Consolidation and Review (ask the cards chat to *make
  cards from my gaps* instead).
- A native review screen and a Cards button in the native iPad editor (use the library).
- Review settings per course rather than per device, and fitting FSRS's parameters to your history.
- Export to Anki (`.apkg`).
- The AI reading ink snapshots in the study record (left out by decision).
