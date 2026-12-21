# Chat, sub-agents and voice

The room stores threads and orders turns across clients. The
[Mac bridge](#md-the-mac-bridge-and-ai-jobs) runs the selected AI tools.

| Client | Entry points | Responsibilities |
| --- | --- | --- |
| Native Mac | `mac/PadSyncMac/Chat/MacChatModel.swift`, `MacChatClient.swift`, `MacChatView.swift` | Notebook and card conversations, context, streaming, review and local dialogue |
| Browser | `src/components/chat/`, `src/lib/chat-api.ts`, `src/lib/chat-types.ts` | Web composer, context, messages, source viewers and audio |
| Native iPad | `ios/PadSync/Chat/` | Send a prompt, queue it offline, inspect the reply and open a citation |
| Worker | `worker/src/api/chat.ts`, `worker/src/api/jobs.ts` | Order turns, retain history and deliver updates to clients |

## Threads and turns

A thread can belong to a notebook or stand alone. Each turn is a `chat` [[job]]
with the question as input and the reply as output. It uses the job system for
claiming, streaming, cancellation, uploads, heartbeats and returned files.

- **Order.** A turn is only claimed once every earlier turn of its thread has finished (done, failed
  or cancelled). You can send while a reply is still streaming; the new turn waits.
- **Titles** are taken from the first message (its first line, up to 60 characters) unless you rename
  the thread.
- **Edit and resend** forks the thread up to the turn before, and sends the edited message in the new
  thread, with the original turn's options, context and attachments. If those inputs are no longer
  stored, it says so and asks you to re-attach.
- **Regenerate** (last turn only) makes a new turn with the same question and attachments.
- **Deleting** a thread is a soft delete and cancels its running turns.
- **Search** covers thread titles and message text.

The client types (`ThreadSummary`, `Turn`, `ChatOptions`, `ContextSummary` in
`src/lib/chat-types.ts`) are imported by the server, the API wrapper and the UI alike. Changing one
means changing all three together.

### Streaming without wasting requests

![A current delta at the expected offset can append. Ignore older revisions. Fetch the turn when its offset leaves a gap.](figures/delta-merge.svg)

The bridge reports new text or a replacement. The room updates the turn and sends a
`chat` message over the device socket. Small changes can ride inside that message.
`MacChatModel.applyStreamDelta` checks that it knows the job and can apply the
offset and text revision. An old revision is ignored. Missing context or a gap
requires fetching the turn. The browser uses `useChat.ts` and `mergeTurns` for the
same problem.

On refresh the client can ask for changes since a job revision. A turn still in
progress comes back even if it hasn't changed. Answer and thinking text have
independent offsets, counted in Unicode code points. If a new claim replaces
the output, the old offset no longer applies. Appending blindly here would
duplicate text or splice two answers together. Polling also covers a lost
notification. Hidden tabs suspend listening. A parked app can keep listening.

**Thinking** is streamed separately from the answer. While the agent thinks, the chat shows it in
grey; once the answer starts, it folds into "Thought for N s". Text the agent writes before using a
tool ("Let me check…") is moved into the thinking, so the answer reads cleanly.

### The interface

On the Mac, check the context preview and attachments before sending. Set the model, account
and effort for the next question. After sending, the message details show the context that was
actually sent. Open a citation to jump to its notebook page, inspect a highlighted PDF region
or open a recording at the cited time. Close the source to return to the conversation. The activity line expands to show helper progress, timing and cost when available.

In the web client, look for these controls.

- **Thread list**: new chat, search, filters (*This notebook*, *All*, *Archived*), and threads grouped
  as Pinned, Today, Yesterday, Previous 7 days, Previous 30 days and Older. A new chat reuses an
  untouched chat of this notebook if there is one. In the narrow layout the list becomes a dropdown.
- **Messages**: yours as bubbles with Edit and Copy; replies as prose with the model's name, a copy
  button on each code block, and Regenerate. Replies are rendered with the app's Markdown
  (`src/lib/markdown.ts`): [[KaTeX|katex]] maths, code highlighting, the colour vocabulary the AI is taught
  (`[text]{.red}`, highlighter colours) and callout boxes. A reply can also include small interactive
  widgets, run in a sandboxed frame.
- **Composer**: grows as you type; Enter sends, Shift+Enter makes a new line, Esc stops a running
  reply when the box is empty. Drafts are saved per thread on the device. Attach images and PDFs by
  pasting, dropping or the + button. Toggles for web search and running code; the model picker; the
  context chip.
- **Status lines** say why nothing is happening: "Waiting for the bridge on your Mac", "Queued after
  the previous reply", signed out, offline.
- **Cost**: each turn can show what it would have cost through the provider's paid API
  (`src/lib/chat-cost.ts`), as a guide to how much the subscription is saving.

### Context

The context chip controls the material included with this turn. In the Mac app,
`mac/PadSyncMac/Chat/NotebookContextPicker.swift` distinguishes a page, the visible
screen, selected pages and a selection. Screen context can come from the following
iPad viewport or the Mac's own view. Check the label and Preview attachments.
A hidden solution can be included by a separate switch.

An iPad prompt uses a recent `chatfocus-` row to find an open chat. Its `chatping-`
row tells the computer which conversation to show. These are synced hints. The
turn itself lives in the chat API. If the answer exists in another thread, check
the notebook id and the age of the focus row before investigating the provider.
See [The iOS app](#md-the-ios-app) for offline delivery.

### Sessions: how the AI remembers the conversation

![A successful resume sends the new message and files. A failed resume starts a new session with the newest 60,000 characters of history at most.](figures/resume-history.svg)

For a regular resumable run, the bridge uses the provider's saved session.

1. **Resume.** If the thread's saved session belongs to the same agent, the bridge resumes it
   (`claude -p --resume <id>`, `codex exec resume <id>`) and sends only the new message and this
   turn's files.
2. **Otherwise, or if resuming fails** (the session expired, or the turn uses another login), the
   earlier turns go into the prompt as "the conversation so far" (newest kept, cut at 60,000
   characters with a note), and a new session starts. This is retried once at most.
3. The bridge records the new session id on the thread. A routed turn, study pack
   or warm text turn can use a different path. The room's turn history remains the
   shared record when a provider session is unavailable.

### Models and logins

The model picker (`chat/ModelPicker.tsx`) shows what the Mac actually has, from the bridge's catalog
(see [The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs)): models grouped by login, with
search, context sizes, "More models", an **[[effort]]** row limited to what the chosen model supports,
and a field for any model id. Each login shows how much of its plan is used.

A Codex turn runs with `CODEX_HOME` set to the chosen login's folder, so it uses that login's
allowance. If the login is unknown on this Mac, the turn fails with a message rather than silently
using another login. A Codex session lives inside one login's folder, so a turn on a different
login starts a fresh session with the history in its prompt.

### Citations and differences

A reply can contain `[cite:c1]` and a fenced block labelled `padsync-citations`.
`src/lib/citations.ts` resolves these references. The viewer can open a page, a
PDF region, a recording time or an excerpt. For library search and study packs,
`bridge/study-citations.ts` ties source tokens to the excerpts supplied to the
model. An excerpt can remain readable when no notebook page id is available.

A citation tells you what to inspect. A disagreement between models is a
different signal, recorded separately below.

## Sub-agents: the harness

The model you're chatting with is the **[[lead]]**. It can call on other models as
**[[sub-agent]]s**: to check a proof with a model from another family, to split a large task, or to
get a second opinion on an exam-critical question. Any model can be the lead; there's no fixed
reviewer. The bridge runs the commands. The Worker records activity, relays cancellation
and stores follow-up turns.

```
chat turn ─▶ bridge ─▶ lead CLI (claude / codex / agy) ──stdio──▶ harness-mcp.ts
                 │ opens a session                                    │ HTTP with a per-run token
                 ▼                                                    ▼
            HarnessHub ◀──────── list_agents · spawn_agent · wait · … ┘
                 │ enforces the setting, caps and plan limits
                 ▼
            sub-agent CLIs (read-only, each in its own temporary folder)
                 │ status cards as they change              ▲ ids you stopped
                 ▼                                          │
   Worker: job_subtasks ──▶ cards in the chat on the Mac and iPad · Stop ─┘
```

Code: `bridge/harness.ts` (sessions, the pool, the tools), `bridge/harness-tools.ts` (tool
definitions and the guide given to the lead), `bridge/harness-mcp.ts` (the [[MCP|mcp]] server the lead's
CLI starts), `bridge/subagent-policy.ts` (the setting, shared with the app as
`src/lib/subagents.ts`); in the app `chat/Subagents.tsx` (the cards) and `SubagentSettings.tsx`
(Settings → AI models → Sub-agents).

### The lead's tools

| Tool | What it does |
| --- | --- |
| `list_agents` | The models the setting allows, their effort levels, and each login's plan usage. |
| `usage_limits` | Claude and Codex 5-hour and weekly usage with reset times. |
| `spawn_agent` | Starts a sub-agent with a model, effort, title, task, context and files. Returns an id at once. |
| `wait` | Waits up to 240 seconds for some or all sub-agents and returns their answers, plus the minutes left in the lead's run. |
| `check_task`, `cancel_task` | Progress without waiting; stop one. |
| `search_library` | Optional search over matching local course material and visible text from synced notes for the running chat. |
| `study_python` | Optional calculations and plots in a restricted process when Run code is enabled. |
| `verify_quotes` | Code checks that quotes appear word for word in a file. |

The lead's prompt includes a short guide: when to consult (proofs, calculations, exam-critical or
ambiguous questions, large work, or when you ask), to brief sub-agents fully because they don't see
the chat, to prefer a different model family, to check quotes, and to say in its reply whom it asked
and why it decided as it did. In dialogue mode it only consults when asked, since silence is costly
there. Every typed reply's prompt also says when the run is stopped (after 15 minutes; a course step's
after 20), so the AI can plan its work to fit instead of being cut off partway.

