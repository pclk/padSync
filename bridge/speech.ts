// Speech on this Mac: runs bridge/transcribe.py as a long-lived worker, so the models stay loaded
// between turns: your voice (Whisper large-v3-turbo, with a hint of the words you're studying),
// lecture recordings (Parakeet, with times) and the AI's voice (Kokoro). Started with the bridge,
// stopped after a quiet spell, started again on the next turn. Erasable TypeScript only (see lib.ts).

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Pinned so a bridge restart never picks up an untested release. torch isn't used directly: Kokoro's
 * curated-transformers accepts any version, and 2.16 dropped the `torch.jit.script` it needs, which
 * silenced the AI's voice. LocalSpeech.swift and scripts/prepare-mac-speech.sh list the same ones.
 */
const PACKAGES = ["parakeet-mlx==0.7.0", "mlx-whisper==0.4.3", "mlx-audio==0.6.9", "misaki[en]==0.9.4", "torch==2.15.0"];
const PYTHON = "3.12";
/** The first start downloads the models (~2 GB); later starts load them from the cache in seconds. */
const START_TIMEOUT_MS = 15 * 60_000;
const TRANSCRIBE_TIMEOUT_MS = 2 * 60_000;
/** One sentence of the AI's voice (well under a second once warm). */
const SPEAK_TIMEOUT_MS = 30_000;
/** A lecture recording for the source pipeline: hours of audio, long-form. */
const LECTURE_TIMEOUT_MS = 30 * 60_000;
/** Frees the model's ~2 GB after this long without a voice message. */
const IDLE_MS = 30 * 60_000;
/** A sentence's voice made ahead (prepare) is kept this long for the device to ask for it. */
const EARLY_MS = 2 * 60_000;
const EARLY_MAX = 64;
/** A warm-up (warm) is skipped when the worker did something this recently: it is still hot. */
const WARM_AFTER_MS = 45_000;
/** The worker takes one request at a time, the lowest first: your voice before the AI's. */
const PRIORITY = { transcribe: 0, speak: 1, lecture: 2 };

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "transcribe.py");

export interface SpeechOptions {
  uvBin?: string;
  /** Your voice: a Hugging Face MLX Whisper (or Parakeet) model; default mlx-community/whisper-large-v3-turbo. */
  model?: string;
  /** The AI's voice: a Kokoro voice (default af_heart); `false` turns speech synthesis off. */
  voice?: string | false;
  /**
   * `lectures`: a worker only for lecture recordings, which take minutes and would otherwise hold
   * up dialogue; it loads nothing until the first one. Default `voice`: your voice and the AI's.
   */
  role?: "voice" | "lectures";
  log?: (...a: unknown[]) => void;
}

/** A sentence of a timed transcription: start and end in seconds. */
export type Segment = [number, number, string];
type Reply = { text?: string; segments?: Segment[]; words?: Segment[]; audio?: string; ms?: number };
/**
 * Where a request's time went: `waitMs` before the worker took it up (starting the worker,
 * another request ahead of it: one worker does everything in turn) and `computeMs` the work.
 */
export interface SpeechTiming {
  waitMs: number;
  computeMs: number;
}
/** A sentence of the AI's voice, and how long it took; `early` when it was made ahead (prepare). */
export type Spoken = SpeechTiming & { wav: Buffer; early?: boolean };
type Pending = { resolve(r: Reply): void; reject(e: Error): void; timer?: ReturnType<typeof setTimeout>; sent?(): void };

