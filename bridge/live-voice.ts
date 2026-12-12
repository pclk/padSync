// Dual-speed routing for chat jobs (docs/developer/09-chat-and-voice.md, "Live voice").
//
//   Tier 1, live voice: a spoken dialogue turn goes to a warm worker — Claude's voice pool
//     (bridge/voice-pool.ts) or Codex's app server (bridge/codex-app-client.ts), on the model and
//     effort the chat picked (config `liveVoice.claudeModel` / `codexModel` / `effort` override them). Antigravity keeps its one-shot path (only ever
//     the student's explicit choice), and so does a turn whose lead has the sub-agent tools.
//   Tier 2, background and heavy: everything else — proof checks by sub-agents (spawn_agent), the
//     study record's reading, solution plans, diagnostics, transfer practice, visual annotation,
//     typed chat — runs one-shot on the reasoning CLIs (runAgent in lib.ts), as before.
//
// A Tier 1 turn that can't run (the worker won't start, Codex's app server is unavailable) returns
// null and the job runs the one-shot way: the student hears nothing different. A Claude login under
// 1% of its plan goes to the secondary (a Codex login with room) or ends with a plain reason.
//
// Erasable TypeScript only (see lib.ts).

import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { type Agent, type JobFile, type RunResult, MAX_INLINE_IMAGE, attachedImages, dialogueParts, inlineTexts, safeJoin } from "./lib.ts";
import { mentionsHandwriting } from "./speech-text.ts";
import { type VoiceImage, type VoicePool, VoiceQuotaError } from "./voice-pool.ts";
import type { CodexAppClient } from "./codex-app-client.ts";

export type Tier = "live-voice" | "background";
export type VoiceRoute = "claude-pool" | "codex-app";

/** Config `liveVoice`: false turns Tier 1 off (every turn one-shot). */
export interface LiveVoiceConfig {
  claudeModel?: string;
  codexModel?: string;
  effort?: string;
}

/** Which tier a job runs in, and for a live voice turn, on what. */
export function routeJob(job: { kind?: string; agent: Agent }, o: { dialogue?: boolean }, cfg: false | LiveVoiceConfig | undefined, leadHasTools: boolean): { tier: Tier; route?: VoiceRoute } {
  if (cfg === false || job.kind !== "chat" || !o.dialogue || leadHasTools) return { tier: "background" };
  if (job.agent === "claude") return { tier: "live-voice", route: "claude-pool" };
  if (job.agent === "codex") return { tier: "live-voice", route: "codex-app" };
  return { tier: "background" };
}

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg" };

/** The note a turn gets when the student points at their writing but no new picture came with it. */
export function inkNote(said: string, attached: boolean, seenBefore: boolean): string | undefined {
  if (attached || !mentionsHandwriting(said)) return undefined;
  return seenBefore
    ? "(My handwriting hasn't changed since the last picture of it in this conversation: use that one.)"
    : "(No picture of my handwriting came with this turn: go by the page text, and ask me to read out what I wrote if you need it.)";
}

export interface LiveVoiceDeps {
  pool: VoicePool | null;
  /** Codex's app server for a login (one per login), or null when there's none. */
  codex: (account: string | undefined) => CodexAppClient | null;
  /** A Codex login with room for the turn when Claude's is used up, or null. */
  secondary?: () => { account: string; client: CodexAppClient } | null;
  log?: (s: string) => void;
}

