# Speech worker for the padSync bridge (bridge/speech.ts starts it with `uv run`). Keeps the models
# loaded on the GPU via MLX, so a turn takes well under a second once warm. Everything runs on this Mac.
#
#   your voice        Whisper large-v3-turbo (mlx-whisper), given the words of what you're studying as
#                     a hint ("prompt"), so course terms come out right
#   lecture recordings NVIDIA Parakeet TDT (parakeet-mlx), with sentence and word times ("timed")
#   the AI's voice    Kokoro-82M (mlx-audio), a WAV per sentence ("speak")
#
# Protocol: one JSON object per line.
#   In:  {"id", "path", "prompt"?}               → {"id", "text"}
#        {"id", "path", "timed": true}           → {"id", "text", "segments": [[start, end, text]…], "words": [[start, end, word]…]}
#        {"id", "wav": "<base64 PCM WAV>"}       → {"id", "text"} (native Mac, in memory)
#        {"id", "speak": "text", "voice"?}       → {"id", "audio": "<base64 WAV, 24 kHz mono 16-bit>"}
#        {"id", "warm": true}                    → {"id", "text": ""} (a turn is coming: run Whisper once)
#   Out: {"ready": true} once warmed up; {"id", "error"} when something fails. Every reply carries
#        "ms": how long the work itself took, so the bridge can tell it from waiting in line.
import base64
import io
import json
import os
import struct
import sys
import tempfile
import time
import wave

VOICE_MODEL = os.environ.get("PADSYNC_SPEECH_MODEL", "mlx-community/whisper-large-v3-turbo")
LECTURE_MODEL = os.environ.get("PADSYNC_LECTURE_MODEL", "mlx-community/parakeet-tdt-0.6b-v3")
TTS_MODEL = os.environ.get("PADSYNC_TTS_MODEL", "prince-canuma/Kokoro-82M")
TTS_VOICE = os.environ.get("PADSYNC_TTS_VOICE", "af_heart")
TTS_RATE = 24000


