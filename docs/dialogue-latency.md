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
| The quiet that ends your turn | `client.speech_end` → `client.recorded` (VAD hang, 900 ms) | device |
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

## Not done yet

- **The model starting up**: each turn starts the agent's CLI afresh (`agent_spawn` →
  `agent_first_event`). Keeping one warm per dialogue would save that, but the CLI's sessions are
  tied to the job's folder.
- **Getting to the Mac**: the recording goes to padSync, then to the bridge's next claim.
- **Speaking straight from the Mac**: with the voice made on the Mac, the Mac (the default speaker)
  could play it without the round trip through padSync and the device.