The tools are attached per run and never saved into the CLIs' own settings: Claude gets
`--mcp-config`; Codex gets `-c mcp_servers.padsync.*` overrides; Antigravity, which has no per-run
option, gets a configuration file written into the lead's own job folder plus a one-run permission.

### What the bridge enforces, whatever the lead asks

![A lead with two active helpers has one free slot. If both use login A, another helper must use an eligible login with capacity.](figures/helper-capacity.svg)

- **The setting** (`ai.subagents`, synced): which models on which logins, and each one's effort
  range. Unset, every model the chat offers on personal logins is allowed; work logins (`*_work`) are
  off until you allow them. An effort outside the range is moved to the nearest allowed one.
- **Caps**: at most 3 running at once per lead (configurable up to 6) and 6 started per reply (up
  to 12); at most 2 per login and 4 per Mac across all leads.
- **Plan limits**: a login at 98% or more of any window is refused, so the lead picks another.
- **One level, read-only**: sub-agents run with editing and code off, in a fresh folder holding
  copies of only the files the lead passed, with no harness tools of their own.
- **Endings**: when the lead's reply ends, sub-agents it didn't wait for are stopped; stopping the
  turn stops all of them; each times out after 20 minutes. A sub-agent the lead waits for (not a
  background one) is stopped a minute before the lead's own run ends, so it can't outlive the reply
  that needs its answer.

