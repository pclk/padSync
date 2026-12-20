// Spoken dialogue turns on Codex without a start-up per turn (docs/developer/09-chat-and-voice.md,
// "Live voice"): one `codex app-server --listen stdio://` stays up, speaking newline-delimited
// JSON-RPC (this Codex omits the "jsonrpc" field: checked with `codex app-server generate-ts`).
//
//   initialize → initialized → thread/start (read-only sandbox, never ask, the static prefix as
//   developer instructions) → turn/start per turn (text + localImage), whose item/agentMessage/delta
//   notifications stream the reply until turn/completed.
//
// One thread per (notebook, section) key, the latest only; the server is closed after `ttlMs` idle.
// When the server can't start or the handshake fails, `available` turns false for a while and the
// caller runs the turn with `codex exec` as before. Background (Tier 2) work keeps `codex exec --json`.
//
// Erasable TypeScript only (see lib.ts).

import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";

export const CODEX_VOICE_TTL_MS = 270_000;
/** After a failed start, how long the client stays unavailable (the caller uses `codex exec`). */
export const RETRY_AFTER_MS = 10 * 60_000;

export interface CodexTurnUsage {
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
}

export interface CodexVoiceTurn {
  key: string;
  /** Static prefix: the thread's developer instructions (sent once per thread). */
  prefix: string;
  /** This turn's dynamic tail. */
  tail: string;
  /** Typed chats restore saved history on a cold thread, then match only its actual successor. */
  restore?: string;
  nextKey?: (answer: string) => string;
  /** Absolute paths of images for this turn (localImage). */
  images?: string[];
  cwd: string;
  model?: string;
  effort?: string;
  onText?: (full: string) => void;
  onTool?: (name: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CodexVoiceResult {
  status: "done" | "error" | "cancelled";
  output: string;
  error?: string;
  usage?: CodexTurnUsage;
  /** A new thread was started for this turn. */
  started: boolean;
}

export type CodexSpawn = (bin: string, args: string[], o: { env: NodeJS.ProcessEnv }) => ChildProcess;

export interface CodexAppClientOptions {
  bin?: string;
  /** Arguments before the client's own (tests run a script with node). */
  prefixArgs?: string[];
  env?: NodeJS.ProcessEnv;
  spawn?: CodexSpawn;
  ttlMs?: number;
  handshakeMs?: number;
  log?: (s: string) => void;
  now?: () => number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

type Message = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; code?: number } };

const TOOL_ITEMS = new Set(["commandExecution", "mcpToolCall", "webSearch", "fileChange"]);

export class CodexAppClient {
  private o: CodexAppClientOptions;
  private child: ChildProcess | null = null;
  private ready: Promise<void> | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private listeners = new Set<(m: Message) => void>();
  private thread: { key: string; prefixHash: string; id: string; fresh?: boolean } | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private failedAt = -Infinity;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(o: CodexAppClientOptions = {}) {
    this.o = o;
  }

  private now() {
    return (this.o.now ?? Date.now)();
  }

  /** False for a while after the server couldn't start: use `codex exec` meanwhile. */
  get available() {
    return this.now() - this.failedAt >= RETRY_AFTER_MS;
  }

  /** Starts the server and shakes hands (once; again after it stopped). */
  start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = this.open().catch((e: Error) => {
      this.failedAt = this.now();
      this.o.log?.(`codex voice: app server unavailable (${e.message}); using codex exec`);
      this.stop();
      throw e;
    });
    return this.ready;
  }

