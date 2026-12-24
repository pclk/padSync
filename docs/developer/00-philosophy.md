# Philosophy

![A curve drawn on the iPad appears beside chat on the Mac. The iPhone shows a card for review.](figures/study-desk.svg)

## The goal

Help students understand more of their course material in the time they have.
For each proposed change, identify the study task it helps and the obstacle it removes.

## The priorities, in order

When priorities conflict, the earlier one takes precedence.

### 1. Support the study task

The course pipeline produces an **Overview** for questions before a lecture and a
**Lesson** for working through concepts afterwards. In Read and Recite, the
student explains a concept back to the AI. The study record carries open questions
and misconceptions into the next session. Check generated quotations against the
originals so students can trace an explanation back to its source.

### 2. Minimise waiting

- Commit edits locally. Use PencilKit for iPad input and live frames for remote
  previews while [sync](#md-sync) batches completed strokes.
- On a new device, load the library and cards before the ink history. Compute
  the Daily session locally so it can start offline.
- Measure [dialogue latency](#md-chat-sub-agents-and-voice) from the end of the
  student's speech to the first spoken reply.

### 3. Preserve work and avoid interruptions

- Store pen settings per stroke. Reuse concept sections when regenerating pages
  to keep annotations attached. Move displaced pages to the orphan tray.
- Use [soft deletion](#md-data-model) for undo, page history and *Recently deleted*.
- Run course jobs in the background. Let students review edits to existing pages,
  approve cards and choose how to publish course material.
- Pause following when the user scrolls on the Mac. **Resume** returns to the
  iPad's position.

### 4. Record AI activity and collapse it by default

![The collapsed turn shows progress. Expanding it reveals tools, sources and timing without duplicating the answer.](figures/activity-disclosure.svg)

Show the current step on one line per turn, then a summary beside the answer.
Keep details one action away.

| Detail | Where to inspect it |
| --- | --- |
| Input | The context picker estimates size and tokens. **Preview** shows the bundle that will be sent. |
| Progress | Expand for timing, available streamed reasoning and each helper's model, effort, status, answer and Stop control. |
| Disagreement | Underline disputed passages. Show each position and whether sources or model agreement resolved it. Flag unchecked claims. |
| Sources | Link citations to the slide, PDF region, recording time or page. Distinguish generated commentary from quotes and count rejected quotes. |
| Latency and usage | Show a copyable timing trace, plan usage per login in the model picker and an optional equivalent API cost per turn. |

Log new steps in the activity line. Document exceptions to recording or collapsing them.

### 5. Keep the interface focused

Apply the choices in `docs/ui-design-questionnaire.csv` and use the same
terminology across clients. See `docs/developer/ui-vocabulary.md`
for labels. Reserve technical names for diagnostics.

- Show a title and one detail line per row. Reveal actions on hover, focus or selection.
- Show sync, bridge or following status only when action is needed. Show counts
  only for pending work.
- Offer **Undo** for moves, deletes and cross-device actions. Delete immediately
  and keep items in *Recently deleted* for 30 days. Skip routine confirmations.
- Put errors beside the failed action with one recovery option and expandable
  details. Give empty screens one line and one action.
- Ask for a name and preset at creation. Collapse advanced settings.
- On Mac, expose commands through ⌘K and list shortcuts in menus, tooltips and
  the **?** sheet.
- Separate charcoal surfaces by tone. Use indigo for selection and primary actions,
  red, amber and green for status, monochrome icons and one sans-serif font at
  four or five sizes. Preserve notebook paper colours.
- Limit transitions to 200 ms. Keep controls usable during transitions and
  avoid motion at rest.

### 6. Consider implementation effort last

Choose the simpler implementation when both options meet the first five priorities.
For example, the native and web editors handle input separately. Shared fixtures
check that their Swift and TypeScript implementations interpret the same data consistently.

## Using the priorities

Record trade-offs in a code comment or commit message.

- **Ink.** Live frames let the Mac preview a stroke without saving partial versions.
  After a disconnect, rebuild the page from committed rows.
- **Voice.** Dialogue can start speaking before the answer finishes. Keep the
  activity and timing trace available after playback starts.

## The role of each device

Design the full workflow for its primary device. On other devices, expose the
steps needed to start, continue or review that work.

### Desktop (Mac)

Use the Mac for course files, imports, settings, model selection, diagnostics
and keyboard-driven approval queues. It follows the iPad, displays long replies
and lets the student review proposed edits page by page.

The [bridge](#md-the-mac-bridge-and-ai-jobs) runs AI tools, course processing,
speech and lecture jobs. Jobs wait while the Mac sleeps. Keep bridge controls
in the menu bar and surface problems in the main window when they block a task.
Hidden browser tabs can be throttled, so background work must survive a tab closing.

### iPad

Keep the page available for Pencil input, PDF annotation, problem solving and
reading with margin notes. Use compact tool menus and gestures so the student's
hand can move across the page. Publish the current position for following.
A lasso selection can go to the Mac's active chat with a preset or voice prompt.
Let the student choose which course files to download, and turn a PDF into a
notebook to write on, with the Mac off.

### iPhone

Support one-handed, interruptible offline review, swipe approval of generated
cards, reminders and remote control of Mac review sessions. The phone can send
photos and voice notes to the active page. Keep the notebook reader read-only.

Let students start a course scan, process pending files or choose just the
files they need on the way to class. Keep that choice specific to one run.
If a file changes, ask the student to check the selection again.
In **Jobs**, show what the Mac is doing, what is waiting and what needs a decision.
Connect each step to its source and make it easy to see what succeeded or failed.
Show how many files are pending and when the Mac was last active before the
student starts work. Put the next action beside progress and keep page decisions
within thumb reach while the student reads.
A student can pause a run, recover from a limit, change upcoming work or stop
a job without returning to the desk. Keep these controls specific to the run.
Course setup, saved model choices and review of edits to existing notebooks
stay on the desktop. Show when a request is still waiting for the desktop.
Keep offline card review independent of the connection needed for Jobs.

### How the devices work together

A phone capture can add a whiteboard photo to the page the student is discussing
from the iPad. See the [overview](#md-overview) for the separate paths an edit
and a question take to the Mac.
