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

// The bridge is reached through its Cloudflare tunnel, from anywhere. When this device is the Mac
// running it (dialogue's usual place), it also answers on 127.0.0.1, which skips the trip out to
// Cloudflare and back: 0.3-0.7 s on every sentence's voice. The tunnel tells the port and the
// bridge's id (/api/warm); the local address is used once it answers with the same id, and dropped
// on the first failure.
let local: { url: string; id: string } | null = null;
const triedLocal = new Set<string>();

async function tryLocal(l: unknown) {
  const { port, id } = (l ?? {}) as { port?: unknown; id?: unknown };
  if (typeof port !== "number" || typeof id !== "string" || local?.id === id || triedLocal.has(id)) return;
  triedLocal.add(id);
  const url = `http://127.0.0.1:${port}`;
  const r = await fetch(`${url}/health`, { cache: "no-store", signal: AbortSignal.timeout(1500) }).catch(() => null);
  const body = (await r?.json().catch(() => null)) as { id?: string } | null;
  if (body?.id === id) local = { url, id };
}

/** A request to the bridge with its ticket, on this Mac when it can be, else through the tunnel; null when there is no bridge. */
async function bridgeFetch(path: string, signal?: AbortSignal): Promise<Response | null> {
  const host = await lecternHost().catch(() => null);
  if (!host) return null;
  const ask = (base: string) => fetch(`${base}${path}`, { headers: { authorization: `Bearer ${host.ticket}` }, cache: "no-store", signal });
  const near = local;
  if (near) {
    const r = await ask(near.url).catch(() => null);
    if (r && r.status !== 401) return r;
    if (signal?.aborted) return null;
    local = null;
  }
  return ask(host.url).catch(() => null);
}

/** A sentence as a WAV from the Mac's voice, or null when the Mac can't speak (no bridge, speech off). */
export async function fetchSpeech(text: string, signal?: AbortSignal): Promise<FetchedSpeech | null> {
  const r = await bridgeFetch(`/api/speak?text=${encodeURIComponent(text)}`, signal);
  if (!r?.ok) return null;
  const t = parseServerTiming(r.headers.get("server-timing"));
  return { wav: await r.arrayBuffer(), waitMs: t.wait, synthMs: t.synth, early: "early" in t };
}

/**
 * What a dialogue turn's agent is busy with after the first `after` (bridge/cues.ts): "search",
 * "look", "consult", "work". Waits on the Mac until there is one or the turn ends; null when the
 * bridge can't say (none, or an older one).
 */
export async function waitCues(jobId: string, after: number, signal: AbortSignal): Promise<{ cues: string[]; done: boolean } | null> {
  const r = await bridgeFetch(`/api/cues?job=${encodeURIComponent(jobId)}&after=${after}`, signal);
  if (!r?.ok) return null;
  const body = (await r.json().catch(() => null)) as { cues?: unknown; done?: unknown } | null;
  return Array.isArray(body?.cues) ? { cues: body.cues.filter((c): c is string => typeof c === "string"), done: body.done === true } : null;
}

let warmedAt = 0;
/**
 * Tells the Mac a voice turn is coming (dialogue heard you start talking, bridge/lectern.ts
 * /api/warm): it wakes Whisper, which ran ~6 s instead of under 1 after a quiet spell, and polls
 * for the turn briskly in case its realtime wake is down. At most every 20 s; nothing waits on it.
 * Its answer says where the bridge is on this Mac, if this is its Mac.
 */
export function warmSpeech() {
  if (Date.now() - warmedAt < 20_000) return;
  warmedAt = Date.now();
  void bridgeFetch("/api/warm")
    .then((r) => r?.json())
    .then((body: { local?: unknown } | undefined) => tryLocal(body?.local))
    .catch(() => {});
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
  /** How long it plays. */
  durationMs?: number;
  waitMs?: number;
  synthMs?: number;
  early?: boolean;
}

export class VoiceStream {
  private ctx: AudioContext | null = null;
  private ready = new Map<string, Promise<AudioBuffer | null>>();
  private timings = new Map<string, SentenceTiming>();
  private playing = new Set<{ src: AudioBufferSourceNode; gain: GainNode }>();
  /** Clips kept for the whole conversation (keep), played as often as they're needed. */
  private kept = new Set<string>();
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

  /** Fetches a clip now and keeps it, so it plays at once, every time (dialogue's spoken cues). */
  keep(text: string) {
    this.kept.add(text);
    void this.prefetch(text);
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
    // A kept clip stays, unless it failed (fetched again next time).
    if (!this.kept.has(text) || !buf) {
      this.ready.delete(text);
      this.timings.delete(text);
    }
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
      onStart?.({ ...(timing ?? { requested: Date.now() }), started: Date.now() + 10, durationMs: Math.round(buf.duration * 1000) });
    });
  }

  /** Stops at once (with a fade, so even an interruption doesn't click) and forgets what was fetched. */
  cancel() {
    this.abort.abort();
    this.abort = new AbortController();
    for (const text of [...this.ready.keys()]) {
      if (this.kept.has(text)) continue;
      this.ready.delete(text);
      this.timings.delete(text);
    }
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
