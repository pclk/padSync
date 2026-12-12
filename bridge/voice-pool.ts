// Warm Claude workers for spoken dialogue turns (docs/developer/09-chat-and-voice.md, "Live voice").
// A one-shot `claude -p` per turn pays its start-up (~1 s) and re-reads the whole page every turn.
// Here one `claude` process stays up per active (notebook, section) with stream-json input: each
// turn is one NDJSON user message on its stdin, the reply streams back as text deltas, and the
// conversation (the page included) stays in the process, so the provider's prompt cache holds it.
//
// - At most `maxWorkers` (1) warm: a turn for another section closes the others. A worker idle
//   for `ttlMs` (4.5 min, inside the 5-minute cache) is closed; so is every worker at shutdown.
// - Each runs in its own private (0700) temp folder holding an empty `.git/HEAD`, so Claude Code
//   doesn't walk up into a project and load its CLAUDE.md, and with CLAUDE_CODE_DISABLE_CLAUDE_MDS=1.
// - Subscription login only: never `--bare` (it wants ANTHROPIC_API_KEY and skips claude.ai auth).
// - A worker that dies (or expired) is started again transparently: the first message repeats the
//   byte-identical static prefix and replays the last few turns, labelled, before the new one.
// - The stream is read defensively: unknown events and subtypes are ignored.
// - Before each turn the login's plan is checked; under 1% left the turn is refused with
//   VoiceQuotaError so the caller can use another provider or say why.
//
// Erasable TypeScript only (see lib.ts).

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeLine } from "./lib.ts";

/** Idle time after which a warm worker is closed: inside the provider's 5-minute prompt cache. */
export const VOICE_TTL_MS = 270_000;
/** How many earlier turns a restarted worker is shown. */
export const REPLAY_TURNS = 6;
/** A login with less than this share of its plan left takes no more voice turns. */
export const MIN_LEFT_PERCENT = 1;

export class VoiceQuotaError extends Error {
  account: string;
  left: number;
  constructor(account: string, left: number) {
    super(`${account} has ${left.toFixed(1)}% of its plan left: not enough for a voice turn.`);
    this.name = "VoiceQuotaError";
    this.account = account;
    this.left = left;
  }
}

/**
 * Flags of `claude` this pool uses that older versions may lack, checked once from `--help` when the
 * first worker starts (not at bridge start-up: it would hold the bridge up). Verified on Claude
 * Code 2.1.332, which has both. `--include-partial-messages` is always passed (the one-shot path
 * has long relied on it).
 */
export const OPTIONAL_FLAGS = ["--exclude-dynamic-system-prompt-sections", "--no-session-persistence"] as const;

export function probeClaudeFlags(bin = "claude", timeoutMs = 10_000): Promise<Set<string>> {
  return new Promise((resolve) => {
    let out = "";
    let child: ChildProcess;
    try {
      child = spawn(bin, ["--help"], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      return resolve(new Set());
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c) => (out += c));
    child.stderr?.on("data", (c) => (out += c));
    child.on("error", () => resolve(new Set()));
    child.on("close", () => {
      clearTimeout(timer);
      resolve(new Set(OPTIONAL_FLAGS.filter((f) => out.includes(f))));
    });
  });
}

/**
 * The worker's arguments. Optional flags missing from this Claude Code are left out (a warm worker
 * still works without them, only with less caching or saved sessions). Never `--bare`.
 */
export function voiceWorkerArgs(o: { model?: string; effort?: string; mcpConfig: string; flags?: Set<string> }): string[] {
  const has = (f: string) => !o.flags || o.flags.has(f);
  return [
    "-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--include-partial-messages",
    // The chat's own model and effort: none given means the CLI's default, as on the one-shot path.
    ...(o.model ? ["--model", o.model] : []),
    ...(o.effort ? ["--effort", o.effort] : []),
    // Read only: the page comes in the messages; Read is there for a file named in the tail.
    "--tools", "Read", "--allowedTools", "Read",
    "--disallowedTools", "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "WebSearch",
    "--strict-mcp-config", "--mcp-config", o.mcpConfig,
    ...(has("--no-session-persistence") ? ["--no-session-persistence"] : []),
    // Keeps the CLI's own system prompt free of per-run sections (cwd, date…), so it caches too.
    ...(has("--exclude-dynamic-system-prompt-sections") ? ["--exclude-dynamic-system-prompt-sections"] : []),
  ];
}