  private async open() {
    const doSpawn: CodexSpawn = this.o.spawn ?? ((bin, args, o) => spawn(bin, args, { env: o.env, stdio: ["pipe", "pipe", "pipe"] }));
    const child = doSpawn(this.o.bin ?? "codex", [...(this.o.prefixArgs ?? []), "app-server", "--listen", "stdio://"], { env: this.o.env ?? process.env });
    this.child = child;
    let buffer = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buffer += chunk;
      let start = 0;
      let i: number;
      while ((i = buffer.indexOf("\n", start)) >= 0) {
        const line = buffer.slice(start, i).trim();
        start = i + 1;
        if (line) this.onLine(line);
      }
      if (start > 0) buffer = buffer.slice(start);
    });
    child.stderr?.on("data", () => {});
    child.stdin?.on("error", () => {});
    const died = new Promise<never>((_, reject) => {
      child.once("error", (e) => reject(e));
      child.once("exit", (code) => reject(new Error(`app server exited (${code})`)));
    });
    died.catch(() => {});
    child.once("exit", () => {
      if (this.child !== child) return;
      for (const p of this.pending.values()) p.reject(new Error("app server stopped"));
      this.pending.clear();
      this.child = null;
      this.ready = null;
      this.thread = null;
    });
    const timeout = new Promise<never>((_, reject) => setTimeout(() => reject(new Error("handshake timed out")), this.o.handshakeMs ?? 15_000).unref?.());
    await Promise.race([this.request("initialize", { clientInfo: { name: "padsync-bridge", title: null, version: "1" }, capabilities: null }), died, timeout]);
    this.notify("initialized");
  }

  private onLine(line: string) {
    let m: Message;
    try {
      m = JSON.parse(line) as Message;
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    // A response to one of ours.
    if (m.id !== undefined && !m.method) {
      const p = this.pending.get(Number(m.id));
      if (!p) return;
      this.pending.delete(Number(m.id));
      if (m.error) p.reject(new Error(m.error.message ?? "request failed"));
      else p.resolve(m.result);
      return;
    }
    // A request from the server (approvals and the like): a read-only spoken turn grants nothing.
    if (m.id !== undefined && m.method) {
      this.send({ id: m.id, error: { code: -32601, message: "padSync voice turns don't approve anything" } });
      return;
    }
    for (const l of [...this.listeners]) l(m);
  }

  private send(m: unknown) {
    this.child?.stdin?.write(JSON.stringify(m) + "\n");
  }

  private notify(method: string, params?: unknown) {
    this.send(params === undefined ? { method } : { method, params });
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }

  private touch() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), this.o.ttlMs ?? CODEX_VOICE_TTL_MS);
    this.timer.unref?.();
  }

  /**
   * One spoken turn. Resolves null when the app server can't be used (the caller falls back to
   * `codex exec`); otherwise the turn's outcome.
   */
  turn(t: CodexVoiceTurn): Promise<CodexVoiceResult | null> {
    const run = () => this.runTurn(t);
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  /**
   * Starts the server and the key's thread now, while the turn's words are still being transcribed.
   * Resolves false when the app server can't be used.
   */
  warm(t: Pick<CodexVoiceTurn, "key" | "prefix" | "cwd" | "model">): Promise<boolean> {
    const run = async () => (await this.ensureThread(t)) !== null;
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p;
  }

  /** The key's thread, started if needed; null when the app server can't be used. `started`: it's new. */
  private async ensureThread(t: Pick<CodexVoiceTurn, "key" | "prefix" | "cwd" | "model">): Promise<{ id: string; started: boolean } | null> {
    if (!this.available) return null;
    try {
      await this.start();
    } catch {
      return null;
    }
    const prefixHash = createHash("sha256").update(t.prefix).digest("hex");
    if (this.thread && this.thread.key === t.key && this.thread.prefixHash === prefixHash) return { id: this.thread.id, started: false };
    try {
      const r = (await this.request("thread/start", {
        cwd: t.cwd, approvalPolicy: "never", sandbox: "read-only", ephemeral: true,
        developerInstructions: t.prefix,
        ...(t.model ? { model: t.model } : {}),
      })) as { thread?: { id?: string } };
      if (!r?.thread?.id) throw new Error("no thread id");
      // A thread started by warm() counts as new for the turn that follows it.
      this.thread = { key: t.key, prefixHash, id: r.thread.id, fresh: true };
      this.touch();
      return { id: r.thread.id, started: true };
    } catch (e) {
      this.o.log?.(`codex voice: couldn't start a thread (${(e as Error).message})`);
      this.failedAt = this.now();
      this.stop();
      return null;
    }
  }

  private async runTurn(t: CodexVoiceTurn): Promise<CodexVoiceResult | null> {
    if (!this.available) return null;
    if (t.signal?.aborted) return { status: "cancelled", output: "", started: false };
    const th = await this.ensureThread(t);
    if (!th || !this.thread) return null;
    const started = th.started || !!this.thread.fresh;
    this.thread.fresh = false;
    const threadId = this.thread.id;
    this.touch();
    return new Promise<CodexVoiceResult>((resolve) => {
      let text = "";
      let usage: CodexTurnUsage | undefined;
      let turnId: string | null = null;
      let done = false;
      const finish = (r: Omit<CodexVoiceResult, "started">) => {
        if (done) return;
        done = true;
        this.listeners.delete(listen);
        clearTimeout(timer);
        t.signal?.removeEventListener("abort", onAbort);
        this.touch();
        if (t.nextKey && this.thread?.id === threadId) {
          if (r.status === "done") this.thread.key = t.nextKey(r.output);
          else this.thread = null;
        }
        resolve({ ...r, ...(usage ? { usage } : {}), started });
      };
      const onAbort = () => {
        if (turnId) void this.request("turn/interrupt", { threadId, turnId }).catch(() => {});
        finish({ status: "cancelled", output: text });
      };
      const timer = setTimeout(() => finish({ status: "error", output: text, error: `timed out after ${Math.round((t.timeoutMs ?? 120_000) / 1000)}s` }), t.timeoutMs ?? 120_000);
      timer.unref?.();
      t.signal?.addEventListener("abort", onAbort, { once: true });
      const listen = (m: Message) => {
        const p = m.params ?? {};
        if (p.threadId !== undefined && p.threadId !== threadId) return;
        switch (m.method) {
          case "item/agentMessage/delta":
            if (typeof p.delta === "string") {
              text += p.delta;
              t.onText?.(text);
            }
            return;
          case "item/started": {
            const type = (p.item as { type?: string } | undefined)?.type;
            if (type && TOOL_ITEMS.has(type)) {
              // What came before a tool was a preamble: the answer starts after it.
              text = "";
              t.onTool?.(type);
            }
            return;
          }
          case "thread/tokenUsage/updated": {
            const last = (p.tokenUsage as { last?: { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number } } | undefined)?.last;
            if (last) usage = { inputTokens: last.inputTokens, cachedInputTokens: last.cachedInputTokens, outputTokens: last.outputTokens };
            return;
          }
          case "turn/completed": {
            const turn = p.turn as { status?: string; error?: { message?: string } | null } | undefined;
            if (turn?.status === "completed") finish({ status: "done", output: text });
            else if (turn?.status === "interrupted") finish({ status: "cancelled", output: text });
            else finish({ status: "error", output: text, error: turn?.error?.message ?? `turn ${turn?.status ?? "failed"}` });
            return;
          }
          case "error": {
            const msg = (p.error as { message?: string } | undefined)?.message ?? (typeof p.message === "string" ? p.message : undefined);
            if (p.willRetry === true) return;
            finish({ status: "error", output: text, error: msg ?? "Codex reported an error" });
            return;
          }
          default:
            // Anything else (warnings, MCP start-up, plan updates…) doesn't change the answer.
            return;
        }
      };
      this.listeners.add(listen);
      const input: unknown[] = [{ type: "text", text: (started ? t.restore ?? "" : "") + t.tail, text_elements: [] }, ...(t.images ?? []).map((path) => ({ type: "localImage", path }))];
      this.request("turn/start", { threadId, input, ...(t.effort ? { effort: t.effort } : {}), ...(t.model ? { model: t.model } : {}) })
        .then((r) => {
          turnId = (r as { turn?: { id?: string } })?.turn?.id ?? null;
        })
        .catch((e: Error) => finish({ status: "error", output: text, error: e.message }));
    });
  }

  /** Stops the server (idle, shutdown). */
  stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.thread = null;
    for (const p of this.pending.values()) p.reject(new Error("app server stopped"));
    this.pending.clear();
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {}
    const kill = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
    }, 1500);
    kill.unref?.();
    child.once("exit", () => clearTimeout(kill));
  }
}