export interface LiveVoiceTurn {
  route: VoiceRoute;
  visual?: boolean;
  job: { notebookId: string; sectionId: string | null; history?: { question: string; output: string }[] };
  /** What the student said: still being transcribed (a promise) or known. */
  said: string | Promise<string>;
  files: JobFile[];
  dir: string;
  account?: string;
  /** The model and effort the chat picked (the one-shot path's), used unless config overrides them. */
  model?: string;
  effort?: string;
  env: NodeJS.ProcessEnv;
  config?: LiveVoiceConfig;
  /** Codex's working folder for its threads (stable: a job folder goes when the job ends). */
  codexCwd: string;
  onText: (full: string) => void;
  onTool?: (name: string) => void;
  onLine?: (line: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** A Tier 1 turn; null when it couldn't run that way and the one-shot path should. */
export async function runLiveVoice(deps: LiveVoiceDeps, t: LiveVoiceTurn): Promise<RunResult | null> {
  const inline = inlineTexts(t.files);
  const imagePaths = attachedImages(t.files);
  const model = t.config?.claudeModel ?? t.model;
  const effort = t.config?.effort ?? t.effort;
  // The model is part of the key: picking another one in the chat starts a worker on it.
  const key = [t.job.notebookId, t.job.sectionId ?? "", t.route, t.account ?? "", t.route === "codex-app" ? t.config?.codexModel ?? t.model ?? "" : model ?? "", effort ?? ""].join("|");
  const seed = (t.job.history ?? []).slice(-6).map((h) => ({ said: h.question, reply: h.output }));
  // The prefix doesn't depend on the words: a Claude worker starts while they're transcribed.
  const { prefix } = dialogueParts("", inline);
  const account = t.account ?? "claude";
  let warming: Promise<unknown> = Promise.resolve();
  if (t.route === "claude-pool" && deps.pool) {
    warming = deps.pool.warm({ key, prefix, account, model, effort, env: t.env });
    warming.catch(() => {});
  } else if (t.route === "codex-app") {
    // The app server and its thread start beside the transcription (the prefix is the thread's instructions).
    const c = deps.codex(t.account);
    if (c?.available) void c.warm({ key: `${key}|codex`, prefix, cwd: t.codexCwd, model: t.config?.codexModel ?? t.model }).catch(() => false);
  }
  // Preload any page images in parallel while Whisper transcribes `t.said`.
  // Reuse in-memory `f.base64` from `t.files` when available to avoid redundant disk read + re-encode.
  const filesByPath = new Map(t.files.map((f) => [f.path, f]));
  const imagesPromise: Promise<VoiceImage[]> = t.route === "claude-pool" && imagePaths.length
    ? Promise.all(
        imagePaths.map(async (p) => {
          const mime = MIME[extname(p).toLowerCase()] ?? "image/png";
          const entry = filesByPath.get(p);
          if (entry?.base64) {
            const pad = entry.base64.endsWith("==") ? 2 : entry.base64.endsWith("=") ? 1 : 0;
            const bytes = Math.floor((entry.base64.length * 3) / 4) - pad;
            return bytes <= MAX_INLINE_IMAGE ? { mime, base64: entry.base64 } : null;
          }
          const data = await readFile(safeJoin(t.dir, p)).catch(() => null);
          return data && data.length <= MAX_INLINE_IMAGE ? { mime, base64: data.toString("base64") } : null;
        }),
      ).then((xs) => xs.filter((x): x is VoiceImage => x !== null))
    : Promise.resolve([]);
  let said: string;
  try {
    said = await t.said;
  } catch (e) {
    return { status: "error", output: "", error: (e as Error).message };
  }
  if (t.route === "claude-pool") {
    if (!deps.pool) return null;
    const images = await imagesPromise;
    try {
      await warming;
      const note = inkNote(said, images.length > 0, deps.pool.sawImage(key));
      const { tail } = dialogueParts(said, inline, { visual: t.visual, notes: note ? [note] : [] });
      const r = await deps.pool.turn({
        key, prefix, tail, said, images, seed, account, env: t.env, model, effort,
        onText: t.onText, onTool: t.onTool, onLine: t.onLine, signal: t.signal, timeoutMs: t.timeoutMs,
      });
      // Nothing said yet: the one-shot path can still answer, and the student won't notice.
      if (r.status === "error" && !r.output) {
        deps.log?.(`voice: warm worker failed (${r.error}); answering one-shot`);
        return null;
      }
      return { status: r.status, output: r.output, ...(r.error ? { error: r.error } : {}) };
    } catch (e) {
      if (!(e instanceof VoiceQuotaError)) throw e;
      const alt = deps.secondary?.();
      if (!alt) return { status: "error", output: "", error: `${e.message} Pick another model, or wait for the plan to reset.` };
      deps.log?.(`voice: ${e.account} is nearly out of its plan; this turn goes to ${alt.account}`);
      return codexTurn(alt.client, t, said, key, inline, imagePaths, deps);
    }
  }
  const client = deps.codex(t.account);
  if (!client || !client.available) return null;
  return codexTurn(client, t, said, key, inline, imagePaths, deps);
}

async function codexTurn(client: CodexAppClient, t: LiveVoiceTurn, said: string, key: string, inline: { path: string; text: string }[], imagePaths: string[], deps: LiveVoiceDeps): Promise<RunResult | null> {
  const note = inkNote(said, imagePaths.length > 0, false);
  const { prefix, tail } = dialogueParts(said, inline, { visual: t.visual, notes: note ? [note] : [] });
  const r = await client.turn({
    key: `${key}|codex`, prefix, tail, images: imagePaths.map((p) => join(t.dir, p)), cwd: t.codexCwd,
    model: t.config?.codexModel ?? t.model, effort: t.config?.effort ?? t.effort,
    onText: t.onText, onTool: t.onTool, signal: t.signal, timeoutMs: t.timeoutMs,
  });
  if (!r) return null;
  if (r.status === "error" && !r.output) {
    deps.log?.(`voice: Codex app server turn failed (${r.error}); answering one-shot`);
    return null;
  }
  if (r.usage) deps.log?.(`voice: codex tokens in ${r.usage.inputTokens ?? 0}, cached ${r.usage.cachedInputTokens ?? 0}, out ${r.usage.outputTokens ?? 0}`);
  return { status: r.status, output: r.output, ...(r.error ? { error: r.error } : {}) };
}
