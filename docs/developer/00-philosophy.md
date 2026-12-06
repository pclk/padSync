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
  switches away while you're drawing, and following pauses when you scroll the Mac yourself.
- **Long work runs in the background.** A pipeline run can take an hour; it runs beside your chats on
  the Mac, and its result is applied wherever you are when it lands.
- **Live frames are never stored**, so speed (priority 2) never costs consistency: the saved rows stay
  the single source of truth.

### 4. Show as much of the AI's work as possible

AI that works out of sight asks for blind trust, and blind trust doesn't help understanding. padSync
shows as much detail of what the AI is doing as it can: what it was given, what it's doing right now,
whom it consulted, what it decided and on what basis.

- **What it sees**: the context picker shows a size and token estimate before you send, and
  **Preview** lists exactly the files that will go. The preview and the send are the same bundle, so
  what you see is literally what the AI receives.
- **What it's thinking**: thinking streams in grey while the agent works, then folds into "Thought for
  N s" beside the answer.
- **Whom it asked**: each sub-agent is a card in the chat with its model, effort, status, progress and
  answer, and a Stop button.
- **Where it disagreed**: when models disagree, the sentences involved are underlined, and each point
  shows what each side said and what settled it: your sources, models agreeing, or nothing checked.
- **Where it got things from**: citations open at the exact slide, PDF region, recording moment or
  page. Generated pages shade quoted sources differently from the AI's own words, and count what
  was rejected.
- **How long each step took**: every turn carries a latency trace, viewable as bars or copied as a
  report.
- **What it's spending**: each login's plan usage is shown in the model picker, and each turn can
  show what it would have cost through a paid API.

When adding an AI feature, the default is to show its work. Hiding a detail needs a reason.

### 5. A modern, minimal and organised interface

The interface should be as modern, minimal and organised as possible: show what's needed for the task
at hand, keep everything else one step away, and put things where you'd expect them.

- The pen popover opens on two everyday controls, **Smoothness** and **Pressure**; every detailed
  setting sits under a closed **Fine-tune** row.
- Settings are grouped into clearly named sections, from everyday ones to troubleshooting.
- On the phone, flashcard review is the card and nothing else: every action is a gesture on it.
- On the iPad, tools fan out of two small circles instead of filling a toolbar.
- Status lines say why nothing is happening ("Waiting for the bridge on your Mac") rather than
  leaving you to guess.

Minimal doesn't mean hidden. Principle 4 ranks higher: AI detail is shown, but organised (folded
thinking, compact cards, a report on request) so it doesn't clutter.

### 6. Our own effort comes last

Reducing the amount of work, or the amount of code, it takes to achieve the five goals above is
explicitly the lowest priority. If the better experience needs more code, a harder design or a second
implementation, that's the right choice.

Much of padSync only exists because of this principle:

- a **native iPad editor** alongside the web one, purely for Pencil feel and speed;
- a **Swift port of the sync engine**, kept in step with the web's;
- a **bundled web renderer** inside the iOS app so printed pages line up exactly with the web's;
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
  available, but folded, compact or behind an action, so the reply itself stays clean.
- **Our effort versus everything else.** The hybrid iOS app reuses the web's library and chat rather
  than rewriting them. That's not to save work: one implementation means the iPad and the Mac always
  behave the same, which is less disruptive (priority 3) and lets every improvement reach both at
  once.

When a change can't satisfy everything, say which principle won and why, in the code's comments or in
the commit message, so the next person understands the trade-off.
