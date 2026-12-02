import { lecternHost } from "./lectern";

// Dialogue mode's voice (src/lib/dialogue.ts): the AI's sentences spoken by Kokoro on the Mac
// (bridge/speech.ts, served at /api/speak beside the lectures), played through one audio output
// that stays open for the whole conversation. The browser's own speech opened and closed the output
// for every sentence, which popped; here each sentence is fetched as soon as it is known, decoded,
// and faded in and out on the same output, so sentences follow each other without a click.

/** Fades at each end of a sentence: long enough to hide a click, short enough not to be heard. */
const FADE_S = 0.012;

/** A sentence of the Mac's voice, with where the Mac's time went (its Server-Timing). */
export interface FetchedSpeech {
  wav: ArrayBuffer;
  /** Waiting for the speech worker (starting it, or busy with a transcription or another sentence). */
  waitMs?: number;
  /** Kokoro making the sentence (0 when it was made ahead). */
  synthMs?: number;
  /** The Mac made it ahead, as the model wrote it. */
  early?: boolean;
}

/** `wait;dur=3, synth;dur=240, early` → durations by name (0 for a name without one). */
export function parseServerTiming(header: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of (header ?? "").split(",")) {
    const [name, ...params] = part.trim().split(";");
    const dur = params.map((p) => p.trim().match(/^dur=([\d.]+)$/)?.[1]).find(Boolean);
    if (name) out[name] = dur ? Number(dur) : 0;
  }
  return out;
}

/** A sentence as a WAV from the Mac's voice, or null when the Mac can't speak (no bridge, speech off). */
export async function fetchSpeech(text: string, signal?: AbortSignal): Promise<FetchedSpeech | null> {
  const host = await lecternHost().catch(() => null);
  if (!host) return null;
  const r = await fetch(`${host.url}/api/speak?text=${encodeURIComponent(text)}`, { headers: { authorization: `Bearer ${host.ticket}` }, cache: "no-store", signal }).catch(() => null);
  if (!r?.ok) return null;
  const t = parseServerTiming(r.headers.get("server-timing"));
  return { wav: await r.arrayBuffer(), waitMs: t.wait, synthMs: t.synth, early: "early" in t };
}

/** When each step of saying one sentence happened (epoch ms), for the latency trace (src/lib/chat-trace.ts). */
export interface SentenceTiming {
  /** Asked the Mac for it. */
  requested: number;
  /** Its audio arrived. */
  fetched?: number;
  /** Decoded and ready to play. */
  decoded?: number;
  /** Began to play. */
  started?: number;
  waitMs?: number;
  synthMs?: number;
  early?: boolean;
}

export class VoiceStream {
  private ctx: AudioContext | null = null;
  private ready = new Map<string, Promise<AudioBuffer | null>>();
  private timings = new Map<string, SentenceTiming>();
  private playing = new Set<{ src: AudioBufferSourceNode; gain: GainNode }>();
  private abort = new AbortController();

  constructor(private fetchWav: (text: string, signal?: AbortSignal) => Promise<FetchedSpeech | null> = fetchSpeech) {}

  private context() {
    this.ctx ??= new AudioContext();
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  /** Starts fetching and decoding a sentence now, so it is ready when its turn comes. */
  prefetch(text: string): Promise<AudioBuffer | null> {
    let p = this.ready.get(text);
    if (!p) {
      const ctx = this.context();
      const timing: SentenceTiming = { requested: Date.now() };
      this.timings.set(text, timing);
      p = this.fetchWav(text, this.abort.signal)
        .then(async (got) => {
          if (!got) return null;
          Object.assign(timing, { fetched: Date.now(), waitMs: got.waitMs, synthMs: got.synthMs, early: got.early });
          const buf = await ctx.decodeAudioData(got.wav);
          timing.decoded = Date.now();
          return buf;
        })
        .catch(() => null);
      this.ready.set(text, p);
    }
    return p;
  }

  /**
   * Plays a sentence; resolves true once it has been said, false when the Mac's voice couldn't
   * say it (the caller falls back to the browser's speech) or it was cancelled. `onStart` hears
   * when it began to play, with how it got there.
   */
  async play(text: string, onStart?: (timing: SentenceTiming) => void): Promise<boolean> {
    const signal = this.abort.signal;
    const buf = await this.prefetch(text);
    const timing = this.timings.get(text);
    this.ready.delete(text);
    this.timings.delete(text);
    if (!buf || signal.aborted) return false;
    const ctx = this.context();
    const src = ctx.createBufferSource();
    src.buffer = buf;
    const gain = ctx.createGain();
    src.connect(gain).connect(ctx.destination);
    const t = ctx.currentTime + 0.01;
    const end = t + buf.duration;
    const fade = Math.min(FADE_S, buf.duration / 4);
    gain.gain.setValueAtTime(0, t);
    gain.gain.linearRampToValueAtTime(1, t + fade);
    gain.gain.setValueAtTime(1, end - fade);
    gain.gain.linearRampToValueAtTime(0, end);
    const entry = { src, gain };
    this.playing.add(entry);
    return new Promise((resolve) => {
      src.onended = () => {
        this.playing.delete(entry);
        src.disconnect();
        gain.disconnect();
        resolve(!signal.aborted);
      };
      src.start(t);
      if (timing) onStart?.({ ...timing, started: Date.now() + 10 });
    });
  }

  /** Stops at once (with a fade, so even an interruption doesn't click) and forgets what was fetched. */
  cancel() {
    this.abort.abort();
    this.abort = new AbortController();
    this.ready.clear();
    this.timings.clear();
    const ctx = this.ctx;
    if (!ctx) return;
    for (const { src, gain } of this.playing) {
      gain.gain.cancelScheduledValues(ctx.currentTime);
      gain.gain.setValueAtTime(gain.gain.value, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + FADE_S);
      try {
        src.stop(ctx.currentTime + FADE_S + 0.005);
      } catch {}
    }
  }

  close() {
    this.cancel();
    void this.ctx?.close();
    this.ctx = null;
  }
}
