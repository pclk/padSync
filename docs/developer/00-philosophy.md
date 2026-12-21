# Philosophy

![A curve drawn on the iPad appears beside chat on the Mac. The iPhone shows a card for review.](figures/study-desk.svg)

## The goal

Help students understand more of their course material in the time they have.
For each proposed change, identify the study task it helps and the obstacle it removes.

## The priorities, in order

When priorities conflict, the earlier one takes precedence.

### 1. Support the study task

The course pipeline produces an **Overview** for questions before a lecture and a
**Reference** for working through concepts afterwards. In Read and Recite, the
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

Use one activity line per turn. Show the current step while the job runs and a
summary beside the answer afterwards. Keep the details accessible in one action.

| Detail | Where to inspect it |
| --- | --- |
| Input | The context picker estimates size and tokens. **Preview** uses the same bundle as send. |
| Progress | Expand the activity line for timing, streamed reasoning when available and each helper's model, effort, status, answer and Stop control. |
| Disagreement | Underlined passages show each position and whether sources or model agreement resolved it. Leave unchecked claims marked as such. |
| Sources | Citations open the relevant slide, PDF region, recording time or page. Generated pages distinguish quotes from commentary and count rejected quotes. |
| Latency and usage | Inspect or copy the turn's timing trace. The model picker shows plan usage per login. A turn can show an equivalent API cost estimate. |

Record new AI steps here. Document any exception to recording or collapsing a step.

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

Document trade-offs in a code comment or commit message. Two examples illustrate
what to preserve when changing the implementation.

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

### iPhone

Support one-handed, interruptible offline review, swipe approval of generated
cards, reminders and remote control of Mac review sessions. The phone can send
photos and voice notes to the active page. Keep the notebook reader read-only
and leave configuration to the Mac.

### How the devices work together

For a question about handwritten work, the student selects the working on the
iPad and reads the reply on the Mac. A phone capture can add a whiteboard photo
to the same page. The [overview](#md-overview) traces the saved edit and the AI
request through their separate paths.
