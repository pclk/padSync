# Philosophy

Everything else in this guide describes *how* padSync works. This chapter is about *why*: what the
project values most, in what order, and how those values show up in the code. When you're unsure how
to build something, or two good ideas pull in different directions, come back here.

## The goal

padSync exists to **streamline the user's understanding of the material, and to increase how much
they're able to understand**. It is not a note-taking app that happens to have AI, nor an AI app that
happens to have notes. Handwriting, sync, the course pipeline, flashcards and dialogue are all means
to that one end. A feature that doesn't help someone understand their material better or faster
doesn't belong, however clever it is.

## The priorities, in order

Six principles serve that goal. They are ranked: when two conflict, the one higher in the list wins.

### 1. Support the needs of the user

The first question for any change is whether it helps the person studying. Not whether it's
interesting to build, not whether it's what other apps do, but whether it makes understanding the
material easier.

This is why padSync is shaped around a study method rather than around documents. The course pipeline
produces an **Overview** to read before a lecture and a **Reference** to read after it, because
that's how understanding is built. In Read and Recite, the AI plays a naive student and makes *you*
explain, because explaining is how you learn, and an AI that explains for you takes that away. The
study record tracks your open questions and misconceptions so the next conversation starts where your
understanding actually is. Every quote on a generated page is checked against its source, because
material you can't trust doesn't help you understand anything.

### 2. Support them as quickly as possible

A need met slowly is often a need not met: a thought lost while waiting for ink to appear, a question
abandoned while a reply takes too long, a study session that never starts because the app is still
loading. Speed is the second priority, and "as quickly as possible" is meant literally.

You can see this all through the code:

- **Offline first.** Every change is written to the device's own database before anything else, so
  nothing you do ever waits for the network ([Data model](#md-data-model), [Sync](#md-sync)).
- **Live ink and live following.** A stroke appears on the Mac while it's still being drawn, and the
  Mac scrolls with the iPad as it scrolls, instead of after a save and a sync.
- **A native editor** for the iPad, because PencilKit is faster than any web page can be.
- **Snapshots** that make a new device's library and flashcards usable within seconds, while years of
  ink keep downloading.
- **Dialogue latency** measured step by step for every spoken turn, with fourteen separate changes
  that each shave time off the gap between you stopping talking and the AI's voice
  ([Chat, sub-agents and voice](#md-chat-sub-agents-and-voice)).
- **The Daily session** worked out on the device, so it opens at once, even offline.

### 3. Be as little disruptive as possible

Meeting a need shouldn't create a new problem. padSync should never pull you out of what you're doing,
take something away without asking, or change your work behind your back.

- **Nothing is ever really deleted.** Deletes are soft, so undo, page history and *Recently deleted*
  can always bring things back.
- **The AI proposes; you decide.** It never edits a notebook, a flashcard or a study record directly.
  Changed pages come back for review section by section, card changes wait for **Apply**, generated
  cards wait in the approval queue, and a course refresh shows exactly what would change before
  anything does.
- **Your ink never moves or changes under you.** Pen settings are stored per stroke, so changing them
  never restyles old writing. Regenerated pages keep each concept's section, and its ink, in place.
  Pages that would lose their content go to an orphan tray rather than disappearing.
- **The layout adapts without fighting you.** The Mac's panel widens and narrows on its own, but never
  switches away while you're drawing, and following starts on its own when the iPad is on the
  notebook, and pauses, with a small *Paused · Resume* chip, when you scroll the Mac yourself.
- **Long work runs in the background.** A pipeline run can take an hour; it runs beside your chats on
  the Mac, and its result is applied wherever you are when it lands.
- **Live frames are never stored**, so speed (priority 2) never costs consistency: the saved rows stay
  the single source of truth.

### 4. Record all of the AI's work, and fold it by default

AI that works out of sight asks for blind trust, and blind trust doesn't help understanding. padSync
records everything the AI does: what it was given, what it's doing right now, whom it consulted, what
it decided and on what basis. All of it is one click away. None of it is spread across the screen
while you work: a turn shows **one activity line** while the AI works ("Reading 3 pages · asking 2
helpers"), which folds into a short summary beside the answer. Click it for the full detail.

- **What it sees**: the context picker shows a size and token estimate before you send, and
  **Preview** lists exactly the files that will go. The preview and the send are the same bundle, so
  what you see is literally what the AI receives.
- **What it's thinking**: the activity line names the current step while the agent works, then folds
  into "Thought for N s" beside the answer; the streamed thinking is inside it.
- **Whom it asked**: each sub-agent has a card with its model, effort, status, progress, answer and a
  Stop button, folded into the activity line until you open it.
- **Where it disagreed**: when models disagree, the sentences involved are underlined, and each point
  shows what each side said and what settled it: your sources, models agreeing, or nothing checked.
- **Where it got things from**: citations open at the exact slide, PDF region, recording moment or
  page. Generated pages shade quoted sources differently from the AI's own words, and count what
  was rejected.
- **How long each step took**: every turn carries a latency trace, viewable as bars or copied as a
  report.
- **What it's spending**: each login's plan usage is shown in the model picker, and each turn can
  show what it would have cost through a paid API.

When adding an AI feature, record its work and give it a place in the activity line. Leaving a step
out of the record needs a reason; unfolding it by default needs one too.

### 5. A modern, minimal and organised interface

The interface should be as modern, minimal and organised as possible: show what's needed for the task
at hand, keep everything else one step away, and put things where you'd expect them. The models are
commercial apps known for calm, fast interfaces (Linear, Things 3, Superhuman, Raycast, Craft,
Mochi), not a platform's guidelines. The owner's choices are recorded in
`docs/ui-design-questionnaire.csv`; these are the rules that came out of them.

- **Calm at rest, revealed on intent.** A row shows its title and one line of detail. Its actions
  (⋯, rename, delete) appear on hover, focus or selection.
- **Silent when healthy.** Sync, the bridge and following show nothing while they work. One compact
  status appears only when something needs you, and opens the details.
- **Counts only when actionable.** A number appears only when it isn't zero and something waits for
  you. No informational totals, no zeros.
- **The result is the confirmation.** No toast for ordinary actions. A brief toast with **Undo** for
  moves, deletes and cross-device actions only.
- **No "are you sure?".** Deleting happens at once, with Undo, and everything stays in *Recently
  deleted* for 30 days.
- **Errors sit where it failed**, with one fix (Retry, Open settings) and the full text on demand.
- **Empty screens are one line and one action.**
- **Motion only for continuity**: 200 ms or less, nothing moving at rest, and **no animation that
  holds you up**. Opening a notebook is instant.
- **One look.** Layered charcoal surfaces separated by tone rather than outlines, one indigo accent
  for selection and the primary action, red, amber and green only for status, monochrome icons, one
  sans-serif font at 4–5 sizes. Notebook paper keeps its own whites.
- **One vocabulary.** The same thing has the same name on every device, in plain words; technical
  names appear only in diagnostics (`docs/developer/ui-vocabulary.md`).
- **The keyboard is quiet.** On the Mac, ⌘K reaches everything; shortcuts are listed in menus,
  tooltips and the ? sheet, not printed beside buttons.
- **Setup is short.** Creating something asks for a name and a preset; the rest is folded away.

Older examples still hold: the pen popover opens on **Smoothness** and **Pressure** with everything
else under **Fine-tune**; on the phone, review is the card and nothing else; on the iPad, tools fan
out of small circles instead of filling a toolbar.

Minimal doesn't mean hidden. Principle 4 ranks higher: AI detail is always recorded and one click
away, folded so it doesn't clutter.

### 6. Our own effort comes last

Reducing the amount of work, or the amount of code, it takes to achieve the five goals above is
explicitly the lowest priority. If the better experience needs more code, a harder design or a second
implementation, that's the right choice.

Much of padSync only exists because of this principle:

- a **native iPad editor** alongside the web one, purely for Pencil feel and speed;
- a **Swift port of the sync engine**, kept in step with the web's;
- **canonical layout artifacts**, printed pages laid out once by the Mac app and drawn as vectors on
  the iPad, so ink stays exactly where it was written on every device;
- **every quote checked by code** and **maths transcribed twice** in the pipeline, rather than trusting
  the AI;
- a **Pencil recording and replay harness**, a **two-device harness** and a **three-store harness**
  with fault injection, because the bugs that matter most only appear across real devices.

This doesn't mean complexity is good. Simpler code that delivers the same experience is always
better, and it's easier to keep fast and correct. It means that "it would be less work" is never, on
its own, a reason to give the user less.

## Using the priorities

When two good options conflict, the higher priority wins. Some examples from the code:

- **Speed versus disruption.** Sending every stroke instantly would be fastest, but would wake every
  device on every stroke and send half-finished strokes. padSync waits for a stroke to finish and
  batches changes for a moment, then makes up the speed with live frames that show ink as it's drawn
  without being stored.
- **Speed versus showing the AI's work.** In dialogue mode the AI runs at low effort and only consults
  sub-agents when asked, because silence in a spoken conversation is costly. The work is still
  recorded: thinking, cards and the latency trace remain available in the chat afterwards.
- **Minimal versus showing the AI's work.** Thinking, sub-agent cards and disagreements are always
  recorded and one click away, folded into the turn's activity line, so the reply itself stays clean.
- **Our effort versus everything else.** The hybrid iOS app reuses the web's library and chat rather
  than rewriting them. That's not to save work: one implementation means the iPad and the Mac always
  behave the same, which is less disruptive (priority 3) and lets every improvement reach both at
  once.

When a change can't satisfy everything, say which principle won and why, in the code's comments or in
the commit message, so the next person understands the trade-off.

## The role of each device

padSync runs on three kinds of device: a **desktop** (in practice a Mac), an **iPad** and an
**iPhone**. They are not three copies of the same app on different screen sizes. Each device's
hardware is good at some things and poor at others, and the priorities above (support the user's
needs, as quickly and with as little disruption as possible) mean each feature should live where the
hardware serves it best. A feature can exist on more than one device, but it is *designed* for one,
and the others get a minimal path to it.

### Desktop (Mac)

**Strengths**

- **An upright, large screen.** Comfortable for reading long text for a long time: chat replies,
  generated study pages, course files, transcripts, reports. Easy to see from across a desk, so it
  works as a second screen beside the iPad.
- **A keyboard and a precise pointer.** Fast typing for questions and prompts, keyboard shortcuts for
  repetitive decisions, exact selection and dragging for organising things.
- **The best multitasking.** Several windows side by side; the notebook, the chat and a file can all
  be visible at once.
- **Always on, plugged in and powerful.** It can run long background work (the bridge, the AI tools,
  speech models, the course pipeline, the lecture server) for an hour without anyone watching, and it
  is never suspended by the operating system while the app is in the background.
- **A real file system.** Course folders, downloaded Canvas files, lecture recordings and the AI
  tools' own logins all live here.

**Weaknesses**

- **No Pencil.** Writing with a mouse or trackpad is slow and looks poor; an upright screen is the
  wrong angle for handwriting anyway.
- **Not portable in the moment.** It stays on a desk; it isn't in your hand on a train or in bed.
- **It sleeps.** When the Mac sleeps, AI jobs wait in the queue.
- **A browser tab is put away.** Browsers slow down and disconnect pages nobody is looking at, so a
  tab can't be the hub. The Mac app keeps its window working out of sight, which is why it, not the
  tab, is the main way to use padSync on the Mac.

**So the desktop is for:** configuring and managing the app (Settings, device tokens, model choices,
sub-agent limits); organising the library and courses; importing files; running everything
background (the bridge, AI jobs, the pipeline, speech, lectures); holding the conversation with the AI
(the full chat, reading long replies, reviewing returned changes page by page, dialogue mode through
its speakers); keyboard-driven decisions such as the flashcard approval queue (D, Q, W…); diagnostics
and reports (the sync debug overlay, latency reports); and acting as the big screen that follows the
iPad while you write, on its own whenever the iPad is on the notebook it shows. The AI on the Mac (the
bridge) keeps its controls in the menu bar; the main window mentions it only where it blocks something.

### iPad

**Strengths**

- **The Apple Pencil.** Precise, pressure- and tilt-sensitive handwriting and drawing, with Pencil Pro
  squeeze, barrel roll and hover. Maths, diagrams and working are far faster by hand than by keyboard.
- **A surface that lies flat like paper.** Natural for writing beside printed material, annotating
  PDFs and working through problems.
- **A large, high-quality screen in your hands.** Big enough for a full page, portable enough for a
  library desk or a sofa.
- **Touch and gestures.** Scrolling, pinching, and multi-finger taps for undo and redo without
  reaching for a toolbar.

**Weaknesses**

- **Typing is slow** without a keyboard, so long questions and settings forms are a chore.
- **Limited multitasking.** Split View exists, but writing wants the whole screen; a chat beside the
  page would shrink the paper.
- **No long background work.** iOS suspends apps it isn't showing, so the iPad can't be the place AI
  jobs or the pipeline run.
- **Your hand covers part of the screen** while writing, so controls must stay out of the way.

**So the iPad is for:** writing, drawing and annotating; working problems on generated pages, PDFs and
problem sheets; selecting ink with the lasso and asking the AI about it with one-tap prompts or a voice
prompt, while the reply is read on the Mac; handwriting layers, page history and reading books with a
notes margin. Its interface is minimal on purpose: two small circles that fan out instead of a toolbar,
finger gestures instead of buttons, and settings edited elsewhere and read when a notebook opens. It is
also the device that publishes where you are, so the others can follow.

### iPhone

**Strengths**

- **Always with you.** Spare minutes on a bus, in a queue or before sleep become study time.
- **One-handed use.** A thumb can tap and swipe while the other hand holds a bag or a rail.
- **Camera and microphone.** A whiteboard photo or a quick voice note can be captured the moment it
  matters.
- **Notifications.** It's the device that can remind you that flashcards are waiting.

**Weaknesses**

- **A small screen.** A full page is hard to read, and nothing fits side by side.
- **No Pencil, slow typing.** Writing and long questions are impractical.
- **Short, interrupted sessions.** Use comes in bursts that can end at any moment.

**So the iPhone is for:** reviewing flashcards, full screen and one-handed, entirely by gesture, in
sessions you can drop at any time and that work offline; approving AI-made cards with a swipe;
being a remote for reviewing on the Mac's big screen; capturing photos and voice notes straight onto
the page the iPad or Mac is on; daily reminders and the badge; and reading notebooks in a read-only
reader. It deliberately has no writing tools and no configuration.

### How the devices work together

The roles fit together into one setup: **the Mac is the hub, the iPad is the desk, and the iPhone is
the pocket.**

- You write on the iPad; the Mac follows along and shows the AI's reply on its big screen. The iPad
  never needs a chat panel, because its prompts hand off to the chat the Mac has open.
- The Mac does the heavy work in the background, and every device sees the results through sync.
- The iPhone fills the gaps between sessions with flashcards and captures, and can drive the Mac's
  screen when you'd rather lean back.

When designing a feature, ask which device's strengths it needs. Build it fully there, and give the
other devices only what serves their role: often a single button, a hand-off to another device, or
nothing at all. A feature that tries to be equally complete everywhere usually ends up awkward
everywhere, which works against both speed (priority 2) and a minimal, organised interface
(priority 5).