### Figures and callouts

A lead whose chat is about a course (the web adds `course.json` with its code to the bundle) also has
three figure tools, listed with the others in alphabetical order (`bridge/visual-compiler.ts`,
`bridge/harness.ts`):

- `inspect_pdf_page` looks at a page of one of the course's PDFs; called with no asset it lists them.
  Assets are only the PDFs in the course's folder on this Mac, by id: a path out of the folder (`..`,
  an absolute path, a symlink pointing out) is refused.
- `crop_and_annotate_figure` crops a box of a page straight from the PDF's vectors (through
  `bridge/extract.py` and pypdfium2, at up to 300 dpi and 2048 px, the pixel count checked before
  rendering) and draws arrows, boxes, highlights and callouts given as typed JSON, never as SVG. They're
  compiled to a static SVG of allowlisted elements with every label XML-escaped, rasterised with
  `@resvg/resvg-js`, and the picture goes back to the model once so it can check its arrows landed. The
  files (stored under their SHA-256) go back with the answer as `visual/…`, and the reply carries a
  `padsync-figure` block the chat shows as a figure card.
- `emit_page_callout` sends an ephemeral `page_callout` frame through the room: a dismissible card
  beside the page's `[data-concept]` element (`src/lib/page-callout.ts`; on the iPad a floating card,
  `PageCalloutCard.swift`). It floats outside the page, so the page and its ink don't move, and it is
  never stored: the Worker passes it from the bridge's socket to the devices like live ink.

