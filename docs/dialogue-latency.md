# Dialogue latency: from when you stop talking to the AI's voice

Every chat turn carries a latency trace (`src/lib/chat-trace.ts`): each machine stamps what it saw,
and the stamps are kept with the turn in the jobs table, so every turn is a record of where its time
went. A spoken dialogue turn (`src/components/chat/useDialogue.ts`) is traced end to end, through
speech to text, the model and the AI's voice.

## What is recorded

All stamps are epoch ms on the machine's own clock, aligned to the server's from round trips;
names ending `_ms` are durations, `_count` counts.

| Step | Stamps | Where |
| --- | --- | --- |
| You stop talking | `client.speech_end` (the last loud moment, not when the VAD noticed) | device |
| The quiet that ends your turn | `client.speech_end` → `client.recorded` (VAD hang, 700 ms) | device |
| To the Mac | `client.recorded` → `client.sent` → `server.*` → `bridge.claimed` | all three |
| Speech to text | `bridge.transcribe_start` → `bridge.transcribed`; `bridge.stt_wait_ms` (waiting for the speech worker: starting, or busy) and `bridge.stt_compute_ms` (Whisper itself) | Mac |
| The model | `bridge.transcript_sent` → `bridge.agent_spawn` → `bridge.agent_first_event` → `bridge.first_text` → `bridge.agent_exit` | Mac |
| First sentence on the device | `client.first_output_seen`, `client.tts_first_sentence` (the first whole sentence known) | device |
| The AI's voice | `client.tts_requested` → `client.tts_fetched` → `client.tts_decoded` → `client.audio_start`; `client.tts_wait_ms` and `client.tts_synth_ms` (Kokoro), from the speak endpoint's `Server-Timing` | device, Mac |
| Speaking | `client.audio_end`, `client.sentences_count`; silence between sentences: `client.llm_stall_ms` (the reply hadn't got that far) and `client.tts_stall_ms` (its voice wasn't ready) | device |

The speech worker (`bridge/transcribe.py`) reports `ms`, the work itself, with every reply;
`bridge/speech.ts` takes the rest of the round trip as waiting.

Only the device whose mic is on stamps the voice steps, and only when it speaks itself (Settings
→ dialogue audio, speaker on). A turn spoken on another device's speaker has the trace up to the
first sentence.

## Reading it

Clocks: each machine's offset to the server comes from a round trip, good only to half of it (a
240 ms claim leaves ±120 ms, enough to make a short stage negative). `causalOffset` then narrows it
with the turn's own messages: the bridge's final update can't reach the server before it was sent,
the device can't see words before the server had them. Stages that run beside what the turn waits
for (the response to the device; a spoken turn's finished reply, since its voice starts with the
first sentence) are marked *beside*, speaking the reply *after*, and neither counts in the share.
"Seen" stamps come from whichever reached the device first, a poll or a realtime delta.

- **On a Mac**, a turn's *Latency trace* action shows its stages as bars, and *Voice starts*:
  from when you stopped talking to the AI's voice.
