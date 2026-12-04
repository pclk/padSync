import { nanoid } from "nanoid";
import * as api from "./chat-api";
import type { ChatAgent, ChatOptions, ContextSummary } from "./chat-types";
import { db } from "./db";
import { OfflineError } from "./offline-error";

// Asking while offline (FT-032): a question that can't reach the server is kept here, frozen as it
// was asked — its words, the context files gathered then, and the notebook and section it was
// asked from — and sent when the connection comes back. It carries a client request id (and so
// does the chat it may create), so however often it is sent (a reply lost on reconnect, the queue
// drained by two events at once) the server makes one turn: one answer, where it was asked.

export interface QueuedAsk {
  clientRequestId: string;
  notebookId: string;
  /** Where it was asked: the answer belongs to this section's question, whatever page is open later. */
  sectionId: string | null;
  /** The chat it goes in; null makes one (once, by threadClientId). */
  threadId: string | null;
  threadClientId: string;
  agent: ChatAgent;
  threadOptions: ChatOptions;
  question: string;
  files: unknown[];
  context?: ContextSummary;
  options?: ChatOptions;
  createdAt: number;
  status: "queued" | "sending" | "failed";
  error?: string;
}

/** Sent: what the server made of it. */
export interface DeliveredAsk { clientRequestId: string; threadId: string; jobId: string; sectionId: string | null; notebookId: string }

const KEY = "ask-outbox:";
export const OUTBOX_EVENT = "padsync:ask-outbox";
const changed = () => { if (typeof window !== "undefined") window.dispatchEvent(new Event(OUTBOX_EVENT)); };

export { OfflineError };
export const isOffline = (e: unknown) => e instanceof OfflineError;

/** Keeps a question to send later. Uploads that need parts can't wait: only files inside the turn. */
/** A new request key: sent with the first attempt and kept with the queued one. */
export const newRequestId = () => `ask-${nanoid()}`;

export async function enqueueAsk(q: Omit<QueuedAsk, "clientRequestId" | "threadClientId" | "createdAt" | "status"> & { clientRequestId?: string }, now = Date.now()): Promise<QueuedAsk> {
  const item: QueuedAsk = { ...q, clientRequestId: q.clientRequestId ?? newRequestId(), threadClientId: `thread-${nanoid()}`, createdAt: now, status: "queued" };
  await db.meta.put({ key: KEY + item.clientRequestId, value: item });
  changed();
  return item;
}

export async function queuedAsks(notebookId?: string): Promise<QueuedAsk[]> {
  const rows = await db.meta.where("key").startsWith(KEY).toArray();
  return rows.map((r) => r.value as QueuedAsk).filter((q) => !notebookId || q.notebookId === notebookId).sort((a, b) => a.createdAt - b.createdAt);
}

/** Takes a question back before it's sent. */
export async function cancelAsk(clientRequestId: string) {
  await db.meta.delete(KEY + clientRequestId);
  changed();
}

let draining: Promise<DeliveredAsk[]> | null = null;

/**
 * Sends every waiting question, in order, once at a time across this tab (and across tabs, with
 * Web Locks where there are). Stops at the first that can't connect; one the server refuses is
 * marked failed with its reason and the rest go on.
 */
export function drainOutbox(send: Pick<typeof api, "createThread" | "sendTurn"> = api): Promise<DeliveredAsk[]> {
  if (draining) return draining;
  const run = async () => {
    const delivered: DeliveredAsk[] = [];
    for (const q of await queuedAsks()) {
      if (q.status === "failed") continue;
      try {
        let threadId = q.threadId;
        if (!threadId) {
          threadId = (await send.createThread({ notebookId: q.notebookId, agent: q.agent, options: q.threadOptions, clientRequestId: q.threadClientId })).thread.id;
          // Known from now on, so a retry of the turn goes to the same chat.
          await db.meta.put({ key: KEY + q.clientRequestId, value: { ...q, threadId, status: "sending" } });
        }
        const sent = await send.sendTurn(threadId, { question: q.question, files: q.files, uploads: [], context: q.context, options: q.options, clientRequestId: q.clientRequestId, trace: { "client.queued": q.createdAt, "client.sent": Date.now() } });
        await db.meta.delete(KEY + q.clientRequestId);
        delivered.push({ clientRequestId: q.clientRequestId, threadId, jobId: sent.turn.jobId, sectionId: q.sectionId, notebookId: q.notebookId });
      } catch (e) {
        if (isOffline(e)) break;
        await db.meta.put({ key: KEY + q.clientRequestId, value: { ...q, status: "failed", error: (e as Error).message } });
      }
    }
    changed();
    return delivered;
  };
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  const job: Promise<DeliveredAsk[]> = (locks ? (locks.request("padsync-ask-outbox", run) as unknown as Promise<DeliveredAsk[]>) : run()).finally(() => { draining = null; });
  draining = job;
  return job;
}

let started = false;
/** Drains when the connection comes back, the page shows again, and now. */
export function startOutbox() {
  if (started || typeof window === "undefined") return;
  started = true;
  const go = () => { if (navigator.onLine !== false) void drainOutbox().catch(() => {}); };
  window.addEventListener("online", go);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") go(); });
  go();
}