export interface VoiceImage {
  mime: string;
  base64: string;
}

export interface TokenUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface VoiceTurn {
  /** One warm worker per key: the notebook and section (and login and model). */
  key: string;
  /** The turn's static prefix (lib.ts dialogueParts): sent once per worker. */
  prefix: string;
  /** The turn's dynamic tail: sent every turn. */
  tail: string;
  /** What the student said, for replaying the conversation to a restarted worker. */
  said: string;
  /** The chat's earlier turns, replayed to a new worker when the pool has none of its own for the key. */
  seed?: Exchange[];
  images?: VoiceImage[];
  /** The login, for the plan check. */
  account: string;
  model?: string;
  effort?: string;
  env?: NodeJS.ProcessEnv;
  onText?: (full: string) => void;
  onTool?: (name: string) => void;
  /** Every line the CLI prints (bridge/usage.ts reads rate limits from them). */
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface VoiceResult {
  status: "done" | "error" | "cancelled";
  output: string;
  error?: string;
  usage?: TokenUsage;
  /** The worker had to be started for this turn (cold, expired, crashed or another section). */
  started: boolean;
  /** It was started again after dying mid-turn. */
  respawned?: boolean;
  /** This worker has seen a picture of the handwriting in this conversation. */
  sawImage: boolean;
}

/** What the pool needs to start a process: node's spawn by default, a fake in tests. */
export type SpawnFn = (bin: string, args: string[], o: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcess;

export interface VoicePoolOptions {
  bin?: string;
  /** Arguments put before the worker's own (tests run a script with node). */
  prefixArgs?: string[];
  spawn?: SpawnFn;
  ttlMs?: number;
  maxWorkers?: number;
  model?: string;
  effort?: string;
  /** Optional flags this Claude Code has: a set, or a check run once before the first worker (probeClaudeFlags). All assumed when absent. */
  flags?: Set<string> | (() => Promise<Set<string>>);
  /** Share of a login's plan left now (0–100), undefined when unknown (bridge/usage-windows.ts leftNow). */
  leftPercent?: (account: string) => number | undefined;
  log?: (s: string) => void;
  root?: string;
}

export interface Exchange {
  said: string;
  reply: string;
}

interface Worker {
  key: string;
  prefixHash: string;
  child: ChildProcess;
  dir: string;
  alive: boolean;
  /** Lines not yet handed to the turn reading them. */
  listener: ((line: string) => void) | null;
  onExit: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
  sawImage: boolean;
  chain: Promise<unknown>;
  stderr: string;
  /** The static prefix has gone to this process. */
  primed: boolean;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

/** The message that brings a new worker up to date: the prefix, the turns it missed, then this one. */
export function replayMessage(prefix: string, past: Exchange[], tail: string): string {
  const replay = past.length
    ? [
        "Earlier in this spoken conversation (replayed after a restart; don't answer these again):",
        ...past.map((t) => `Student: ${t.said}\nYou: ${t.reply}`),
      ].join("\n\n")
    : "";
  return [prefix, replay, tail].filter(Boolean).join("\n\n");
}

/** One stream-json user message: images first, then the text. */
export function userMessage(text: string, images: VoiceImage[] = []): string {
  const content: unknown[] = images.map((i) => ({ type: "image", source: { type: "base64", media_type: i.mime, data: i.base64 } }));
  content.push({ type: "text", text });
  return JSON.stringify({ type: "user", message: { role: "user", content } }) + "\n";
}

/** The usage a `result` (or message) event reports, if any. */
export function usageOf(line: string): TokenUsage | undefined {
  let ev: { type?: string; usage?: TokenUsage; message?: { usage?: TokenUsage } } | null = null;
  try {
    ev = JSON.parse(line);
  } catch {
    return undefined;
  }
  const u = ev?.type === "result" ? ev.usage : undefined;
  if (!u || typeof u !== "object") return undefined;
  const pick = (k: keyof TokenUsage) => (typeof u[k] === "number" ? { [k]: u[k] } : {});
  return { ...pick("input_tokens"), ...pick("output_tokens"), ...pick("cache_read_input_tokens"), ...pick("cache_creation_input_tokens") };
}

export class VoicePool {
  private workers = new Map<string, Worker>();
  private history = new Map<string, Exchange[]>();
  private o: VoicePoolOptions;
  private closed = false;
  private flags: Promise<Set<string> | undefined> | null = null;

  constructor(o: VoicePoolOptions = {}) {
    this.o = o;
  }

  /** Whether the key's warm worker has seen a picture of the handwriting. */
  sawImage(key: string): boolean {
    return this.workers.get(key)?.sawImage ?? false;
  }

  private past(t: VoiceTurn): Exchange[] {
    const own = this.history.get(t.key);
    return own?.length ? own : (t.seed ?? []).slice(-REPLAY_TURNS);
  }

  /** Keys of the warm workers (for tests and the log). */
  keys(): string[] {
    return [...this.workers.keys()];
  }

  /** Makes room for the key's worker and checks the plan; the worker is closed if its page changed. */
  private async prepare(t: Pick<VoiceTurn, "key" | "prefix" | "account">): Promise<string> {
    const left = this.o.leftPercent?.(t.account);
    if (left !== undefined && left < MIN_LEFT_PERCENT) throw new VoiceQuotaError(t.account, left);
    // Another section: its worker goes (one warm conversation at a time by default).
    // Detached after synchronous removal from this.workers so spawning the next worker isn't blocked up to 3s.
    const max = Math.max(1, this.o.maxWorkers ?? 1);
    for (const k of this.keys()) if (k !== t.key && this.workers.size >= max) void this.close(k, "section switch");
    const prefixHash = hash(t.prefix);
    const had = this.workers.get(t.key);
    // The page changed under it: start over with the new prefix (and the conversation replayed).
    if (had && had.prefixHash !== prefixHash) void this.close(t.key, "page changed");
    return prefixHash;
  }

  /**
   * Starts the key's worker now, before the turn's words are known (they're still being
   * transcribed), so its start-up runs beside Whisper. The prefix goes with the first turn.
   */
  async warm(t: Pick<VoiceTurn, "key" | "prefix" | "account" | "model" | "effort" | "env">): Promise<void> {
    if (this.closed) return;
    const prefixHash = await this.prepare(t);
    const w = this.workers.get(t.key);
    if (!w || !w.alive) await this.start({ ...t, tail: "", said: "" }, prefixHash);
  }

  /** Runs one spoken turn on the key's warm worker, starting it (and closing others) as needed. */
  async turn(t: VoiceTurn): Promise<VoiceResult> {
    if (this.closed) return { status: "error", output: "", error: "voice pool closed", started: false, sawImage: false };
    const prefixHash = await this.prepare(t);
    if (t.signal?.aborted) return { status: "cancelled", output: "", started: false, sawImage: false };
    const had = this.workers.get(t.key);
    let w = had;
    const run = async (): Promise<VoiceResult> => {
      if (!w || !w.alive) w = await this.start(t, prefixHash);
      // A fresh process (cold, warmed, expired, another page) hears the prefix and the story so far.
      const first = !w.primed;
      w.primed = true;
      const text = first ? replayMessage(t.prefix, this.past(t), t.tail) : t.tail;
      let r = await this.exchange(w, text, t);
      // Died before saying anything: once more on a fresh worker, brought up to date.
      if (r.status === "error" && r.crashed && !r.output && !t.signal?.aborted) {
        this.o.log?.(`voice: worker for ${t.key} died (${r.error}); starting it again`);
        w = await this.start(t, prefixHash);
        w.primed = true;
        r = await this.exchange(w, replayMessage(t.prefix, this.past(t), t.tail), t);
        return this.finishTurn(t, w, r, true, true);
      }
      return this.finishTurn(t, w, r, first, false);
    };
    // One turn at a time per worker.
    const p = (had?.chain ?? Promise.resolve()).then(run, run);
    if (w) w.chain = p.catch(() => {});
    return p;
  }

  private finishTurn(t: VoiceTurn, w: Worker, r: TurnOutcome, started: boolean, respawned: boolean): VoiceResult {
    if (r.status === "done") {
      if (t.images?.length) w.sawImage = true;
      const past = [...this.past(t), { said: t.said, reply: r.output }].slice(-REPLAY_TURNS);
      this.history.set(t.key, past);
      if (r.usage) this.o.log?.(`voice: ${t.key} tokens in ${r.usage.input_tokens ?? 0}, cache read ${r.usage.cache_read_input_tokens ?? 0}, cache write ${r.usage.cache_creation_input_tokens ?? 0}, out ${r.usage.output_tokens ?? 0}${started ? " (fresh worker)" : ""}`);
    }
    this.touch(w);
    return { status: r.status, output: r.output, ...(r.error ? { error: r.error } : {}), ...(r.usage ? { usage: r.usage } : {}), started, ...(respawned ? { respawned } : {}), sawImage: w.sawImage };
  }

  private touch(w: Worker) {
    if (w.timer) clearTimeout(w.timer);
    if (!w.alive) return;
    w.timer = setTimeout(() => void this.close(w.key, "idle"), this.o.ttlMs ?? VOICE_TTL_MS);
    w.timer.unref?.();
  }

  private async start(t: VoiceTurn, prefixHash: string): Promise<Worker> {
    const old = this.workers.get(t.key);
    if (old) await this.close(t.key, "restart");
    const dir = await mkdtemp(join(this.o.root ?? tmpdir(), "padsync-voice-"));
    // An empty repository root here: Claude Code looks for CLAUDE.md files up to the repository's root.
    const mcpConfig = join(dir, "mcp.json");
    const f = this.o.flags;
    this.flags ??= typeof f === "function" ? f().catch(() => new Set<string>()) : Promise.resolve(f);
    const [, , flags] = await Promise.all([
      mkdir(join(dir, ".git"), { mode: 0o700 }).then(() => writeFile(join(dir, ".git", "HEAD"), "", { mode: 0o600 })),
      writeFile(mcpConfig, '{"mcpServers":{}}', { mode: 0o600 }),
      this.flags,
    ]);
    const args = [...(this.o.prefixArgs ?? []), ...voiceWorkerArgs({ model: t.model ?? this.o.model, effort: t.effort ?? this.o.effort, mcpConfig, flags })];
    const env = { ...(t.env ?? process.env), CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" };
    const doSpawn: SpawnFn = this.o.spawn ?? ((bin, a, o) => spawn(bin, a, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "pipe"] }));
    const child = doSpawn(this.o.bin ?? "claude", args, { cwd: dir, env });
    const w: Worker = { key: t.key, prefixHash, child, dir, alive: true, listener: null, onExit: null, timer: null, sawImage: false, chain: Promise.resolve(), stderr: "", primed: false };
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let start = 0;
      let i: number;
      while ((i = buffer.indexOf("\n", start)) >= 0) {
        const line = buffer.slice(start, i).trim();
        start = i + 1;
        if (line) w.listener?.(line);
      }
      if (start > 0) buffer = buffer.slice(start);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (c: string) => (w.stderr = (w.stderr + c).slice(-2000)));
    const gone = () => {
      if (!w.alive) return;
      w.alive = false;
      if (w.timer) clearTimeout(w.timer);
      w.onExit?.();
      if (this.workers.get(w.key) === w) this.workers.delete(w.key);
      void rm(dir, { recursive: true, force: true });
    };
    child.on("exit", gone);
    child.on("error", (e) => {
      w.stderr += `\n${e.message}`;
      gone();
    });
    child.stdin?.on("error", () => {});
    this.workers.set(t.key, w);
    this.o.log?.(`voice: started a warm worker for ${t.key}`);
    return w;
  }

  /** Sends one message and reads until its `result`. */
  private exchange(w: Worker, text: string, t: VoiceTurn): Promise<TurnOutcome> {
    return new Promise((resolve) => {
      let streamed = "";
      let lastText: string | undefined;
      let usage: TokenUsage | undefined;
      let done = false;
      const finish = (r: TurnOutcome) => {
        if (done) return;
        done = true;
        w.listener = null;
        w.onExit = null;
        clearTimeout(timer);
        t.signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => {
        // A turn can't be taken back mid-stream: the worker goes, the next turn starts a fresh one.
        void this.close(w.key, "cancelled");
        finish({ status: "cancelled", output: streamed });
      };
      const timer = setTimeout(() => {
        void this.close(w.key, "timed out");
        finish({ status: "error", output: streamed, error: `timed out after ${Math.round((t.timeoutMs ?? 120_000) / 1000)}s` });
      }, t.timeoutMs ?? 120_000);
      timer.unref?.();
      t.signal?.addEventListener("abort", onAbort, { once: true });
      w.onExit = () => finish({ status: "error", output: streamed, error: `the voice worker stopped${w.stderr.trim() ? `: ${w.stderr.trim().split("\n").pop()}` : ""}`, crashed: true });
      w.listener = (line) => {
        t.onLine?.(line);
        const u = parseClaudeLine(line);
        if (!u) return;
        if (u.tool) {
          // A preamble before a tool isn't the answer: it starts again after the tool.
          streamed = "";
          if (u.toolName) t.onTool?.(u.toolName);
        }
        if (u.delta) {
          streamed += u.delta;
          t.onText?.(streamed);
        }
        if (u.text !== undefined && !u.tool) lastText = u.text;
        if (u.error) return finish({ status: "error", output: streamed, error: u.error });
        if (u.complete) {
          usage = usageOf(line);
          const output = u.final ?? lastText ?? streamed;
          if (output !== streamed) t.onText?.(output);
          finish({ status: "done", output, ...(usage ? { usage } : {}) });
        }
      };
      if (!w.alive) return w.onExit();
      w.child.stdin?.write(userMessage(text, t.images));
    });
  }

  /** Closes one worker: its stdin ends (Claude exits), then it's stopped if it lingers. */
  async close(key: string, why = "closed"): Promise<void> {
    const w = this.workers.get(key);
    if (!w) return;
    this.workers.delete(key);
    if (w.timer) clearTimeout(w.timer);
    this.o.log?.(`voice: closed the worker for ${key} (${why})`);
    const exited = new Promise<void>((res) => {
      if (!w.alive) return res();
      w.child.once("exit", () => res());
    });
    try {
      w.child.stdin?.end();
    } catch {}
    const kill = setTimeout(() => {
      try {
        w.child.kill("SIGTERM");
      } catch {}
    }, 1500);
    kill.unref?.();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000).unref?.())]);
    clearTimeout(kill);
    if (w.alive) {
      try {
        w.child.kill("SIGKILL");
      } catch {}
    }
    await rm(w.dir, { recursive: true, force: true }).catch(() => {});
  }

  /** Forgets a conversation (a new dialogue on the page starts from nothing). */
  forget(key: string) {
    this.history.delete(key);
  }

  /** Closes every worker (bridge shutdown). */
  async closeAll(): Promise<void> {
    this.closed = true;
    await Promise.all(this.keys().map((k) => this.close(k, "shutdown")));
  }
}

interface TurnOutcome {
  status: "done" | "error" | "cancelled";
  output: string;
  error?: string;
  usage?: TokenUsage;
  crashed?: boolean;
}