### Cards, stops and background answers

Each sub-agent appears in the chat as a **card** (`Subtask`): model, effort, status, the last lines
of progress and its answer (cut at 20,000 characters for display; the lead gets 60,000). The bridge
posts changed cards to the room (`job_subtasks`), which bumps the turn so devices refetch it even if
the turn has finished. **Stop** on a card marks it in the room; the bridge's next post is answered
with that id, and the bridge stops the sub-agent.

A task started with `background: true` can outlive the first reply. For a regular
background task, the results return to the lead with available original inputs.
A follow-up cannot launch another background chain. A **/study** request has a
different finish. Its study agent writes the pack for the student and the Worker
publishes it in the same thread without another model call. See
[The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs) for the settings
for routing, independent checks and study tools.

### Disagreements

When a sub-agent disagreed with the lead (or another sub-agent) on something that matters, the lead
ends its reply with a fenced `padsync-differences` block (`src/lib/differences.ts`): for each point, the
sentence of the reply it concerns, what each side said, what was decided, and what that decision rests
on. The chat hides the block, underlines those sentences, and lists the points under the reply.
What a decision rests on is shown as a source, never as a percentage: **In your sources** (a quote
from your files settles it, checked with `verify_quotes`) beats **Models agree**, which beats
**Unchecked**.

### Beyond the chat

