import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/lib/db";
import { OfflineError } from "@/lib/offline-error";
import { cancelAsk, drainOutbox, enqueueAsk, queuedAsks } from "@/lib/offline-ask";
import type { NewThread, NewTurn, ThreadSummary, Turn } from "@/lib/chat-types";

// FT-032: a question asked offline on section A is sent once when the connection is back, to the
// chat it was asked in, with section A's context — though the page moved on, the queue drained
// twice at once, and one reply was lost on the way back. The server here keeps the Worker's rule
// (a client request id makes one thread or turn: tests/worker-api-chat.test.ts checks the real one).

interface Job { id: string; thread_id: string; question: string; chat_context: string }
const server = { threads: new Map<string, string>(), jobs: new Map<string, Job>(), known: new Set<string>() };
/** POST /api/chat/threads and /turns, by client request id as worker/src/api/chat.ts does. */
async function call(_t: unknown, _m: string, path: string, input: object): Promise<{ status: number; body: Record<string, unknown> }> {
  const body = input as Record<string, unknown>;
  if (path === "/api/chat/threads") {
    const key = String(body.clientRequestId ?? Math.random());
    if (!server.threads.has(key)) server.threads.set(key, `chat_${server.threads.size + 1}`);
    const id = server.threads.get(key)!;
    server.known.add(id);
    return { status: 201, body: { thread: { id } } };
  }
  const threadId = path.split("/")[4];
  if (!server.known.has(threadId)) return { status: 404, body: { error: "Thread not found" } };
  const key = `${threadId}:${String(body.clientRequestId ?? Math.random())}`;
  if (!server.jobs.has(key)) server.jobs.set(key, { id: `job_${server.jobs.size + 1}`, thread_id: threadId, question: String(body.question), chat_context: JSON.stringify(body.context) });
  return { status: 201, body: { turn: { jobId: server.jobs.get(key)!.id } } };
}
const t = null;
let calls = 0;
/** The Worker's routes, with the first turn's reply lost after the server took it when `dropFirst`. */
const worker = (o: { dropFirst?: boolean; offline?: boolean } = {}) => ({
  createThread: async (input: NewThread) => {
    if (o.offline) throw new OfflineError("offline");
    return (await call(t, "POST", "/api/chat/threads", input)).body as { thread: ThreadSummary };
  },
  sendTurn: async (id: string, input: NewTurn) => {
    if (o.offline) throw new OfflineError("offline");
    const r = await call(t, "POST", `/api/chat/threads/${id}/turns`, input);
    if (o.dropFirst && calls++ === 0) throw new OfflineError("the reply never came back");
    if (r.status >= 400) throw new Error(String(r.body.error));
    return r.body as { turn: Turn };
  },
});
const ask = (sectionId: string, threadId: string | null = null) => enqueueAsk({
  notebookId: "nb", sectionId, threadId, agent: "claude", threadOptions: {}, question: `Why does line 3 follow? (asked on ${sectionId})`,
  files: [{ path: "context.md", mime: "text/markdown", text: `# Section ${sectionId}` }], context: { scope: "section", sectionIds: [sectionId], label: "Section A", bytes: 10, tokens: 3 },
});
const jobs = () => [...server.jobs.values()];

beforeEach(async () => {
  server.threads.clear();
  server.jobs.clear();
  server.known.clear();
  calls = 0;
  await db.meta.clear();
});

describe("asking offline", () => {
  it("keeps the question, then sends it exactly once to its original section across two reconnects and a lost reply", async () => {
    const q = await ask("section-A");
    // Offline: nothing goes, and it stays waiting.
    expect(await drainOutbox(worker({ offline: true }))).toEqual([]);
    expect((await queuedAsks("nb")).map((x) => x.status)).toEqual(["queued"]);
    // (The reader moves on to section B meanwhile: the question stays pinned to A.)
    // Back online: the first send's reply is lost after the server made the turn.
    expect(await drainOutbox(worker({ dropFirst: true }))).toEqual([]);
    expect(jobs()).toHaveLength(1);
    // Reconnected twice: two drains at once.
    const [a, b] = await Promise.all([drainOutbox(worker()), drainOutbox(worker())]);
    expect(a).toBe(b); // one drain ran; the other waited for it
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ clientRequestId: q.clientRequestId, sectionId: "section-A", notebookId: "nb" });
    // Once more for good measure: nothing left to send.
    expect(await drainOutbox(worker())).toEqual([]);
    const rows = jobs();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(a[0].jobId);
    expect(JSON.parse(rows[0].chat_context).sectionIds).toEqual(["section-A"]);
    expect(server.threads.size).toBe(1);
    expect(await queuedAsks()).toEqual([]);
  });

  it("goes into the chat it was asked in, keeps failures with their reason, and can be taken back", async () => {
    const thread = (await call(t, "POST", "/api/chat/threads", { notebookId: "nb", agent: "claude" })).body.thread as ThreadSummary;
    await ask("section-A", thread.id);
    const gone = await ask("section-B", "chat_000000000000000000000000");
    const kept = await ask("section-C");
    await cancelAsk(kept.clientRequestId);
    const sent = await drainOutbox(worker());
    expect(sent.map((s) => [s.threadId, s.sectionId])).toEqual([[thread.id, "section-A"]]);
    const left = await queuedAsks();
    expect(left.map((x) => [x.clientRequestId, x.status])).toEqual([[gone.clientRequestId, "failed"]]);
    expect(left[0].error).toMatch(/not found/i);
  });
});
