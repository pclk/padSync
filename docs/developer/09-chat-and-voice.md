# Chat, sub-agents and voice

The chat is where you talk to the AI on the Mac. It is meant to be complete enough that you never
need another chat app: many threads, history, streaming replies, editing and regenerating,
attachments, context from the notebook, model choice and search. On top of it sit **sub-agents**
(the chat's model consulting other models), **dialogue mode** (a spoken conversation), and the
**Lecture** tab.

Code: `src/components/chat/` (the UI, with `useChat.ts` and `useDialogue.ts`), `src/lib/chat-api.ts`
(typed API calls), `src/lib/chat-types.ts` (types shared by the server and the UI),
`worker/src/api/chat.ts`, and on the Mac `bridge/padsync-bridge.ts`, `bridge/lib.ts`,
`bridge/harness*.ts` and `bridge/speech*.ts`.

## Threads and turns

A thread belongs to a notebook (or to none). Each message you send is a **turn**, stored as a
[[job]] of kind `chat`: the question is your message, the output is the reply. Reusing jobs means a
chat turn gets everything jobs already have: claiming, streaming, cancellation, input uploads,
heartbeats and returned files.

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

While a reply is running, the open chat asks for updates often (every 0.6 s, fewer when the room's
socket tells it something changed), but each request moves only new text: it sends the time of its
last update and, for each running turn, how many characters it already has, and the server returns
only turns updated since then and only the text after those lengths. `mergeTurns` stitches the
pieces back together and ignores duplicates or out-of-order replies. When nothing is running, the
chat checks every 15 seconds or so, and nothing runs while the tab is hidden. Only one request per
thread is ever in flight.

**Thinking** is streamed separately from the answer. While the agent thinks, the chat shows it in
grey; once the answer starts, it folds into "Thought for N s". Text the agent writes before using a
tool ("Let me check…") is moved into the thinking, so the answer reads cleanly.

### The interface

On the Mac, check the context preview and attachments before sending. Set the model, account
and effort for the next question. After sending, the message details show the context that was
actually sent. Open a citation to jump to its notebook page, inspect a highlighted PDF region
or open a recording at the cited time. Close the source to return to the conversation. The activity line expands to show helper progress, timing and cost when available.

- **Thread list**: new chat, search, filters (*This notebook*, *All*, *Archived*), and threads grouped
  as Pinned, Today, Yesterday, Previous 7 days, Previous 30 days and Older. A new chat reuses an
  untouched chat of this notebook if there is one. In the narrow layout the list becomes a dropdown.
- **Messages**: yours as bubbles with Edit and Copy; replies as prose with the model's name, a copy
  button on each code block, and Regenerate. Replies are rendered with the app's Markdown
  (`src/lib/markdown.ts`): [[katex]] maths, code highlighting, the colour vocabulary the AI is taught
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

The chip above the composer picks what goes with the message (the same controls as in
[The Mac bridge and AI jobs](#md-the-mac-bridge-and-ai-jobs)). "This section" means the page the iPad
is on while the iPad is in this notebook, otherwise the Mac's own current page. While you type, the
page the next message will include is marked with a tinted band in the notebook.

### Sessions: how the AI remembers the conversation

The bridge keeps each thread's conversation in the agent's own session:

1. **Resume.** If the thread's saved session belongs to the same agent, the bridge resumes it
   (`claude -p --resume <id>`, `codex exec resume <id>`) and sends only the new message and this
   turn's files.
2. **Otherwise, or if resuming fails** (the session expired, or the turn uses another login), the
   earlier turns go into the prompt as "the conversation so far" (newest kept, cut at 60,000
   characters with a note), and a new session starts. This is retried once at most.
3. The new session id is captured from the agent's output stream and stored on the thread.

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

- **Citations** (`src/lib/citations.ts`): a reply can cite with `[cite:c1]` and end with a
  ` ```padsync-citations ` block mapping each id to an anchor: a slide, a region of a PDF page, a
  moment in a recording, or a notebook page. Tapping one opens the source at that spot
  (`CitationViewer.tsx`).
- **Differences**: see sub-agents, below.

## Sub-agents: the harness

The model you're chatting with is the **[[lead]]**. It can call on other models as
**[[sub-agent]]s**: to check a proof with a model from another family, to split a large task, or to
get a second opinion on an exam-critical question. Any model can be the lead; there's no fixed
reviewer. Everything runs on the Mac; the Worker only stores the sub-agents' status cards and passes
on a Stop.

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
definitions and the guide given to the lead), `bridge/harness-mcp.ts` (the [[mcp]] server the lead's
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

A sub-agent started with `background: true` can outlive the reply. When the last background one
finishes, the bridge posts their answers as a **follow-up turn** in the same thread with
`subagent-results.md` attached; the lead reads them and tells you what changes. A follow-up can't
start background sub-agents itself, so the chain ends there.

### Disagreements

When a sub-agent disagreed with the lead (or another sub-agent) on something that matters, the lead
ends its reply with a ` ```padsync-differences ` block (`src/lib/differences.ts`): for each point, the
sentence of the reply it concerns, what each side said, what was decided, and what that decision rests
on. The chat hides the block, underlines those sentences, and lists the points under the reply.
What a decision rests on is shown as a source, never as a percentage: **In your sources** (a quote
from your files settles it, checked with `verify_quotes`) beats **Models agree**, which beats
**Unchecked**.

### Beyond the chat

Flashcard chats, questions and dialogue are chat turns, so they get the same tools. The course
pipeline's concept step uses a recipe: one sub-agent from another family lists the course's
objectives and weeks without seeing the lead's draft, and the lead reconciles the two. Processing
sources (many small calls) and study-record updates don't use sub-agents. Deterministic checks (quote
checks, solution pairing) run after the lead whatever it decided.

## Dialogue mode: talking to the AI

Dialogue mode (`chat/useDialogue.ts`, `useVoice.ts`) turns the chat into a spoken conversation. You
talk; the AI answers aloud, with subtitles that light up word by word.

### Where the speech happens

**Spoken reply and visual reference.** On Mac and web, the tutor decides on each turn
whether a reference would help. Recall practice and quick checks usually stay spoken.
A formula, comparison or worked example can appear alongside the narration. The listening
device sends `dialogueVisual` to indicate support. If the tutor adds a reference, a Markdown
rule separates it from speech. Playback and captions stop at the rule, and the transcript
folds when the reference appears. Voice-only turns keep their full transcript visible.

**Native Mac dialogue** uses [[parakeet]] TDT v3 for transcription and [[kokoro]] for replies.
The app starts two local copies of `bridge/transcribe.py` when dialogue opens so each can warm up
independently. After 650 ms of quiet, it passes 16 kHz mono audio through a private pipe. Only the
transcript and selected context go to chat. Replies play sentence by sentence, with the system
voice as a fallback. Ending dialogue stops both workers.

**Browser dialogue and voice attachments** use the bridge on the Mac. The bridge keeps its
models loaded through `bridge/speech.ts` and `bridge/transcribe.py`.

- **Your voice** → text with [[whisper]] ([[stt]]), given a hint of the words you're studying.
  The transcript is kept verbatim, hesitations and self-corrections included, so the tutor can hear
  a hedged guess: the hint is wrapped in a short prompt that sounds like someone thinking aloud
  (Whisper copies its prompt's style), capped near 120 tokens; each turn is decoded on its own
  (`condition_on_previous_text=False`) and, when it fits one 30-second window, without timestamps.
- **Lecture recordings** → text with [[parakeet]], which also gives word timings. This runs on a
  separate worker so transcribing an hour of lecture never delays a conversation.
- **The AI's reply** → voice with [[kokoro]] ([[tts]]).

The browser records your voice, detects when you stop talking ([[vad]]: 700 ms of quiet ends your
turn), and sends the recording as an attachment. The speech worker stops after a quiet spell and
starts again on the next turn.

### Measuring the delay

The gap between you stopping and the AI starting to speak is what makes a conversation feel natural
or not, so every chat turn carries a **latency trace** (`src/lib/chat-trace.ts`). Each machine
stamps what it saw, in its own clock, aligned to the server's from round trips:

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

### What has been done to shorten it

1. **The Mac voices each sentence as the model writes it**, before the device asks. When the device
   requests a sentence's audio, it's ready or nearly so.
2. **Your voice goes first.** The speech worker serves one request at a time, lowest priority number
   first: your message, then the AI's sentences. Lectures use their own worker.
3. **A short first piece.** The first thing said ends at a clause (a comma, semicolon or dash) once
   it's 24 characters long, so the voice can start before the first sentence is complete.
4. **700 ms of quiet** ends your turn (was 900). Shorter starts cutting people off between phrases.
5. **Low [[effort]] for spoken turns**, whatever the chat's setting. A reply is a few spoken
   sentences; thinking is silence. At medium effort, first words took 4 to 11 seconds.
6. **Context is gathered while you talk**, starting when you start speaking, not after you stop.
7. **The Mac is warned.** When dialogue starts listening and when it hears you speak, the device
   calls the bridge's `/api/warm`: Whisper runs once on silence if it's been idle (the first
   transcription after a quiet spell took 5.9 s, later ones under 1 s), a stopped speech worker
   starts, and the bridge checks for jobs every second for 90 seconds.
8. **The agent starts while your words are still being transcribed**, and receives them on
   [[stdin]] when ready. Claude's first words then come about 0.9 s after its prompt.
9. **Codex skips its reasoning summaries** in dialogue: nobody reads them, and writing them held the
   answer back.
10. **A direct opening.** The prompt asks for a few responsive words first, read aloud while the rest
    is written, and not to announce searches.
11. **Something is said at once.** Short cues are recorded in the Mac's voice when dialogue starts
    and played, once a turn, while nothing of the reply is ready: what the agent is doing ("Let me
    search the web for that", from `bridge/cues.ts` when it starts a tool) or that it's thinking
    ("Hmm, let me think", after 3.5 seconds of silence).
12. **Voice from this Mac, not round the world.** When the device is the Mac running the bridge,
    audio comes from `127.0.0.1` rather than through the tunnel, saving 0.3 to 0.7 seconds per
    sentence. It falls back to the tunnel on any failure.

Where each agent stands, at low effort, from when your words are known:

| | Start-up | First words | Streams the answer |
| --- | --- | --- | --- |
| Claude | 0.2 s, alongside transcription | about 0.9 s | word by word |
| Codex | quick when warm, about 1.9 s cold | about 4.5 s | a whole message at a time |
| Antigravity | 2.6 to 3 s, after transcription | 4 to 11 s | word by word |

Not done yet: ending your turn at the first pause and taking it back if you carry on.

### Live voice: warm workers and two speeds

Chat jobs run at one of two speeds (`bridge/live-voice.ts`):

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
- **Tier 2, background and heavy.** Everything else runs one-shot on the reasoning CLIs as before:
  typed chat, sub-agents (proof checks with `spawn_agent`), the study record's reading,
  diagnostics, transfer practice, solution plans and figure annotation. Antigravity, and a spoken
  turn whose lead has the sub-agent tools, also stay one-shot.

**Prompt order for the cache.** A spoken turn's prompt is built in two parts (`dialogueParts` in
`bridge/lib.ts`): a **static prefix** — the role and the dialogue rules, then the page's own text
(`notebook.md` and the like, sorted by path) — and a **dynamic tail**: where the job's files are,
`study.md`, notes for this turn, and what you said, last. Nothing that changes from turn to turn
(times, temporary folder names, counters) comes before the tail, so the prefix is byte-identical
across turns and the provider's prompt cache keeps it; the harness lists its [[mcp]] tools in
alphabetical order for the same reason. The bridge logs each warm turn's input, cache-read and
cache-write token counts.

**Pictures of your handwriting only when they say something new.** A spoken turn sends the page as
text; a picture of the part of the section on screen (at most 1600 px on its longer side) goes too
only on the first turn about that section in a dialogue, when its ink changed since the last picture
(the section's stroke and note revision), or when typed words point at the writing. The decision is
`InkGate` in `src/components/chat/useDialogue.ts`. The warm worker keeps the last picture in its
conversation; when your spoken words point at the writing ("look at what I wrote") and nothing new
was sent, the bridge tells the model to use that picture, or, if it has none, to ask you.

### Subtitles on every device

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
any device through a [[cloudflare-tunnel]]. A quick tunnel gets a new random address each start,
which the bridge reports to `/api/bridge/lectern` so the app finds it; a named tunnel gives a fixed
address (`"lectern": { "tunnel": { "name": …, "hostname": … } }` in `bridge.json`). Every request
needs a 12-hour ticket from `/api/lectern`, signed with the bridge token's hash, so knowing the
tunnel's address opens nothing, and revoking the token stops lectures too. Videos stream from the Mac
through Cloudflare's network and aren't stored there. The same server lets the Sources page open a
course's files.

Setup: `brew install cloudflared`, then restart the bridge. `"lectern": false` turns it off.
