import { OfflineError } from "./offline-error";
import type {
  CatalogResponse,
  UsageResponse,
  NewThread,
  NewTurn,
  ThreadPatch,
  ThreadSummary,
  ThreadResponse,
  ThreadListResponse,
  Turn,
} from "./chat-types";
import type { PricingResponse } from "./chat-cost";
async function call<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method, signal,
      cache: "no-store",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new OfflineError("You're offline; chat needs a connection.");
  }
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok)
    throw new Error(
      res.status === 401
        ? "Sign in on the Settings page first."
        : res.status === 503
          ? "Server database is not set up."
          : (data.error ?? `HTTP ${res.status}`),
    );
  return data;
}
const path = (id: string) => `/api/chat/threads/${encodeURIComponent(id)}`;
export const listThreads = (
  filter: { notebookId?: string; q?: string; archived?: boolean } = {},
) =>
  call<ThreadListResponse>(
    "/api/chat/threads?" +
      new URLSearchParams(
        Object.entries(filter)
          .filter(([, v]) => v !== undefined)
          .map(([k, v]) => [
            k,
            typeof v === "boolean" ? (v ? "1" : "0") : String(v),
          ]),
      ),
  );
export const createThread = (input: NewThread) =>
  call<{ thread: ThreadSummary }>("/api/chat/threads", "POST", input);
export const updateThread = (id: string, input: ThreadPatch) =>
  call<{ thread: ThreadSummary }>(path(id), "PATCH", input);
export const deleteThread = (id: string) =>
  call<{ ok: true }>(path(id), "DELETE");
export const getThread = (
  id: string,
  query: { since?: string; sinceRev?: number; from?: string } = {},
) =>
  call<ThreadResponse>(
    path(id) +
      "?" +
      new URLSearchParams(
        Object.entries(query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]),
      ),
  );
export const sendTurn = (id: string, input: NewTurn) =>
  call<{ turn: Turn; serverTime?: number }>(path(id) + "/turns", "POST", input);
/** Adds this device's latency stamps to a turn's trace (src/lib/chat-trace.ts). */
export const addTrace = (jobId: string, trace: Record<string, number>) =>
  call<{ ok: true }>(`/api/jobs/${encodeURIComponent(jobId)}/trace`, "POST", { trace });
export const regenerateTurn = (id: string, turn: number) =>
  call<{ turn: Turn }>(path(id) + `/turns/${turn}/regenerate`, "POST");
export const forkThread = (id: string, uptoTurn: number, title?: string) =>
  call<{ thread: ThreadSummary }>(path(id) + "/fork", "POST", {
    uptoTurn,
    title,
  });
export const getCatalog = () => call<CatalogResponse>("/api/chat/catalog");
export const getPricing = () => call<PricingResponse>("/api/chat/pricing");
/** How much of each Claude and Codex login's plan is used (bridge/usage.ts). */
export const getUsage = () => call<UsageResponse>("/api/chat/usage");
/** Preferences synced to every device of the signed-in user (worker/src/api/account.ts). */
export const getPrefs = (signal?: AbortSignal) => call<{ prefs: Record<string, unknown>; updatedAt: Record<string, string> }>("/api/prefs", "GET", undefined, signal);
export const putPref = (key: string, value: unknown) =>
  call<{ prefs: Record<string, unknown>; updatedAt: Record<string, string> }>("/api/prefs", "PUT", { key, value });
export const cancelTurn = (jobId: string) =>
  call<unknown>(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, "POST");
/** A picture or PDF a turn was sent with. The room keeps them for a chat's latest question only. */
export const sentFileUrl = (jobId: string, path: string) =>
  `/api/chat/turns/${encodeURIComponent(jobId)}/file?path=${encodeURIComponent(path)}`;