The bridge decides which tools a job can use. Typed study tools have their own
eligibility checks. Course concept planning can ask a second model for objectives
and weeks, while role-based processing assigns specific models to stages.
See [Courses and the pipeline](#md-courses-and-the-pipeline).

## Dialogue mode: talking to the AI

Native Mac dialogue uses `mac/PadSyncMac/Chat/MacDialogueEngine.swift` and
`LocalSpeech.swift`. Browser dialogue uses `src/components/chat/useDialogue.ts`
and `useVoice.ts`. They share chat turns but record and play audio differently.

### Where the speech happens

![Native Mac dialogue runs Parakeet locally. Browser dialogue sends audio to Whisper on the Mac bridge. Both send text to chat and can use Kokoro for playback.](figures/voice-paths.svg)

**Spoken reply and visual reference.** On Mac and web, the tutor decides on each turn
whether a reference would help. Recall practice and quick checks usually stay spoken.
A formula, comparison or worked example can appear alongside the narration. The listening
device sends `dialogueVisual` to indicate support. If the tutor adds a reference, a Markdown
rule separates it from speech. Playback and captions stop at the rule, and the transcript
folds when the reference appears. Voice-only turns keep their full transcript visible.

**Native Mac dialogue** uses [[Parakeet|parakeet]] TDT v3 for transcription and [[Kokoro|kokoro]] for replies.
The app starts two local copies of `bridge/transcribe.py` when dialogue opens so each can warm up
independently. After 650 ms of quiet, it passes 16 kHz mono audio through a private pipe. Only the
transcript and selected context go to chat. Replies play sentence by sentence, with the system
voice as a fallback. Ending dialogue stops both workers.

**Browser dialogue and voice attachments** use the bridge on the Mac. The bridge keeps its
models loaded through `bridge/speech.ts` and `bridge/transcribe.py`.

- **Your voice** → text with [[Whisper|whisper]] ([[speech to text|stt]]), given a hint of the words you're studying.
  The transcript is kept verbatim, hesitations and self-corrections included, so the tutor can hear
  a hedged guess: the hint is wrapped in a short prompt that sounds like someone thinking aloud
  (Whisper copies its prompt's style), capped near 120 tokens; each turn is decoded on its own
  (`condition_on_previous_text=False`) and, when it fits one 30-second window, without timestamps.
- **Lecture recordings** → text with [[Parakeet|parakeet]], which also gives word timings. This runs on a
  separate worker so transcribing an hour of lecture never delays a conversation.
- **The AI's reply** → voice with [[Kokoro|kokoro]] ([[text to speech|tts]]).

The browser records your voice, detects when you stop talking ([[VAD|vad]]: 700 ms of quiet ends your
turn), and sends the recording as an attachment. The speech worker stops after a quiet spell and
starts again on the next turn.

### Measuring the delay

![Measure from speech end to audio start. Separate silence detection, transport, transcription, model delay and playback using trace timestamps.](figures/voice-trace.svg)

For a browser voice turn, inspect the [[latency trace|latency-trace]] in
`src/lib/chat-trace.ts`. The timestamps separate silence detection, connection
time, transcription, model response and audio playback. Native Mac dialogue
transcribes locally, so its path skips the browser's audio upload.

| Step | Stamps |
| --- | --- |
| You stop talking | `client.speech_end` (the last loud moment) |
| The quiet that ends your turn | until `client.recorded` (700 ms) |
| To the Mac | `client.sent` → server → `bridge.claimed` |
| Speech to text | `bridge.transcribe_start` → `bridge.transcribed`, split into waiting and computing |
| The model | `bridge.agent_spawn` → `bridge.agent_first_event` → `bridge.first_text` → `bridge.agent_exit` |
| The first sentence on the device | `client.first_output_seen`, `client.tts_first_sentence` |
| The AI's voice | `client.tts_requested` → `client.tts_fetched` → `client.tts_decoded` → `client.audio_start` |
| Speaking | `client.audio_end`, and silences between sentences, split into "the reply hadn't got that far" and "its voice wasn't ready" |

Clock alignment is only as good as half a round trip, so `causalOffset` tightens it using the turn's
own messages (the device can't see words before the server had them). On a Mac, a turn's *Latency
trace* action draws its stages as bars, and the chat menu's *Copy latency report* summarises every
spoken turn with medians and maximums, ready to paste into a conversation about speeding things up.

### Reducing the wait

In the browser path, gather context while the user talks and warm the speech
worker before the recording arrives. `/api/warm` belongs to the bridge's media
server. Speech input takes priority over queued synthesis. Lecture transcription
has a separate worker. When supported, the model process can start before the
transcript is ready. Playback can start at a clause boundary while later sentences
are still arriving.

Check the selected model and effort when comparing traces. Spoken turns can use
the chat's selection, with overrides in `liveVoice`. For a reproducible comparison
inspect `scripts/two-device/dialogue-benchmark.mjs` and keep the input, device
and model constant. A cold speech worker can dominate the first turn.

### Live voice: warm workers and two speeds

Spoken turns have two execution paths in `bridge/live-voice.ts`.

- **Tier 1, live voice.** A spoken dialogue turn on Claude goes to a **warm worker**
  (`bridge/voice-pool.ts`): one `claude` process kept running per active notebook section, fed one
  stream-json message per turn on [[stdin]], on the model you picked in the chat, at the
  same [[effort]] as a one-shot spoken turn (the `liveVoice` setting can override either). It starts while your words are still being transcribed, runs in
  a private temporary folder with an empty `.git/HEAD` and `CLAUDE_CODE_DISABLE_CLAUDE_MDS=1` (no
  project's CLAUDE.md gets in), never with `--bare` (that would need an API key instead of your
  login), and is closed after 4.5 minutes idle, when you move to another section, or when the bridge
  stops. If it dies, the next turn starts a new one and replays the last few exchanges to it,
  labelled. On Codex, one `codex app-server` per login (`bridge/codex-app-client.ts`) does the same
  over its JSON-RPC: a read-only thread per section, replies streamed word by word. Before each turn
  the login's plan is checked; under 1% left, the turn goes to a Codex login with room, or ends
  with the reason. Anything that stops a warm worker before it says a word sends the turn the
  one-shot way instead, so you hear no difference.
- **One-shot turns.** Antigravity, a disabled live voice pool and a lead that
  needs helper tools use a fresh run. Typed Codex chat has an independent
  opt-in warm path in `bridge/study-chat.ts`. It requires plain text without
  notebook context, attachments, code, web search or library search.

![Two voice turns share an identical prefix for the same section. File paths, notes and speech follow it so changing them leaves the prefix intact.](figures/voice-prefix.svg)

**Prompt order for the cache.** A spoken turn's prompt is built in two parts (`dialogueParts` in
`bridge/lib.ts`): a **static prefix** — the role and the dialogue rules, then the page's own text
(`notebook.md` and the like, sorted by path) — and a **dynamic tail**: where the job's files are,
`study.md`, notes for this turn, and what you said, last. Nothing that changes from turn to turn
(times, temporary folder names, counters) comes before the tail, so the prefix is byte-identical
across turns and the provider's prompt cache keeps it; the harness lists its [[MCP|mcp]] tools in
alphabetical order for the same reason. The bridge logs each warm turn's input, cache-read and
cache-write token counts.

**Pictures of your handwriting only when they say something new.** A spoken turn sends the page as
text; a picture of the part of the section on screen (at most 1600 px on its longer side) goes too
only on the first turn about that section in a dialogue, when its ink changed since the last picture
(the section's stroke and note revision), or when typed words point at the writing. The decision is
`InkGate` in `src/components/chat/useDialogue.ts`. The warm worker keeps the last picture in its
conversation; when your spoken words point at the writing ("look at what I wrote") and nothing new
was sent, the bridge tells the model to use that picture, or, if it has none, to ask you.

### Subtitles on listening devices

A sentence appears as soon as it's known, unlit, before its audio is fetched; once it plays, each word
lights up as it is said. Kokoro gives no word timings, so they're estimated from word length with
pauses after punctuation (the iPad uses the same estimate). The timing is sent as a `dialogue`
[[frame]] through the room, so the iPad shows the subtitles in step with the Mac's voice; the synced
row is for a device that looks later.

## Lectures

The **Lecture** tab plays lecture recordings from Lectern, a separate lecture library on the Mac
(`~/Lectern/library`), with skipped cuts and pauses, automatic speed, karaoke subtitles, chapters,
worked examples and a transcript (`src/components/lecture/`). Progress is shared with Lectern's own
player.

The bridge serves the library on `127.0.0.1:4749` (`bridge/lectern.ts`) and makes it reachable from
any device through a [[Cloudflare tunnel|cloudflare-tunnel]]. A quick tunnel gets a new random address each start,
which the bridge reports to `/api/bridge/lectern` so the app finds it; a named tunnel gives a fixed
address (`"lectern": { "tunnel": { "name": …, "hostname": … } }` in `bridge.json`). Every request
needs a 12-hour ticket from `/api/lectern`, signed with the bridge token's hash, so knowing the
tunnel's address opens nothing, and revoking the token stops lectures too. Videos stream from the Mac
through Cloudflare's network and aren't stored there. The same server lets the Sources page open a
course's files.

Setup: `brew install cloudflared`, then restart the bridge. `"lectern": false` turns it off.