/** `uv`'s version, or null when it is not installed. */
export function uvVersion(uvBin = "uv") {
  const r = spawnSync(uvBin, ["--version"], { encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** One line of the worker's output. */
export function parseWorkerLine(line: string): { ready: true; seconds?: number } | { id: string; text?: string; error?: string; segments?: Segment[]; words?: Segment[]; audio?: string; ms?: number } | null {
  const s = line.trim();
  if (!s.startsWith("{")) return null;
  try {
    const v = JSON.parse(s);
    if (v?.ready === true) return { ready: true, seconds: typeof v.seconds === "number" ? v.seconds : undefined };
    if (typeof v?.id === "string" && (typeof v.text === "string" || typeof v.error === "string" || typeof v.audio === "string")) return v;
  } catch {
    // Libraries print progress to stdout now and then; it is not a reply.
  }
  return null;
}

export class Speech {
  private opts: SpeechOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private pending = new Map<string, Pending>();
  /** Requests not yet sent to the worker, and the one it is working on (its id). */
  private queue: { prio: number; id: string; line: string }[] = [];
  private inFlight: string | null = null;
  private early = new Map<string, { at: number; voice: Promise<Spoken | null> }>();
  private next = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private usedAt = 0;

  constructor(opts: SpeechOptions = {}) {
    this.opts = opts;
  }

  /** Starts the worker (if it is not running) and resolves once the model is loaded and warm. */
  start(): Promise<void> {
    if (this.ready) return this.ready;
    const log = this.opts.log ?? (() => {});
    const started = Date.now();
    const child = spawn(
      this.opts.uvBin ?? "uv",
      ["run", "--no-project", "--quiet", "--python", PYTHON, ...PACKAGES.flatMap((p) => ["--with", p]), "python", "-I", SCRIPT],
      {
        env: { ...process.env, HF_HUB_DISABLE_TELEMETRY: "1", ...(this.opts.model ? { PADSYNC_SPEECH_MODEL: this.opts.model } : {}),
          ...(this.opts.role === "lectures" ? { PADSYNC_SPEECH_ROLE: "lectures" } : {}),
          ...(this.opts.voice === false ? { PADSYNC_TTS: "0" } : this.opts.voice ? { PADSYNC_TTS_VOICE: this.opts.voice } : {}),
        },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    this.child = child;
    child.stdin.on("error", () => {}); // a dead worker is reported by "exit"
    let stderr = "";
    child.stderr.on("data", (d: Buffer) => (stderr = (stderr + d.toString()).slice(-2000)));
    this.ready = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("the speech model took too long to load"));
        child.kill();
      }, START_TIMEOUT_MS);
      // Buffer raw chunks until a newline arrives so large base64 WAV lines avoid O(n^2) string copying.
      let chunks: Buffer[] = [];
      child.stdout.on("data", (d: Buffer) => {
        chunks.push(d);
        if (d.indexOf(10) < 0) return;
        const text = (chunks.length === 1 ? chunks[0] : Buffer.concat(chunks)).toString("utf8");
        const lines = text.split("\n");
        const tail = lines.pop() ?? "";
        chunks = tail ? [Buffer.from(tail, "utf8")] : [];
        for (const rawLine of lines) {
          const msg = parseWorkerLine(rawLine);
          if (!msg) continue;
          if ("ready" in msg) {
            clearTimeout(timer);
            log(`speech${this.opts.role === "lectures" ? " (lectures)" : ""}: ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
            resolve();
            this.pump();
            continue;
          }
          // The worker is free once it answers, even a request given up on meanwhile.
          if (msg.id === this.inFlight) {
            this.inFlight = null;
            queueMicrotask(() => this.pump());
          }
          const p = this.pending.get(msg.id);
          if (!p) continue;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.error !== undefined) p.reject(new Error(msg.error));
          else p.resolve(msg);
        }
      });
      const fail = (why: string) => {
        clearTimeout(timer);
        const e = new Error(`speech worker ${why}${stderr.trim() ? `: ${stderr.trim().split("\n").at(-1)}` : ""}`);
        reject(e);
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(e);
        }
        this.pending.clear();
        this.queue = [];
        this.inFlight = null;
        if (this.child === child) {
          this.child = null;
          this.ready = null;
        }
      };
      child.on("error", (e) => fail(`could not start (${e.message})`));
      child.on("exit", (code, signal) => fail(`exited (${signal ?? code})`));
    });
    // Nobody may be waiting on a warm-up start; its failure is logged, not thrown.
    this.ready.catch((e: Error) => log(`speech: ${e.message}`));
    return this.ready;
  }

  /** The text of the audio file at `path` (any format ffmpeg reads), and how long it took. */
  async transcribe(path: string, signal?: AbortSignal, prompt?: string): Promise<SpeechTiming & { text: string }> {
    const r = await this.request({ path, ...(prompt ? { prompt: prompt.slice(0, 800) } : {}) }, signal, TRANSCRIBE_TIMEOUT_MS, PRIORITY.transcribe);
    return { text: r.text ?? "", waitMs: r.waitMs, computeMs: r.computeMs };
  }

  /**
   * Gets Whisper ready for a voice message about to come (dialogue heard you start talking):
   * starts a stopped worker, and after a quiet spell runs it once on silence, since the first
   * transcription after one took ~6 s instead of under 1. Skipped while the worker is in use.
   */
  warm() {
    if (Date.now() - this.usedAt < WARM_AFTER_MS || this.opts.role === "lectures") return;
    this.usedAt = Date.now();
    this.request({ warm: true }, undefined, TRANSCRIBE_TIMEOUT_MS, PRIORITY.transcribe).catch(() => {});
  }

  /** The AI's voice: `text` spoken as a WAV (24 kHz mono), or null when speech synthesis is off. */
  async speak(text: string, signal?: AbortSignal): Promise<Spoken | null> {
    if (this.opts.voice === false) return null;
    const key = text.slice(0, 2000);
    const early = this.early.get(key);
    if (early) {
      // Made ahead: the wait is only for the rest of it, if it isn't done yet.
      const asked = Date.now();
      const v = await early.voice;
      if (v) return { ...v, waitMs: Date.now() - asked, computeMs: 0, early: true };
    }
    return this.synthesize(key, signal);
  }

  /**
   * Starts making a sentence's voice now, before the device asks for it (speak): the bridge calls
   * it as the model writes each sentence of a dialogue reply, so the voice is ready, or nearly,
   * by the time the sentence has reached the device.
   */
  prepare(text: string) {
    if (this.opts.voice === false) return;
    const key = text.slice(0, 2000);
    const now = Date.now();
    for (const [k, v] of this.early) if (now - v.at > EARLY_MS || this.early.size >= EARLY_MAX) this.early.delete(k);
    if (this.early.has(key)) return;
    this.early.set(key, { at: now, voice: this.synthesize(key).catch(() => null) });
  }

  private async synthesize(text: string, signal?: AbortSignal): Promise<Spoken | null> {
    const r = await this.request({ speak: text }, signal, SPEAK_TIMEOUT_MS, PRIORITY.speak);
    return r.audio ? { wav: Buffer.from(r.audio, "base64"), waitMs: r.waitMs, computeMs: r.computeMs } : null;
  }

  /** A whole recording, sentence by sentence and word by word with times (a lecture: about a minute an hour once warm). */
  async transcribeTimed(path: string, signal?: AbortSignal): Promise<{ segments: Segment[]; words: Segment[] }> {
    // Its timeout starts when the worker takes it up, not while it waits behind another course's
    // lecture (course jobs run side by side): requests go to the worker one at a time (pump).
    const r = await this.request({ path, timed: true }, signal, LECTURE_TIMEOUT_MS, PRIORITY.lecture);
    return { segments: r.segments ?? [], words: r.words ?? [] };
  }

  /** Sends the next request in line, if the worker is up and free. */
  private pump() {
    const child = this.child;
    if (this.inFlight || !child || !this.queue.length) return;
    // The lowest priority number first; in order of asking within one.
    let at = 0;
    for (let i = 1; i < this.queue.length; i++) if (this.queue[i].prio < this.queue[at].prio) at = i;
    const [next] = this.queue.splice(at, 1);
    this.inFlight = next.id;
    this.pending.get(next.id)?.sent?.();
    child.stdin.write(next.line);
  }

  private async request(body: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number, prio: number): Promise<Reply & SpeechTiming> {
    if (this.idle) clearTimeout(this.idle);
    const asked = Date.now();
    this.usedAt = asked;
    try {
      await this.start();
      if (!this.child) throw new Error("speech worker is not running");
      signal?.throwIfAborted();
      const id = String(++this.next);
      const r = await new Promise<Reply>((resolve, reject) => {
        // The timeout runs from when the worker takes it up, not while it waits in line.
        const p: Pending = {
          resolve,
          reject,
          sent: () => {
            p.timer = setTimeout(() => {
              this.pending.delete(id);
              reject(new Error("transcription timed out"));
            }, timeoutMs);
          },
        };
        this.pending.set(id, p);
        signal?.addEventListener("abort", () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(p.timer);
          this.queue = this.queue.filter((q) => q.id !== id);
          reject(signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
        }, { once: true });
        this.queue.push({ prio, id, line: JSON.stringify({ id, ...body }) + "\n" });
        this.pump();
      });
      const total = Date.now() - asked;
      const computeMs = Math.min(total, Math.max(0, r.ms ?? total));
      return { ...r, waitMs: total - computeMs, computeMs };
    } finally {
      this.idle = setTimeout(() => this.stop(), IDLE_MS);
      this.idle.unref();
    }
  }

  stop() {
    if (this.idle) clearTimeout(this.idle);
    this.child?.kill();
  }
}