/** Stops one of a turn's sub-agents (docs/developer/09-chat-and-voice.md); the Mac hears it within seconds. */
export const cancelSubtask = (jobId: string, id: string) =>
  call<{ ok: true }>(`/api/jobs/${encodeURIComponent(jobId)}/subtasks/${encodeURIComponent(id)}/cancel`, "POST");
/** Whether `t` is no newer than what this device has: by the room's sequence, else (older servers) by time. */
function notNewer(old: Turn, t: Pick<Turn, "rev" | "updatedAt">) {
  if (old.rev !== undefined && t.rev !== undefined) return old.rev >= t.rev;
  return old.updatedAt >= t.updatedAt;
}

export function mergeTurns(prev: Turn[], incoming: Turn[]): Turn[] {
  const map = new Map(prev.map((t) => [t.turn, t]));
  for (const t of incoming) {
    const old = map.get(t.turn);
    if (old && notNewer(old, t)) continue;
    // A delta extends only the text it was cut from: not another run's (a reclaim) or a replaced answer.
    if (
      t.outputOffset &&
      (!old || t.outputOffset > Array.from(old.output).length || (old.outputRev ?? 0) !== (t.outputRev ?? 0))
    )
      continue;
    // Thinking streams the same way; a delta past what this device has waits for the full text.
    const tOffset = t.thinkingOffset ?? 0;
    const known = Array.from(old?.thinking ?? "");
    const staleThinking = tOffset > known.length || (tOffset > 0 && (old?.thinkingRev ?? 0) !== (t.thinkingRev ?? 0));
    const thinking = staleThinking ? (old?.thinking ?? "") : known.slice(0, tOffset).join("") + (t.thinking ?? "");
    map.set(t.turn, {
      ...t,
      output:
        (t.outputOffset
          ? Array.from(old!.output).slice(0, t.outputOffset).join("")
          : "") + t.output,
      outputOffset: 0,
      thinking,
      thinkingOffset: 0,
    });
  }
  return [...map.values()].sort((a, b) => a.turn - b.turn);
}

/** Streamed text from the room's chat hint (worker/src/api/jobs.ts TurnDelta). */
export interface TurnDelta {
  jobId: string;
  turn: number;
  status: Turn["status"];
  updatedAt: string;
  rev?: number;
  outputRev?: number;
  thinkingRev?: number;
  output: { offset: number; text: string };
  thinking: { offset: number; text: string };
}
/** The turns with `d` applied, or null when this device lacks what it extends (it should fetch). */
export function applyTurnDelta(turns: Turn[], d: TurnDelta): Turn[] | null {
  const old = turns.find((t) => t.turn === d.turn && t.jobId === d.jobId);
  if (!old) return null;
  if (notNewer(old, d)) return turns;
  const out = Array.from(old.output);
  const th = Array.from(old.thinking ?? "");
  if (d.output.offset > out.length || d.thinking.offset > th.length) return null;
  // Extending another revision of the text would splice two answers together: fetch instead.
  if (d.output.offset > 0 && (old.outputRev ?? 0) !== (d.outputRev ?? 0)) return null;
  if (d.thinking.offset > 0 && (old.thinkingRev ?? 0) !== (d.thinkingRev ?? 0)) return null;
  const next: Turn = {
    ...old,
    status: d.status,
    updatedAt: d.updatedAt,
    ...(d.rev !== undefined ? { rev: d.rev } : {}),
    ...(d.outputRev !== undefined ? { outputRev: d.outputRev } : {}),
    ...(d.thinkingRev !== undefined ? { thinkingRev: d.thinkingRev } : {}),
    output: out.slice(0, d.output.offset).join("") + d.output.text,
    thinking: th.slice(0, d.thinking.offset).join("") + d.thinking.text,
  };
  return turns.map((t) => (t === old ? next : t));
}

