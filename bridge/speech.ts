// Speech on this Mac: runs bridge/transcribe.py as a long-lived worker, so the models stay loaded
// between turns: your voice (Whisper large-v3-turbo, with a hint of the words you're studying),
// lecture recordings (Parakeet, with times) and the AI's voice (Kokoro). Started with the bridge,
// stopped after a quiet spell, started again on the next turn. Erasable TypeScript only (see lib.ts).

import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Pinned so a bridge restart never picks up an untested release. */
const PACKAGES = ["parakeet-mlx==0.7.0", "mlx-whisper==0.4.3", "mlx-audio==0.6.9", "misaki[en]==0.9.4"];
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

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "transcribe.py");

export interface SpeechOptions {
  uvBin?: string;
  /** Your voice: a Hugging Face MLX Whisper (or Parakeet) model; default mlx-community/whisper-large-v3-turbo. */
  model?: string;
  /** The AI's voice: a Kokoro voice (default af_heart); `false` turns speech synthesis off. */
  voice?: string | false;
  log?: (...a: unknown[]) => void;
}

/** A sentence of a timed transcription: start and end in seconds. */
export type Segment = [number, number, string];
type Reply = { text?: string; segments?: Segment[]; words?: Segment[]; audio?: string };
type Pending = { resolve(r: Reply): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> };

/** `uv`'s version, or null when it is not installed. */
export function uvVersion(uvBin = "uv") {
  const r = spawnSync(uvBin, ["--version"], { encoding: "utf8", timeout: 15_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/** One line of the worker's output. */
export function parseWorkerLine(line: string): { ready: true; seconds?: number } | { id: string; text?: string; error?: string; segments?: Segment[]; words?: Segment[]; audio?: string } | null {
  try {
    const v = JSON.parse(line);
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
  private next = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;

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
      let buf = "";
      child.stdout.on("data", (d: Buffer) => {
        buf += d.toString();
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const msg = parseWorkerLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
          if (!msg) continue;
          if ("ready" in msg) {
            clearTimeout(timer);
            log(`speech: model ready in ${((Date.now() - started) / 1000).toFixed(1)}s`);
            resolve();
            continue;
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

  /** The text of the audio file at `path` (any format ffmpeg reads). */
  async transcribe(path: string, signal?: AbortSignal, prompt?: string): Promise<string> {
    return (await this.request({ path, ...(prompt ? { prompt: prompt.slice(0, 800) } : {}) }, signal, TRANSCRIBE_TIMEOUT_MS)).text ?? "";
  }

  /** The AI's voice: `text` spoken as a WAV (24 kHz mono), or null when speech synthesis is off. */
  async speak(text: string, signal?: AbortSignal): Promise<Buffer | null> {
    if (this.opts.voice === false) return null;
    const r = await this.request({ speak: text.slice(0, 2000) }, signal, SPEAK_TIMEOUT_MS);
    return r.audio ? Buffer.from(r.audio, "base64") : null;
  }

  /** A whole recording, sentence by sentence and word by word with times (a lecture: about a minute an hour once warm). */
  async transcribeTimed(path: string, signal?: AbortSignal): Promise<{ segments: Segment[]; words: Segment[] }> {
    const r = await this.request({ path, timed: true }, signal, LECTURE_TIMEOUT_MS);
    return { segments: r.segments ?? [], words: r.words ?? [] };
  }

  private async request(body: Record<string, unknown>, signal: AbortSignal | undefined, timeoutMs: number): Promise<Reply> {
    if (this.idle) clearTimeout(this.idle);
    try {
      await this.start();
      const child = this.child;
      if (!child) throw new Error("speech worker is not running");
      signal?.throwIfAborted();
      const id = String(++this.next);
      return await new Promise<Reply>((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error("transcription timed out"));
        }, timeoutMs);
        this.pending.set(id, { resolve, reject, timer });
        signal?.addEventListener("abort", () => {
          if (!this.pending.delete(id)) return;
          clearTimeout(timer);
          reject(signal.reason instanceof Error ? signal.reason : new Error("cancelled"));
        }, { once: true });
        child.stdin.write(JSON.stringify({ id, ...body }) + "\n");
      });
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