def say(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def silence(seconds=1.0):
    fd, path = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    with wave.open(path, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(struct.pack(f"<{int(16000 * seconds)}h", *([0] * int(16000 * seconds))))
    return path


def silence_array(seconds=1.0):
    import numpy as np
    return np.zeros(int(16000 * seconds), dtype=np.float32)


def load_fast_audio(path):
    """Loads 16 kHz mono 16-bit PCM WAV directly in ~0.02 ms; falls back to ffmpeg via mlx_whisper."""
    import numpy as np
    if isinstance(path, str) and path.lower().endswith(".wav"):
        try:
            with wave.open(path, "rb") as w:
                if w.getnchannels() == 1 and w.getsampwidth() == 2 and w.getframerate() == 16000:
                    raw = w.readframes(w.getnframes())
                    return np.frombuffer(raw, dtype="<i2").astype(np.float32) * (1.0 / 32768.0)
        except Exception:
            pass
    from mlx_whisper.audio import load_audio
    return load_audio(path)


def wav_bytes(pcm, rate=TTS_RATE):
    """Packs mono 16-bit PCM into a RIFF/WAVE payload without wave.open/BytesIO overhead."""
    data_len = len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", 36 + data_len, b"WAVE", b"fmt ", 16, 1, 1, rate, rate * 2, 2, 16, b"data", data_len,
    )
    return header + pcm


class Models:
    """Each model loads on first use (and the voice ones at start, so the first turn is quick)."""

    def __init__(self):
        self._parakeet = None
        self._kokoro = None
        self.whisper = "whisper" in VOICE_MODEL

    def parakeet(self):
        if self._parakeet is None:
            from parakeet_mlx import from_pretrained
            self._parakeet = from_pretrained(LECTURE_MODEL if self.whisper else VOICE_MODEL)
        return self._parakeet

    def kokoro(self):
        if self._kokoro is None:
            from mlx_audio.tts.utils import load_model
            self._kokoro = load_model(TTS_MODEL)
        return self._kokoro

    def _whisper_audio(self, audio, prompt=None):
        import mlx_whisper
        from mlx_whisper.audio import SAMPLE_RATE
        options = dict(
            path_or_hf_repo=VOICE_MODEL, language="en", initial_prompt=voice_prompt(prompt),
            # Each turn is its own utterance: conditioning on the last window only repeats it.
            condition_on_previous_text=False, temperature=0.0,
        )
        # A held-mic turn fits in one 30 s window, so timestamp tokens buy nothing but drift.
        if len(audio) <= 30 * SAMPLE_RATE:
            options["without_timestamps"] = True
        try:
            r = mlx_whisper.transcribe(audio, **options)
        except TypeError:
            options.pop("without_timestamps", None)
            r = mlx_whisper.transcribe(audio, **options)
        # Verbatim: hesitations and repairs ("um, no, I mean…") are kept for the tutor to hear.
        return r["text"].strip()

    def voice(self, path, prompt=None):
        if not self.whisper:
            return self.parakeet().transcribe(path).text.strip()
        return self._whisper_audio(load_fast_audio(path), prompt)

    def native_voice(self, wav):
        # The native mic already produces mono PCM. Skip a temp file and ffmpeg.
        import mlx.core as mx
        import numpy as np
        from parakeet_mlx.audio import get_logmel
        model = self.parakeet()
        with wave.open(io.BytesIO(wav), "rb") as w:
            if (w.getnchannels(), w.getsampwidth(), w.getframerate()) != (1, 2, model.preprocessor_config.sample_rate):
                raise ValueError("Expected 16 kHz mono PCM")
            pcm = np.frombuffer(w.readframes(w.getnframes()), dtype="<i2")
        audio = mx.array(pcm).astype(mx.float32) / 32768.0
        return model.generate(get_logmel(audio, model.preprocessor_config))[0].text.strip()

    def warm_voice(self, seconds=0.5):
        if self.whisper:
            self._whisper_audio(silence_array(seconds))
            return
        path = silence(seconds)
        try:
            self.voice(path)
        finally:
            os.unlink(path)

    def speak(self, text, voice=None):
        import numpy as np
        chunks = [np.asarray(r.audio, dtype=np.float32) for r in self.kokoro().generate(text=text, voice=voice or TTS_VOICE, speed=1.05, lang_code="a")]
        if not chunks:
            audio = np.zeros(1, dtype=np.float32)
        elif len(chunks) == 1:
            audio = chunks[0]
        else:
            audio = np.concatenate(chunks)
        pcm = (np.clip(audio, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
        return base64.b64encode(wav_bytes(pcm, TTS_RATE)).decode("ascii")

    def warm_up(self):
        # A lectures-only worker (bridge/speech.ts) loads Parakeet on its first recording instead.
        if os.environ.get("PADSYNC_SPEECH_ROLE") == "lectures":
            return
        # The first run of each compiles its Metal kernels; do it before any real turn.
        if os.environ.get("PADSYNC_SPEECH_ROLE") == "native-tts":
            self.speak("Ready.")
            return
        if os.environ.get("PADSYNC_SPEECH_ROLE") == "native":
            self.native_voice(wav_bytes(bytes(32000), 16000))
            return  # Native Kokoro warms independently of the microphone.
        self.warm_voice(1.0)
        if os.environ.get("PADSYNC_TTS") != "0":
            try:
                self.speak("Ready.")
            except Exception as e:  # noqa: BLE001 - no voice is reported per request, not fatal
                sys.stderr.write(f"tts warm-up failed: {e}\n")


# Whisper copies the style of its prompt: a prompt that sounds like someone thinking aloud (fillers,
# a self-correction) keeps the student's own hesitations in the transcript instead of tidying them
# away, and the course words (bridge/lib.ts vocabularyHint) get spelled right. Kept well under
# Whisper's 224-token prompt window (~120 tokens): a long keyword list makes it hallucinate lists.
PROMPT_TERMS_MAX = 320


def voice_prompt(hint):
    terms = (hint or "").strip()
    if len(terms) > PROMPT_TERMS_MAX:
        cut = terms.rfind(",", 0, PROMPT_TERMS_MAX)
        terms = terms[: cut if cut > 0 else PROMPT_TERMS_MAX].strip()
    lead = "Um, okay, so, uh, I think, hmm, no wait, I mean"
    return f"{lead}... we're on {terms}. Right, so, um," if terms else f"{lead}... right, so, um,"


def words_of(result):
    # Tokens are word pieces; a piece starting with a space starts a new word.
    words = []
    for sentence in result.sentences:
        for t in sentence.tokens:
            end = getattr(t, "end", t.start + getattr(t, "duration", 0))
            if not words or t.text.startswith(" ") or not words[-1][2]:
                if t.text.strip():
                    words.append([round(t.start, 2), round(end, 2), t.text.strip()])
            else:
                words[-1][1] = round(end, 2)
                words[-1][2] += t.text
    return words


def main():
    started = time.time()
    models = Models()
    models.warm_up()
    say({"ready": True, "model": VOICE_MODEL, "seconds": round(time.time() - started, 2)})
    for line in sys.stdin:
        try:
            req = json.loads(line)
        except ValueError:
            continue
        t0 = time.perf_counter()
        ms = lambda: round((time.perf_counter() - t0) * 1000)  # noqa: E731
        try:
            if req.get("warm"):
                # After a quiet spell the first transcription ran ~6 s instead of under 1: the
                # weights and kernels had gone cold. Half a second of silence brings them back.
                models.warm_voice(0.5)
                say({"id": req.get("id"), "text": "", "ms": ms()})
            elif "wav" in req:
                text = models.native_voice(base64.b64decode(req["wav"], validate=True))
                say({"id": req.get("id"), "text": text, "ms": ms()})
            elif "speak" in req:
                audio = models.speak(str(req["speak"])[:2000], req.get("voice"))
                say({"id": req.get("id"), "audio": audio, "ms": ms()})
            elif req.get("timed"):
                # Long recordings go in 2-minute windows so memory stays flat.
                result = models.parakeet().transcribe(req["path"], chunk_duration=120, overlap_duration=15)
                say({
                    "id": req.get("id"), "text": result.text.strip(), "ms": ms(),
                    "segments": [[round(x.start, 2), round(x.end, 2), x.text.strip()] for x in result.sentences if x.text.strip()],
                    "words": words_of(result),
                })
            else:
                text = models.voice(req["path"], req.get("prompt"))
                say({"id": req.get("id"), "text": text, "ms": ms()})
        except Exception as e:  # noqa: BLE001 - every failure goes back to the bridge
            say({"id": req.get("id"), "error": str(e)[:500], "ms": ms()})


if __name__ == "__main__":
    main()