/** Streaming offsets use Unicode code points, matching PostgreSQL length/substring. */
export function pollCursor(turns: Turn[]): string {
  return turns.map((t) => `${t.turn}:${Array.from(t.output).length}:${Array.from(t.thinking ?? "").length}:${t.outputRev ?? 0}:${t.thinkingRev ?? 0}`).join(",");
}
export const editTurn = (threadId: string, turn: number, question: string) =>
  call<{ thread: ThreadSummary }>(
    path(threadId) + `/turns/${turn}/edit`,
    "POST",
    { question },
  );

import {
  MAX_UPLOAD_FILES,
  MAX_FILE_CHARS,
  MAX_TOTAL_CHARS,
  PART_CHARS,
  partsFor,
  type UploadSpec,
} from "./uploads";
type InputFile = { path: string; mime: string; base64: string };
export function uploadSpecs(files: InputFile[]): UploadSpec[] {
  if (files.length > MAX_UPLOAD_FILES)
    throw new Error(`Attach at most ${MAX_UPLOAD_FILES} files.`);
  const seen = new Set<string>();
  const specs = files.map((f) => {
    if (!/^(image\/(png|jpeg|webp|gif)|application\/pdf|audio\/(mp4|webm|ogg|wav|mpeg))$/.test(f.mime))
      throw new Error("Attach an image (PNG, JPEG, WebP, GIF) or PDF.");
    if (
      !/^[a-zA-Z0-9_-][a-zA-Z0-9._-]*(\/[a-zA-Z0-9_-][a-zA-Z0-9._-]*)?$/.test(
        f.path,
      ) ||
      seen.has(f.path.toLowerCase())
    )
      throw new Error("Attachment names must be unique safe file paths.");
    seen.add(f.path.toLowerCase());
    if (!f.base64.length || f.base64.length > MAX_FILE_CHARS)
      throw new Error(`${f.path}: file must be between 1 byte and 25 MB.`);
    if (
      !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(
        f.base64,
      )
    )
      throw new Error(`${f.path}: invalid base64 attachment.`);
    return {
      path: f.path,
      mime: f.mime,
      size: f.base64.length,
      parts: partsFor(f.base64.length),
    };
  });
  if (specs.reduce((n, s) => n + s.size, 0) > MAX_TOTAL_CHARS)
    throw new Error("Attachments may total at most 40 MB.");
  return specs;
}
export async function uploadTurnInputs(
  jobId: string,
  files: InputFile[],
  opts: {
    onProgress?: (sent: number, total: number) => void;
    signal?: AbortSignal;
  } = {},
): Promise<void> {
  const specs = uploadSpecs(files);
  const total = specs.reduce((n, s) => n + s.size, 0);
  let sent = 0;
  opts.onProgress?.(sent, total);
  try {
    for (const [i, spec] of specs.entries()) {
      for (let part = 0; part < spec.parts; part++) {
        const data = files[i].base64.slice(
          part * PART_CHARS,
          (part + 1) * PART_CHARS,
        );
        for (let attempt = 0; ; attempt++) {
          opts.signal?.throwIfAborted();
          const res = await fetch(
            `/api/jobs/${encodeURIComponent(jobId)}/inputs`,
            {
              method: "PUT",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ path: spec.path, part, data }),
              signal: opts.signal,
            },
          ).catch((e) => {
            if (opts.signal?.aborted) throw e;
            return null;
          });
          if (res?.ok) break;
          const body = (await res?.json().catch(() => ({}))) as { jobStatus?: string; error?: string } | undefined;
          if (
            res?.status === 409 &&
            ["queued", "running", "done"].includes(body?.jobStatus ?? "")
          ) {
            opts.onProgress?.(total, total);
            return;
          }
          if (res && res.status < 500 && res.status !== 408)
            throw new Error(body?.error ?? `Upload failed (${res.status}).`);
          if (attempt >= 2)
            throw new Error(
              "Uploading failed. Check your connection and try again.",
            );
        }
        sent += data.length;
        opts.onProgress?.(sent, total);
      }
    }
  } catch (e) {
    await cancelTurn(jobId).catch(() => null);
    throw e;
  }
}