- **The report** (a chat's menu → *Copy latency report*, on a Mac) has, for the chat's spoken turns, *Spoken
  dialogue: from when you stop talking to the AI's voice*: the steps (`voicePipeline`), which
  follow each other and add up to the total, with median, max and share across turns, then each
  turn's line. Paste it into a conversation about speeding replies up.

## What has been done to shorten it

Chosen from the design, before real numbers; each shows in the report, so it can be checked.

1. **The Mac voices each sentence as the model writes it.** The bridge cuts the streaming reply
   into sentences (`bridge/speech-text.ts`, the same code the device uses, so the pieces match)
   and starts each one's voice at once (`Speech.prepare`, up to 12 a reply). When the sentence has
   travelled through padSync to the device and it asks, the voice is ready or nearly: the speak
   endpoint says `early` in its Server-Timing, the trace keeps `client.tts_early_count`, and the
   wait is only for the rest of it. `bridge.voice_ahead` stamps the first one.
2. **Your voice first, lectures apart.** The speech worker takes one request at a time, the
   lowest first: your voice message, then the AI's sentences (`PRIORITY` in `bridge/speech.ts`),
   so the next thing you say never waits behind a long reply's voice. Lecture recordings go to a
   second worker (`role: "lectures"`), which loads nothing until the first one, so transcribing an
   hour of lecture for the pipeline no longer holds up a dialogue. A request's timeout runs from
   when the worker takes it up.
3. **A shorter first piece.** The first thing said ends at a clause (", " "; " ": " " — ") once it
   is 24 characters long, so the voice can start before the whole first sentence is written and
   made. Later pieces are whole sentences.
4. **A shorter quiet to end your turn**: 700 ms (was 900), `VAD_DEFAULTS.hangMs`. Shorter starts
   to cut people off between phrases.
5. **Brief thinking**: a dialogue turn runs at effort `low` unless the chat sets an effort
   (`DIALOGUE_EFFORT` in `bridge/lib.ts`). The reply is a few spoken sentences; thinking is silence.

6. **Low effort, whatever the chat says.** A chat left at medium took 4-11 s to the first words of
   a spoken turn; dialogue turns now always run at `DIALOGUE_EFFORT`, typed turns keep the chat's.
7. **The context is gathered while you talk.** Dialogue starts preparing the turn's context when it
   hears you start (`onSpeechStart` in `chat/Composer.tsx`), not after you stop, where it took 0.5 s
   and once 9.6 s. It is the page as it was when you started talking.
8. **The Mac is warned a turn is coming.** When dialogue starts listening and when it hears you
   start, the device calls the bridge's `/api/warm` (`warmSpeech`): Whisper runs once on silence
   if it has been idle (the first transcription after a quiet spell took 5.9 s, later ones under 1),
   a stopped speech worker starts, and the claim loop polls every second for 90 s (5 s with the
   realtime socket up), so a missed realtime wake costs at most that, not 3 s.

9. **The agent starts while your words are transcribed.** A CLI that reads its prompt from stdin
   is started as soon as the job is claimed and handed the words when Whisper has them
   (`runAgent` takes a prompt still to come): Claude in dialogue reads a stream-json message, which
   it waits for (plain stdin gives up after a few seconds); Codex reads stdin. Antigravity takes
   the prompt as an argument, so it still waits. The transcript goes to padSync beside the agent.
   Measured on this Mac: Claude's first words came 0.9 s after its prompt instead of 1.3 s; Codex's
   start-up was 1.9 s cold, but warm it is quick either way. The trace marks `bridge.prompt_sent`,
   and the report puts the start-up and the transcript *beside* the wait (`agentOrder`).
10. **Codex skips its reasoning summaries** in dialogue (`model_reasoning_summary="none"`): nobody
    reads them, and writing them held the answer back 0.2-1 s.
11. **The prompt asks for a direct opening** (a few words that respond, read aloud while the rest
    is written) and **not to announce a search**, which the device does itself (12).
12. **Something is said at once while the reply takes its time.** The device records short cues in
    the Mac's voice when dialogue starts (`CUE_LINES`, kept in `VoiceStream.keep`, so they play
    instantly) and says one, once a turn, while nothing of the reply is ready to say:
    - **what the agent is doing**: when it starts a tool, the bridge notes a cue (`bridge/cues.ts`:
      the web is "search", your page "look", other models "consult"), and the device, waiting on
      the bridge's `/api/cues`, says "Let me search the web for that";
    - **thinking**: when the reply is still silent 3.5 s after you stopped talking and 2 s after your
      words were heard (`thinkCueAt`), "Hmm, let me think."
    A reply that arrives while a cue plays follows it. The trace stamps `client.cue_start`; the
    report shows when something was first said, a cue or the reply.
13. **The voice from this Mac, not round the world.** When the device is the Mac running the bridge,
    the voice and the cues come from the bridge on 127.0.0.1 (`/api/warm` tells the port and an id
    it checks against `/health`), not through the Cloudflare tunnel: 0.3-0.7 s on every sentence.
    It falls back to the tunnel on any failure. Chrome may ask once to allow access to local
    network devices; Safari refuses it, and keeps the tunnel.
14. **The reply that starts over is said from its start.** Text written before a tool ("Let me
    check…") moves to the thinking and the answer starts afresh; the device kept its old offset and
    skipped the start of the real answer. It now starts over with it, as the bridge's voice-ahead does.

## Subtitles

A sentence shows as soon as it is known, unlit, before its voice is fetched; once it plays, each
word lights up as it is said (`wordStarts`: by length, with pauses after punctuation, since Kokoro
gives no word times; the iPad's `DialogueSubtitleView.wordStarts` matches it). The status carries
`voice: {startAt, durationMs}` on the sync room's clock, so another device lines the words up with
its own `serverNow`. It also goes out as a room frame (`{t: "dialogue"}`, relayed by the Worker),
so the iPad has it at once rather than a sync later; the synced row is for a device that looks later.

## Where each agent stands

From the trace and runs on this Mac, at effort low, from the words being known:

| | Start-up | First words | Streams the answer |
| --- | --- | --- | --- |
| Claude | 0.2 s, beside the transcription | ~0.9 s | word by word |
| Codex | quick when warm, ~1.9 s cold, beside the transcription | ~4.5 s | a whole message at a time |
| Antigravity | 2.6-3 s, after the transcription | 4-11 s (at medium) | word by word |

## Not done yet

- **A faster model for spoken turns.** The model's own first words are now most of the wait, for
  Codex and Antigravity above all. A dialogue model setting (a small, quick model for what is
  spoken, the chat's own for what is typed) would cut it most; within one agent the CLI session
  carries over.
- **Codex streaming.** `codex exec --json` gives the answer only when the message is finished;
  `codex app-server` streams it, and as one long-lived process would also drop the start-up.
- **Antigravity** takes its prompt as an argument, so its 2.6-3 s start-up can't run beside the
  transcription.
- **Ending your turn sooner.** The 700 ms of quiet could be cut by sending at the first pause and
  taking it back if you go on talking.
- **Web search in dialogue**: left as the chat sets it.