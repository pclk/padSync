import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyTurnDelta, mergeTurns, pollCursor, uploadSpecs, uploadTurnInputs } from "../src/lib/chat-api";
import type { Turn } from "../src/lib/chat-types";
import { PART_CHARS } from "../src/lib/uploads";
import { testRoom, type TestRoom } from "./helpers/room";
import { bridgeToken, call, type Json } from "./helpers/room-api";
import { MAX_SQL_BINDS, STALE_AFTER_MS, subtasksOf } from "../worker/src/api/jobs";

// Chat threads in the Worker's API: the contract of the Next routes they replace
// (tests/chat-server-core.test.ts, tests/chat-voice-server.test.ts, tests/chat-api-regression.test.ts).

let t: TestRoom;
let mac: { token: string; id: string };
let other: { token: string; id: string };

const newThread = async (o: Record<string, unknown> = {}) => (await call(t, "POST", "/api/chat/threads", { notebookId: "nb", agent: "claude", ...o })).body.thread as Json;
const send = (id: string, body: Record<string, unknown> = {}) => call(t, "POST", `/api/chat/threads/${id}/turns`, { question: "hello", files: [], uploads: [], ...body });
const turnOf = async (id: string, body?: Record<string, unknown>) => (await send(id, body)).body.turn as Json;
const turns = async (id: string, q = "") => (await call(t, "GET", `/api/chat/threads/${id}${q}`)).body.turns as Json[];
const getThread = async (id: string) => (await call(t, "GET", `/api/chat/threads/${id}`)).body.thread as Json;
const claim = async (b = mac, features = ["chat"], agents = ["claude", "codex"]) => (await call(t, "POST", "/api/bridge/claim", { agents, features }, { bearer: b.token })).body.job as Json;
const update = (jobId: string, body: Record<string, unknown>, b = mac) => call(t, "POST", `/api/bridge/jobs/${jobId}`, body, { bearer: b.token });
const row = <T = Json>(q: string, ...binds: (string | number)[]) => t.room.sql.exec(q, ...binds).toArray() as T[];
const session = (id: string) => JSON.parse(row<{ s: string | null }>("select agent_session as s from chat_threads where id = ?", id)[0].s ?? "null");
const voice = { path: "voice-message.webm", mime: "audio/webm", base64: "GkXfow==" };

beforeEach(async () => {
  t = testRoom();
  mac = await bridgeToken(t, "Mac");
  other = await bridgeToken(t, "Other");
});

describe("threads", () => {
  it("CRUD, title and turn text search, archived filter, soft delete cancels running turns", async () => {
    const th = await newThread();
    expect(th).toMatchObject({ notebookId: "nb", title: "", agent: "claude", options: {}, pinned: false, archived: false, turnCount: 0, lastStatus: null, preview: "", forkedFrom: null, lastMessageAt: null });
    await send(th.id, { question: "first question\nrest" });
    expect(await getThread(th.id)).toMatchObject({ title: "first question", turnCount: 1, lastStatus: "queued", preview: "first question\nrest" });
    const list = (q: string) => call(t, "GET", `/api/chat/threads${q}`).then((r) => r.body.threads as Json[]);
    expect(await list("?q=REST")).toHaveLength(1);
    expect(await list("?q=nothing")).toHaveLength(0);
    expect((await call(t, "PATCH", `/api/chat/threads/${th.id}`, { title: "renamed", archived: true, pinned: true })).body.thread).toMatchObject({ title: "renamed", archived: true, pinned: true });
    expect(await list("")).toHaveLength(0);
    expect(await list("?archived=1&q=renamed")).toHaveLength(1);
    expect(await list("?archived=1&notebookId=other")).toHaveLength(0);
    await claim();
    expect((await call(t, "DELETE", `/api/chat/threads/${th.id}`)).body).toEqual({ ok: true });
    expect((await call(t, "GET", `/api/chat/threads/${th.id}`)).status).toBe(404);
    expect(row("select status from jobs")).toEqual([{ status: "cancelled" }]);
  });

  it("lists pinned first, then by last message, with the bridge's last activity", async () => {
    const a = await newThread({ title: "a" });
    const b = await newThread({ title: "b" });
    const c = await newThread({ title: "c" });
    t.setNow(Date.now() + 1000);
    await send(a.id);
    t.setNow(Date.now() + 2000);
    await send(b.id);
    await call(t, "PATCH", `/api/chat/threads/${c.id}`, { pinned: true });
    const { body } = await call(t, "GET", "/api/chat/threads?notebookId=nb");
    expect(body.threads.map((x: Json) => x.title)).toEqual(["c", "b", "a"]);
    expect(body).toHaveProperty("bridgeSeenAt", null);
  });

  it("validates, 404s unknown threads, and needs a session", async () => {
    expect((await call(t, "POST", "/api/chat/threads", { agent: "gpt" })).status).toBe(400);
    expect((await call(t, "PATCH", "/api/chat/threads/nope", { title: "x" })).status).toBe(404);
    expect((await send("nope")).status).toBe(404);
    expect((await call(t, "GET", "/api/chat/threads/nope?since=garbage")).status).toBe(400);
    expect((await t.fetch("/api/chat/threads")).status).toBe(401);
    expect((await call(t, "GET", "/api/chat/threads", undefined, { bearer: mac.token })).status).toBe(403);
    const th = await newThread();
    expect((await send(th.id, { question: "" })).body.error).toBe("Invalid attachments");
    expect((await send(th.id, { files: [{ path: "../x.md", mime: "text/markdown", text: "x" }] })).status).toBe(400);
  });

  it("makes one thread and one turn per client request id, however often it's sent (FT-032)", async () => {
    const a = await newThread({ clientRequestId: "thread-req-0001" });
    const again = await newThread({ clientRequestId: "thread-req-0001" });
    expect(again.id).toBe(a.id);
    expect(row("select count(*) as n from chat_threads")).toEqual([{ n: 1 }]);
    const first = await turnOf(a.id as string, { question: "offline question", clientRequestId: "ask-req-0001" });
    // The reply was lost on reconnect, and the queue drained twice more.
    const second = await turnOf(a.id as string, { question: "offline question", clientRequestId: "ask-req-0001" });
    const third = await turnOf(a.id as string, { question: "offline question", clientRequestId: "ask-req-0001" });
    expect([second.jobId, third.jobId]).toEqual([first.jobId, first.jobId]);
    expect(second.turn).toBe(first.turn);
    expect(row("select count(*) as n from jobs where thread_id = ?", a.id as string)).toEqual([{ n: 1 }]);
    // A different request is a new turn; the same key in another thread is its own.
    const other = await turnOf(a.id as string, { question: "next", clientRequestId: "ask-req-0002" });
    expect(other.turn).toBe((first.turn as number) + 1);
    const b = await newThread();
    expect((await turnOf(b.id as string, { clientRequestId: "ask-req-0001" })).jobId).not.toBe(first.jobId);
    expect((await send(a.id as string, { clientRequestId: "bad id!" })).status).toBe(400);
  });

  it("allocates turns uniquely and without gaps", async () => {
    const th = await newThread();
    await Promise.all(Array.from({ length: 8 }, () => send(th.id)));
    expect((await turns(th.id)).map((x) => x.turn)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe("claiming and streaming", () => {
  it.each(["done", "error", "cancelled"] as const)("a thread's turns run in order; %s releases the next; an old bridge gets none", async (status) => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await send(th.id);
    expect(await claim(mac, [])).toBeNull();
    expect((await claim()).id).toBe(a.jobId);
    expect(await claim(other)).toBeNull();
    t.sent.bridges.length = 0;
    if (status === "cancelled") await call(t, "POST", `/api/jobs/${a.jobId}/cancel`);
    else await update(a.jobId, { status });
    expect(t.sent.bridges).toEqual([{ t: "jobs" }]); // the next turn can run now
    expect(await claim(other)).not.toBeNull();
  });

  it("keeps the notebook's quota choice for one turn without rerouting or changing the chat default", async () => {
    const pref = { autoRoute: true, verify: true };
    await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: pref });
    const th = await newThread({ agent: "codex" });
    const options = { pinnedAgent: "claude", account: "claude_work", model: "sonnet" };
    const turn = await turnOf(th.id, { options });
    expect(await claim(mac, ["chat"], ["codex"])).toBeNull();
    expect(await claim()).toMatchObject({ agent: "claude", options, subagents: { pref: { autoRoute: false, verify: true } } });
    await update(turn.jobId, { status: "done", output: "ok" });
    await send(th.id);
    expect(await claim()).toMatchObject({ agent: "codex", subagents: { pref }, history: [{ output: "ok" }] });
  });

  it("hands the bridge the thread's session and earlier answers", async () => {
    const th = await newThread({ agent: "codex", options: { account: "codex_work" } });
    const a = await turnOf(th.id, { question: "q1" });
    expect((await claim()).history).toEqual([]);
    await update(a.jobId, { status: "done", output: "a1", sessionId: "s1" });
    expect(session(th.id)).toEqual({ agent: "codex", sessionId: "s1", account: "codex_work" });
    await send(th.id, { question: "q2" });
    const job = await claim();
    expect(job).toMatchObject({ kind: "chat", options: { account: "codex_work" }, thread: { agent: "codex", agent_session: { agent: "codex", sessionId: "s1", account: "codex_work" } }, history: [{ question: "q1", output: "a1" }] });
  });

  it("since/from polls return changed turns and delta output; keeps the final session", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    await update(a.jobId, { output: "abcdef" });
    expect((await turns(th.id, "?from=1:3"))[0]).toMatchObject({ output: "def", outputOffset: 3 });
    expect((await turns(th.id, "?since=2099-01-01T00:00:00Z&from=1:6")).map((x) => x.output)).toEqual([""]);
    await update(a.jobId, { status: "done", sessionId: "session" });
    expect(await turns(th.id, "?since=2099-01-01T00:00:00Z")).toEqual([]);
    expect(session(th.id)).toEqual({ agent: "claude", sessionId: "session" });
    const res = await call(t, "GET", `/api/chat/threads/${th.id}`);
    expect(res.body).toMatchObject({ thread: { id: th.id }, now: expect.any(String), serverTime: expect.any(Number), bridgeSeenAt: expect.any(String) });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("thinking streams beside the answer, as deltas past the device's cursor", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    await update(a.jobId, { thinking: "Checking" });
    await update(a.jobId, { thinkingAppend: " the sign.", append: "It" });
    const [r] = await turns(th.id, "?from=1:0:8");
    expect([r.thinking, r.thinkingOffset, r.output]).toEqual([" the sign.", 8, "It"]);
    expect((await turns(th.id, "?from=1:2"))[0].thinking).toBe("Checking the sign.");
    await update(a.jobId, { status: "done", output: "It is 9/2.", thinking: "Checking the sign." });
    const [done] = await turns(th.id, "?from=1:10:18");
    expect([done.thinking, done.thinkingOffset]).toEqual(["Checking the sign.", 0]);
    expect((await update(a.jobId, { thinking: "a", thinkingAppend: "b" })).status).toBe(400);
  });

  it("code point deltas merge correctly across emoji polls", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    let local: Turn[] = [];
    for (const [i, output] of ["😀", "😀𝑥", "😀𝑥 text"].entries()) {
      await update(a.jobId, { output });
      const incoming = (await turns(th.id, `?from=${pollCursor(local)}`)) as Turn[];
      incoming[0].updatedAt = String(i + 1);
      local = mergeTurns(local, incoming);
      expect(local[0].output).toBe(output);
    }
  });

  it("stamps the server's side of the latency trace and keeps the device's and bridge's", async () => {
    const th = await newThread();
    await send(th.id, { question: "hi", trace: { "client.pressed": 1, "client.sent": 2 } });
    const job = await claim();
    await update(job.id, { output: "", trace: { "bridge.claimed": 5 } });
    await update(job.id, { output: "Hel", trace: { "bridge.first_text": 6 } });
    await update(job.id, { output: "Hello", status: "done", trace: { "bridge.final_sent": 7 } });
    const trace = (await turns(th.id))[0].trace;
    expect(trace).toMatchObject({ "client.pressed": 1, "client.sent": 2, "bridge.claimed": 5, "bridge.first_text": 6, "bridge.final_sent": 7 });
    for (const k of ["server.received", "server.created", "server.claimed", "server.first_output", "server.finished"]) expect(typeof trace[k]).toBe("number");
    expect(trace["server.created"]).toBeLessThanOrEqual(trace["server.claimed"]);
    expect(trace["server.first_output"]).toBeLessThanOrEqual(trace["server.finished"]);
  });
});

describe("voice", () => {
  it("a voice turn waits for a bridge that transcribes, which fills the question and title", async () => {
    const th = await newThread();
    const sent = await turnOf(th.id, { question: "", files: [voice] });
    expect(sent.question).toBe("");
    expect(await claim(other, ["chat"])).toBeNull();
    const job = await claim(mac, ["chat", "voice"]);
    expect(job.files.map((f: Json) => f.path)).toEqual(["voice-message.webm"]);
    await update(job.id, { question: "Explain the Krebs cycle" });
    await update(job.id, { question: "something else" });
    expect((await turns(th.id))[0].question).toBe("Explain the Krebs cycle");
    expect((await getThread(th.id)).title).toBe("Explain the Krebs cycle");
  });

  it("plain turns ignore a question update; empty turns without one recording are refused", async () => {
    const th = await newThread();
    await send(th.id, { question: "typed" });
    const job = await claim(mac, ["chat", "voice"]);
    await update(job.id, { question: "nope" });
    expect((await turns(th.id))[0].question).toBe("typed");
    expect((await send(th.id, { question: "" })).status).toBe(400);
    expect((await send(th.id, { question: "", files: [voice, { ...voice, path: "voice-message.ogg", mime: "audio/ogg" }] })).status).toBe(400);
  });

  it("regenerate drops a transcribed recording but resends one that was never transcribed", async () => {
    const th = await newThread();
    await send(th.id, { question: "", files: [voice] });
    let job = await claim(mac, ["chat", "voice"]);
    await update(job.id, { status: "error", error: "speech worker exited" });
    const retry = (await call(t, "POST", `/api/chat/threads/${th.id}/turns/1/regenerate`)).body.turn;
    expect(retry.attachments.map((a: Json) => a.path)).toEqual(["voice-message.webm"]);
    job = await claim(mac, ["chat", "voice"]);
    await update(job.id, { question: "heard it" });
    await update(job.id, { status: "done", output: "answer" });
    const again = (await call(t, "POST", `/api/chat/threads/${th.id}/turns/2/regenerate`)).body.turn;
    expect(again.question).toBe("heard it");
    expect(again.attachments).toEqual([]);
  });
});

describe("regenerate, fork and edit", () => {
  const regenerate = (id: string, n: number | string) => call(t, "POST", `/api/chat/threads/${id}/turns/${n}/regenerate`);

  it("regenerates only the last turn; a fork copies done turns up to N without the session", async () => {
    const th = await newThread();
    await send(th.id);
    const second = await turnOf(th.id);
    expect((await regenerate(th.id, 1)).status).toBe(409);
    expect((await regenerate(th.id, "x")).status).toBe(409);
    expect((await regenerate(th.id, 2)).body.turn.turn).toBe(3);
    t.room.sql.exec("update jobs set status = 'done', output = 'a1' where thread_id = ? and turn = 1", th.id);
    t.room.sql.exec("update chat_threads set agent_session = '{\"sessionId\":\"s\"}' where id = ?", th.id);
    const fork = await call(t, "POST", `/api/chat/threads/${th.id}/fork`, { uptoTurn: 2, title: "Fork" });
    expect(fork.status).toBe(201);
    expect(fork.body.thread).toMatchObject({ title: "Fork", forkedFrom: { threadId: th.id, turn: 2 }, turnCount: 1 });
    expect((await turns(fork.body.thread.id)).map((x) => [x.turn, x.output, x.status])).toEqual([[1, "a1", "done"]]);
    expect(session(fork.body.thread.id)).toBeNull();
    expect((await send(fork.body.thread.id)).body.turn.turn).toBe(2);
    expect(second.turn).toBe(2);
    expect((await call(t, "POST", `/api/chat/threads/${th.id}/fork`, { uptoTurn: -1 })).status).toBe(400);
    expect((await call(t, "POST", "/api/chat/threads/nope/fork", { uptoTurn: 1 })).status).toBe(404);
  });

  it("regeneration keeps inline attachments and context after the inputs are cleared", async () => {
    const th = await newThread();
    const context = { scope: "section", sectionIds: ["s"], label: "section", bytes: 8, tokens: 2 };
    const a = await turnOf(th.id, { question: "read", files: [{ path: "note.md", mime: "text/markdown", text: "contents" }], context });
    await claim();
    await update(a.jobId, { status: "done" });
    const next = (await regenerate(th.id, 1)).body.turn;
    expect(next.attachments[0].path).toBe("note.md");
    expect(next.context?.label).toBe("section");
    expect((await claim()).files[0].text).toBe("contents");
  });

  it("shows a picture a question was sent with, until the next question", async () => {
    const th = await newThread();
    const files = [
      { path: "renders/03-vectors.png", mime: "image/png", base64: "iVBORw==" },
      { path: "notebook.md", mime: "text/markdown", text: "words" },
    ];
    const a = await turnOf(th.id, { question: "check", files, uploads: [{ path: "scan.png", mime: "image/png", size: 4, parts: 1 }] });
    const get = (path: string, jobId = a.jobId, as: "session" | "none" = "session") => t.fetch(`/api/chat/turns/${jobId}/file?path=${encodeURIComponent(path)}`, { as });
    const shown = await get("renders/03-vectors.png");
    expect(shown.status).toBe(200);
    expect(shown.headers.get("content-type")).toBe("image/png");
    expect(shown.headers.get("x-content-type-options")).toBe("nosniff");
    expect([...new Uint8Array(await shown.arrayBuffer())]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // An upload shows once every part of it is in.
    expect((await get("scan.png")).status).toBe(404);
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "scan.png", part: 0, data: "QQ==" });
    expect(await (await get("scan.png")).text()).toBe("A");
    // Only pictures and PDFs, only that turn's, only signed in.
    expect((await get("notebook.md")).status).toBe(404);
    expect((await get("other.png")).status).toBe(404);
    expect((await get("renders/03-vectors.png", "another")).status).toBe(404);
    expect((await get("renders/03-vectors.png", a.jobId, "none")).status).toBe(401);
    // Still there after the answer, and let go with the next question.
    await claim();
    await update(a.jobId, { status: "done" });
    expect((await get("renders/03-vectors.png")).status).toBe(200);
    expect((await get("scan.png")).status).toBe(200);
    await send(th.id);
    expect((await get("renders/03-vectors.png")).status).toBe(404);
  });

  it("regeneration reuses uploaded parts after the bridge finished, and after a cancel", async () => {
    const th = await newThread();
    const a = await turnOf(th.id, { question: "read", uploads: [{ path: "scan.png", mime: "image/png", size: 4, parts: 1 }] });
    expect(a.status).toBe("uploading");
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "scan.png", part: 0, data: "QQ==" });
    await claim();
    await update(a.jobId, { status: "done" });
    const next = (await regenerate(th.id, 1)).body.turn;
    expect(next.status).toBe("queued");
    expect(row("select data from job_inputs where job_id = ?", next.jobId)).toEqual([{ data: "QQ==" }]);
    await call(t, "POST", `/api/jobs/${next.jobId}/cancel`);
    expect((await regenerate(th.id, 2)).body.turn.status).toBe("queued");
  });

  // PS-068: a turn stopped mid-upload can't be regenerated, and nothing is left blocking the thread.
  it("refuses to regenerate a turn whose upload never finished, and the thread goes on", async () => {
    const th = await newThread();
    const a = await turnOf(th.id, { question: "read", uploads: [{ path: "big.pdf", mime: "application/pdf", size: PART_CHARS + 4, parts: 2 }] });
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "big.pdf", part: 0, data: "A".repeat(PART_CHARS) });
    await call(t, "POST", `/api/jobs/${a.jobId}/cancel`);
    const r = await regenerate(th.id, 1);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/re-attach/i);
    expect(row("select turn from jobs where thread_id = ? and status = 'uploading'", th.id)).toEqual([]);
    const next = await turnOf(th.id, { question: "next" });
    expect((await claim()).id).toBe(next.jobId);
  });

  it("queues a regenerated turn with all its parts at once", async () => {
    const th = await newThread();
    const a = await turnOf(th.id, { question: "read", uploads: [{ path: "big.pdf", mime: "application/pdf", size: PART_CHARS + 4, parts: 2 }] });
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "big.pdf", part: 0, data: "A".repeat(PART_CHARS) });
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "big.pdf", part: 1, data: "QQ==" });
    await claim();
    await update(a.jobId, { status: "done" });
    const r = await regenerate(th.id, 1);
    expect(r.status).toBe(201);
    expect(r.body.turn.status).toBe("queued");
    expect(row("select path, part from job_inputs where job_id = ? order by part", r.body.turn.jobId)).toEqual([{ path: "big.pdf", part: 0 }, { path: "big.pdf", part: 1 }]);
    expect((await claim()).id).toBe(r.body.turn.jobId);
  });

  // PS-071: a turn that ends after a newer one was sent lets go of its replay copy.
  it.each(["finish", "cancel"])("drops an older turn's replay copy when it ends (%s) after a newer turn", async (how) => {
    const th = await newThread();
    const one = await turnOf(th.id, { question: "first", files: [{ path: "a.md", mime: "text/markdown", text: "first" }] });
    await claim();
    const two = await turnOf(th.id, { question: "second", files: [{ path: "b.md", mime: "text/markdown", text: "second" }] });
    t.room.sql.exec("insert into chat_input_parts (job_id, path, part, data) values (?, 'x.pdf', 0, 'QQ==')", one.jobId);
    expect(row("select chat_files is not null as kept from jobs where id = ?", one.jobId)).toEqual([{ kept: 1 }]);
    if (how === "finish") await update(one.jobId, { status: "done", output: "ok" });
    else await call(t, "POST", `/api/jobs/${one.jobId}/cancel`);
    expect(row("select chat_files from jobs where id = ?", one.jobId)).toEqual([{ chat_files: null }]);
    expect(row("select * from chat_input_parts where job_id = ?", one.jobId)).toEqual([]);
    expect(row("select chat_files is not null as kept from jobs where id = ?", two.jobId)).toEqual([{ kept: 1 }]);
    await update((await claim()).id, { status: "done", output: "ok" });
    const again = await regenerate(th.id, 2);
    expect(again.status).toBe(201);
    expect((await claim()).files[0].text).toBe("second");
  });

  it("three turns keep only the latest replay data; deleting drops all of it", async () => {
    const th = await newThread();
    for (let i = 0; i < 3; i++) {
      await send(th.id, { question: "read", files: [{ path: "x.md", mime: "text/markdown", text: "bundle" }] });
      if (i < 2) await update((await claim()).id, { status: "done", output: "ok" });
    }
    expect(row("select turn from jobs where thread_id = ? and chat_files is not null order by turn", th.id)).toEqual([{ turn: 3 }]);
    await call(t, "DELETE", `/api/chat/threads/${th.id}`);
    expect(row("select id from jobs where chat_files is not null")).toEqual([]);
  });

  it("edit forks history and replays the original inputs; expired replay is a conflict", async () => {
    const th = await newThread();
    await send(th.id, { question: "read", files: [{ path: "x.md", mime: "text/markdown", text: "bundle" }] });
    const edit = (q: string) => call(t, "POST", `/api/chat/threads/${th.id}/turns/1/edit`, { question: q });
    const fork = await edit("edited");
    expect(fork.status).toBe(201);
    const [first] = await turns(fork.body.thread.id);
    expect(first).toMatchObject({ question: "edited", attachments: [{ path: "x.md" }] });
    expect((await call(t, "POST", `/api/chat/threads/${th.id}/turns/1/edit`, { question: "" })).status).toBe(400);
    expect((await call(t, "POST", `/api/chat/threads/${th.id}/turns/9/edit`, { question: "x" })).status).toBe(404);
    // Turn 1 still waits, so it keeps its inputs; once answered, a newer turn drops them.
    for (let j = await claim(); j; j = await claim()) await update(j.id, { status: "done", output: "ok" });
    await send(th.id);
    const again = await edit("again");
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/re-attach/i);
  });

  it("uploaded replay is bounded across completion and thread deletion", async () => {
    const th = await newThread();
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const a = await turnOf(th.id, { question: "read", uploads: [{ path: "x.pdf", mime: "application/pdf", size: 4, parts: 1 }] });
      ids.push(a.jobId);
      await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "x.pdf", part: 0, data: "QQ==" });
      await claim();
      await update(a.jobId, { status: "done" });
    }
    expect(row("select job_id from chat_input_parts")).toEqual([{ job_id: ids[2] }]);
    await call(t, "DELETE", `/api/chat/threads/${th.id}`);
    expect(row("select * from chat_input_parts")).toEqual([]);
    expect(row("select * from job_inputs")).toEqual([]);
  });
});

describe("uploads from the client", () => {
  it("splits uploads and queues a chat turn through the inputs route", async () => {
    const th = await newThread({ notebookId: "" });
    const files = [{ path: "scan.pdf", mime: "application/pdf", base64: "A".repeat(PART_CHARS) + "QQ==" }];
    const job = await turnOf(th.id, { question: "read", uploads: uploadSpecs(files) });
    expect(job.status).toBe("uploading");
    const lengths: number[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      lengths.push(JSON.parse(init.body as string).data.length);
      return t.fetch(url, { ...init, as: "session" });
    });
    try {
      await uploadTurnInputs(job.jobId, files);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(lengths).toEqual([PART_CHARS, 4]);
    expect((await turns(th.id))[0].status).toBe("queued");
  });
});

describe("realtime hints", () => {
  const hints = () => t.sent.devices.filter((f): f is { t: string; threadId: string; at: number } => (f as Json).t === "chat");

  it("tell devices whenever a thread's turns change, but not on a heartbeat", async () => {
    const th = await newThread();
    t.sent.devices.length = 0;
    const a = await turnOf(th.id);
    expect(hints()).toEqual([{ t: "chat", threadId: th.id, at: expect.any(Number) }]);
    const steps: [string, () => Promise<unknown>][] = [
      ["claimed", () => claim()],
      ["streamed", () => update(a.jobId, { append: "Hi" })],
      ["thinking", () => update(a.jobId, { thinkingAppend: "hm" })],
      ["finished", () => update(a.jobId, { status: "done" })],
      ["renamed", () => call(t, "PATCH", `/api/chat/threads/${th.id}`, { title: "x" })],
      ["regenerated", () => call(t, "POST", `/api/chat/threads/${th.id}/turns/1/regenerate`)],
      ["deleted", () => call(t, "DELETE", `/api/chat/threads/${th.id}`)],
    ];
    for (const [what, step] of steps) {
      t.sent.devices.length = 0;
      await step();
      expect(hints().map((h) => h.threadId), what).toContain(th.id);
    }
  });

  it("streamed text rides on the hint, as code-point deltas a device can apply", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    const last = () => hints().at(-1) as Json;
    await update(a.jobId, { append: "Hi 😀" });
    expect(last().delta).toMatchObject({ jobId: a.jobId, turn: 1, status: "running", output: { offset: 0, text: "Hi 😀" }, thinking: { offset: 0, text: "" } });
    await update(a.jobId, { append: " there", thinkingAppend: "hm" });
    expect(last().delta).toMatchObject({ output: { offset: 4, text: " there" }, thinking: { offset: 0, text: "hm" } });
    const shown = await turns(th.id);
    // Later than what the device holds: a delta from the same millisecond would be ignored as old.
    t.setNow(Date.now() + 1000);
    await update(a.jobId, { append: "!" });
    expect(applyTurnDelta(shown, last().delta)![0].output).toBe("Hi 😀 there!");
    // A whole answer resent, and the finish, go without text: the device fetches them.
    await update(a.jobId, { output: "x".repeat(40_000) });
    expect(last().delta).toBeUndefined();
    await update(a.jobId, { status: "done" });
    expect(last().delta).toBeUndefined();
  });

  it("a heartbeat, a trace or an ask job sends no chat hint; cancelling and uploads do", async () => {
    const th = await newThread();
    const a = await turnOf(th.id, { uploads: [{ path: "x.pdf", mime: "application/pdf", size: 4, parts: 1 }] });
    t.sent.devices.length = 0;
    await call(t, "PUT", `/api/jobs/${a.jobId}/inputs`, { path: "x.pdf", part: 0, data: "QQ==" });
    expect(hints()).toHaveLength(1);
    await claim();
    t.sent.devices.length = 0;
    await update(a.jobId, {});
    await update(a.jobId, { trace: { "bridge.x": 1 } });
    await call(t, "POST", `/api/jobs/${a.jobId}/trace`, { trace: { "client.x": 1 } });
    await call(t, "POST", "/api/jobs", { notebookId: "nb", agent: "claude", question: "q" });
    expect(hints()).toEqual([]);
    await call(t, "POST", `/api/jobs/${a.jobId}/cancel`);
    expect(hints()).toHaveLength(1);
  });

  it("the old live-query endpoint tells clients to poll, without a database lookup", async () => {
    expect((await call(t, "POST", "/api/chat/threads/anything/live")).body).toEqual({ enabled: false });
    expect((await t.fetch("/api/chat/threads/anything/live", { method: "POST" })).status).toBe(401);
  });

  it("a new turn wakes the bridge unless it still has uploads to come", async () => {
    const th = await newThread();
    t.sent.bridges.length = 0;
    await send(th.id);
    expect(t.sent.bridges).toEqual([{ t: "jobs" }]);
    t.sent.bridges.length = 0;
    await send(th.id, { uploads: [{ path: "x.pdf", mime: "application/pdf", size: 4, parts: 1 }] });
    expect(t.sent.bridges).toEqual([]);
  });
});

describe("stored once", () => {
  const file = { path: "notes.md", mime: "text/markdown", text: "# Notes" };

  it("a turn keeps its files in one column, and the bridge still gets them", async () => {
    const th = await newThread();
    const job = await turnOf(th.id, { files: [file] });
    expect(row("select files, chat_files from jobs where id = ?", job.jobId)[0]).toEqual({ files: null, chat_files: JSON.stringify([file]) });
    expect((await claim()).files).toEqual([file]);
  });

  it("a newer turn leaves an older one's files while it still waits or runs", async () => {
    const th = await newThread();
    const first = await turnOf(th.id, { files: [file] });
    await turnOf(th.id, { question: "next" });
    expect(row<{ f: string | null }>("select chat_files as f from jobs where id = ?", first.jobId)[0].f).not.toBeNull();
    const claimed = await claim();
    expect(claimed.id).toBe(first.jobId);
    expect(claimed.files).toEqual([file]);
    await update(first.jobId, { status: "done", output: "ok" });
    await turnOf(th.id, { question: "third" });
    expect(row<{ f: string | null }>("select chat_files as f from jobs where id = ?", first.jobId)[0].f).toBeNull();
  });
});

describe("applyTurnDelta", () => {
  const turn = { jobId: "j", turn: 1, status: "running", output: "ab😀", thinking: "", updatedAt: "2026-12-01T00:00:01.000Z" } as Json;
  const d = (o: Json) => ({ jobId: "j", turn: 1, status: "running", updatedAt: "2026-12-01T00:00:02.000Z", output: { offset: 3, text: "c" }, thinking: { offset: 0, text: "" }, ...o });
  it("extends by code points, ignores an older delta, and asks for a fetch on a gap or an unknown turn", () => {
    expect(applyTurnDelta([turn], d({}))![0].output).toBe("ab😀c");
    expect(applyTurnDelta([turn], d({ updatedAt: "2026-12-01T00:00:00.000Z" }))![0].output).toBe("ab😀");
    expect(applyTurnDelta([turn], d({ output: { offset: 9, text: "x" } }))).toBeNull();
    expect(applyTurnDelta([turn], d({ jobId: "other" }))).toBeNull();
  });
});

describe("sub-agents (docs/developer/09-chat-and-voice.md)", () => {
  const card = (id: string, o: Record<string, unknown> = {}) => ({ id, title: `check ${id}`, agent: "codex", account: "codex_personal", model: "gpt-6.2", effort: "high", status: "running", createdAt: 1, ...o });
  const save = (jobId: string, subtasks: unknown[], b = mac) => call(t, "POST", `/api/bridge/jobs/${jobId}/subtasks`, { subtasks }, { bearer: b.token });

  it("a claimed chat turn carries the sub-agent setting and the chat's hidden models", async () => {
    await call(t, "PUT", "/api/prefs", { key: "ai.pipelineSubagents", value: { enabled: false, models: {} } });
    const th = await newThread();
    await send(th.id);
    expect((await claim()).subagents).toEqual({ pref: null, disabled: {} });
    const pref = { enabled: true, models: { codex_personal: { "gpt-6.2": { min: "medium", max: "high" } } }, maxRunning: 2 };
    expect((await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: pref })).status).toBe(200);
    expect((await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: { ...pref, maxRunning: 9 } })).status).toBe(400);
    await send(th.id, { question: "again" });
    await update((await turns(th.id))[0].jobId, { status: "done", output: "a" });
    expect((await claim()).subagents).toEqual({ pref, disabled: {} });
  });

  it("shows the bridge's cards on the turn, even after it finished, and relays a cancel", async () => {
    const th = await newThread();
    await send(th.id);
    const job = await claim();
    expect((await save(job.id, [card("t1"), card("t2", { background: true })])).body).toEqual({ ok: true, cancel: [] });
    expect((await turns(th.id))[0].subtasks.map((s: Json) => s.id)).toEqual(["t1", "t2"]);
    // Another device's bridge, or a malformed card, is refused.
    expect((await save(job.id, [card("t3")], other)).status).toBe(409);
    expect((await save(job.id, [card("x1")])).status).toBe(400);
    await update(job.id, { status: "done", output: "answer" });
    const done = (await turns(th.id))[0];
    // A card changing after the reply is still fetched by devices that saw the finished turn.
    t.setNow(Date.now() + 5000);
    await save(job.id, [card("t2", { background: true, progress: "halfway" })]);
    const later = await turns(th.id, `?since=${encodeURIComponent(done.updatedAt)}`);
    expect(later.map((x: Json) => x.subtasks?.find((s: Json) => s.id === "t2")?.progress)).toEqual(["halfway"]);
    // The student stops t2; the bridge hears it with its next update. A finished one can't be stopped.
    expect((await call(t, "POST", `/api/jobs/${job.id}/subtasks/t2/cancel`)).body).toEqual({ ok: true });
    expect((await turns(th.id))[0].subtasks[1]).toMatchObject({ id: "t2", cancelRequested: true });
    await save(job.id, [card("t1", { status: "done", output: "fine" })]);
    expect((await save(job.id, [])).body.cancel).toEqual(["t2"]);
    expect((await call(t, "POST", `/api/jobs/${job.id}/subtasks/t1/cancel`)).status).toBe(409);
    expect((await call(t, "POST", `/api/jobs/${job.id}/subtasks/t9/cancel`)).status).toBe(404);
    await save(job.id, [card("t2", { status: "cancelled" })]);
    expect((await save(job.id, [])).body.cancel).toEqual([]);
  });

  it("publishes one finished study pack under the original lease with its source material", async () => {
    const th = await newThread();
    const note = { path: "notes.md", mime: "text/markdown", text: "The forest has three components." };
    await send(th.id, { question: "/study forests", files: [note] });
    const job = await claim();
    await update(job.id, { status: "done", output: "Started", sessionId: "old" });
    const publish = (claimId: string) => call(t, "POST", `/api/bridge/jobs/${job.id}/followup`,
      { claimId, results: "A forest has n-c edges.", studyPack: true, subtasks: ["t1"] }, { bearer: mac.token });
    expect((await publish("clm_stale")).status).toBe(409);
    expect((await publish(job.claimId)).body.turn).toBe(2);
    expect((await publish(job.claimId)).body.turn).toBe(2);
    const rows = await turns(th.id);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toMatchObject({ status: "done", output: "A forest has n-c edges.", question: "Study pack" });
    expect(await claim()).toBeNull();
    expect(session(th.id)).toBeNull();
    expect(JSON.parse(row("select chat_files from jobs where id = ?", rows[1].jobId)[0].chat_files)).toEqual([note]);
  });

  it("keeps the original attachment alongside ordinary background results", async () => {
    const th = await newThread();
    const note = { path: "notes.md", mime: "text/markdown", text: "Check me" };
    await send(th.id, { question: "look this up", files: [note] });
    const job = await claim();
    await update(job.id, { status: "done", output: "Started" });
    const body = { claimId: job.claimId, results: "Answer", subtasks: ["t1"] };
    const url = `/api/bridge/jobs/${job.id}/followup`;
    expect((await call(t, "POST", url, { ...body, studyPack: true }, { bearer: mac.token })).status).toBe(409);
    await call(t, "POST", url, body, { bearer: mac.token });
    expect((await claim()).files).toEqual([expect.objectContaining({ path: "subagent-results.md" }), note]);
  });

  it("hands background answers back to the lead as a new turn with the same model", async () => {
    const th = await newThread({ agent: "codex" });
    await send(th.id, { options: { model: "gpt-6.2", effort: "high", dialogue: true } });
    const job = await claim();
    await update(job.id, { status: "done", output: "first" });
    const r = await call(t, "POST", `/api/bridge/jobs/${job.id}/followup`, { results: "# Answers\nt1 says yes", subtasks: ["t1"] }, { bearer: mac.token });
    expect(r.body).toEqual({ ok: true, turn: 2 });
    const next = await claim();
    expect(next).toMatchObject({ agent: "codex", question: "The background sub-agent finished: its answer is attached.", options: { model: "gpt-6.2", effort: "high", followup: true } });
    expect(next.options.dialogue).toBeUndefined();
    expect(next.files).toEqual([expect.objectContaining({ path: "subagent-results.md", text: "# Answers\nt1 says yes" })]);
    // Only the device that ran the lead's turn.
    expect((await call(t, "POST", `/api/bridge/jobs/${job.id}/followup`, { results: "x", subtasks: [] }, { bearer: other.token })).status).toBe(409);
  });
});

describe("polling revisions (PS-047, PS-048)", () => {
  const poll = async (id: string, q: string) => (await call(t, "GET", `/api/chat/threads/${id}${q}`)).body as Json;
  const outRev = (jobId: string) => row<{ r: number }>("select output_rev as r from jobs where id = ?", jobId)[0].r;

  it("sends the whole answer after it was replaced, and deltas only for the same revision", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    await update(a.jobId, { output: "old answer" });
    const rev0 = outRev(a.jobId);
    // Appends and resends that extend the text keep the revision.
    await update(a.jobId, { append: "!" });
    await update(a.jobId, { output: "old answer! more" });
    expect(outRev(a.jobId)).toBe(rev0);
    const [delta] = (await poll(th.id, `?from=1:10:0:${rev0}:0`)).turns;
    expect([delta.output, delta.outputOffset]).toEqual(["! more", 10]);
    // Replaced (its realtime frame lost): the device's 10 characters belong to another text.
    await update(a.jobId, { output: "new answer plus" });
    expect(outRev(a.jobId)).toBe(rev0 + 1);
    const [full] = (await poll(th.id, `?from=1:10:0:${rev0}:0`)).turns;
    expect([full.output, full.outputOffset, full.outputRev]).toEqual(["new answer plus", 0, rev0 + 1]);
    const have = [{ ...delta, output: "old answer", outputOffset: 0, outputRev: rev0, rev: 1 } as Turn];
    expect(mergeTurns(have, [full])[0].output).toBe("new answer plus");
    // A delta of another revision is never spliced on.
    expect(mergeTurns(have, [{ ...full, output: " plus", outputOffset: 10 }])[0].output).toBe("old answer");
  });

  it("sends the whole answer of a reclaimed turn's new run", async () => {
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    await update(a.jobId, { output: "abandoned run" });
    const rev0 = outRev(a.jobId);
    t.room.sql.exec("update jobs set updated_at = updated_at - ? where id = ?", STALE_AFTER_MS + 5000, a.jobId);
    const other = await bridgeToken(t, "other");
    await claim(other);
    await update(a.jobId, { output: "fresh run longer text" }, other);
    const [r] = (await poll(th.id, `?from=1:13:0:${rev0}:0`)).turns;
    expect([r.output, r.outputOffset]).toEqual(["fresh run longer text", 0]);
  });

  it("orders changes made in the same millisecond, so a poll never misses a finish", async () => {
    t.setNow(1_800_000_000_000);
    const th = await newThread();
    const a = await turnOf(th.id);
    await claim();
    await update(a.jobId, { output: "partial" });
    const first = await poll(th.id, "");
    expect(first.turns[0].status).toBe("running");
    // Done in the same millisecond as that poll.
    await update(a.jobId, { output: "partial and done", status: "done" });
    const next = await poll(th.id, `?sinceRev=${first.rev}`);
    expect(next.turns.map((x: Json) => x.status)).toEqual(["done"]);
    expect(next.turns[0].rev).toBeGreaterThan(first.turns[0].rev);
    // The client keeps it although the time is the same.
    const merged = mergeTurns(first.turns, next.turns);
    expect([merged[0].status, merged[0].output]).toEqual(["done", "partial and done"]);
    expect(merged[0].updatedAt).toBe(first.turns[0].updatedAt);
    // Nothing changed since: only unfinished turns would come back.
    expect((await poll(th.id, `?sinceRev=${next.rev}`)).turns).toEqual([]);
    expect((await call(t, "GET", `/api/chat/threads/${th.id}?sinceRev=-1`)).status).toBe(400);
  });

  it("applies a realtime delta with the same time but a later rev, and refuses one of another revision", () => {
    const base = { jobId: "j", turn: 1, status: "running", output: "ab", outputOffset: 0, thinking: "", updatedAt: "2026-01-01T00:00:00.000Z", rev: 5, outputRev: 0, thinkingRev: 0 } as Turn;
    const same = { jobId: "j", turn: 1, status: "running" as const, updatedAt: base.updatedAt, output: { offset: 2, text: "c" }, thinking: { offset: 0, text: "" } };
    expect(applyTurnDelta([base], { ...same, rev: 6, outputRev: 0, thinkingRev: 0 })![0].output).toBe("abc");
    expect(applyTurnDelta([base], { ...same, rev: 5, outputRev: 0, thinkingRev: 0 })![0].output).toBe("ab");
    expect(applyTurnDelta([base], { ...same, rev: 7, outputRev: 1, thinkingRev: 0 })).toBeNull();
  });
});

describe("long threads (PS-067, PS-098)", () => {
  /** A thread of n finished turns, inserted directly, with sub-agent cards on some. */
  async function longThread(n: number, withCards: number[]) {
    const th = await newThread();
    t.room.transaction(() => {
      for (let i = 1; i <= n; i++) {
        t.room.sql.exec(
          "insert into jobs (id, kind, notebook_id, agent, question, status, output, created_at, updated_at, thread_id, turn) values (?, 'chat', 'nb', 'claude', ?, 'done', ?, ?, ?, ?, ?)",
          `j${i}`, `q${i}`, `a${i}`, i, i, th.id, i,
        );
        if (withCards.includes(i)) for (const k of [2, 1, 10]) t.room.sql.exec("insert into job_subtasks (job_id, id, data, updated_at) values (?, ?, ?, 1)", `j${i}`, `s${k}`, JSON.stringify({ id: `s${k}`, status: "done" }));
      }
      t.room.sql.exec("update chat_threads set next_turn = ? where id = ?", n, th.id);
    });
    return th.id as string;
  }

  it.each([100, 101, 500])("opens a thread of %i turns with its sub-agents, whole and incrementally", async (n) => {
    const id = await longThread(n, [1, 101, 500].filter((x) => x <= n));
    // node:sqlite allows far more bound values than the Durable Object's SQLite (100): count them.
    let most = 0;
    const exec = t.room.sql.exec.bind(t.room.sql);
    t.room.sql.exec = ((q: string, ...binds: unknown[]) => ((most = Math.max(most, binds.length)), exec(q, ...(binds as never[])))) as typeof t.room.sql.exec;
    const res = await call(t, "GET", `/api/chat/threads/${id}`);
    expect(res.status).toBe(200);
    const all = res.body.turns as Json[];
    expect(all.map((x) => x.turn)).toEqual(Array.from({ length: n }, (_, i) => i + 1));
    expect(all[0].subtasks.map((s: Json) => s.id)).toEqual(["s1", "s2", "s10"]);
    if (n >= 101) expect(all[100].subtasks.map((s: Json) => s.id)).toEqual(["s1", "s2", "s10"]);
    // Every turn changed after rev 0: an incremental poll gets all of them too.
    const inc = (await call(t, "GET", `/api/chat/threads/${id}?sinceRev=0`)).body.turns as Json[];
    expect(inc.map((x) => x.turn)).toEqual(all.map((x) => x.turn));
    expect(inc.filter((x) => x.subtasks).length).toBe(all.filter((x) => x.subtasks).length);
    expect(most).toBeLessThanOrEqual(100);
  });

  it("looks up sub-agents of any number of jobs within the bind limit", () => {
    t.room.transaction(() => {
      for (let i = 0; i < 250; i++) t.room.sql.exec("insert into job_subtasks (job_id, id, data, updated_at) values (?, 's1', ?, 1)", `x${i}`, JSON.stringify({ id: "s1", status: "done" }));
    });
    const got = subtasksOf(t.room, Array.from({ length: 250 }, (_, i) => `x${i}`));
    expect(got.size).toBe(250);
    expect(MAX_SQL_BINDS).toBeLessThanOrEqual(100);
  });

  it("answers an incremental poll of a long thread from its indexes", async () => {
    const id = await longThread(1000, []);
    const plan = (q: string, ...args: (string | number)[]) => row<{ detail: string }>(`explain query plan ${q}`, ...args).map((r) => r.detail).join("\n");
    expect(plan("select * from jobs where thread_id = ? and rev > ?", id, 5)).toContain("jobs_thread_rev_idx");
    expect(plan("select * from jobs where thread_id = ? and status in ('uploading', 'queued', 'running')", id)).toContain("jobs_thread_active_idx");
    const a = await turnOf(id, { question: "the newest" });
    const { rev } = (await call(t, "GET", `/api/chat/threads/${id}`)).body;
    const inc = (await call(t, "GET", `/api/chat/threads/${id}?sinceRev=${rev}`)).body.turns as Json[];
    expect(inc.map((x) => x.jobId)).toEqual([a.jobId]);
  });
});

describe("searching chats (PS-097)", () => {
  const search = async (q: string, extra = "") => ((await call(t, "GET", `/api/chat/threads?q=${encodeURIComponent(q)}${extra}`)).body.threads as Json[]).map((x) => x.title);
  async function finished(title: string, question: string, output: string, notebookId = "nb") {
    const th = await newThread({ title, notebookId });
    const a = await turnOf(th.id, { question });
    await update((await claim()).id, { output, status: "done" });
    return { th, a };
  }

  it("finds text anywhere in a word, in any ASCII case, in titles, questions and answers, as before", async () => {
    await finished("Graphs", "What is a subgraph?", "A subgraph keeps some vertices.");
    await finished("Limits", "epsilon-delta", "Use 100% of the definition_now");
    await finished("Quotes", 'He said "hi"', "fine");
    await finished("Other notebook", "subgraph again", "yes", "nb2");
    expect(await search("sub")).toEqual(["Other notebook", "Graphs"]);
    expect(await search("SUBGRAPH")).toEqual(["Other notebook", "Graphs"]);
    expect(await search("ert")).toEqual(["Graphs"]);
    expect(await search("gr")).toEqual(["Other notebook", "Graphs"]);
    expect(await search("e")).toHaveLength(4);
    expect(await search("lim")).toEqual(["Limits"]);
    expect(await search("100%")).toEqual(["Limits"]);
    expect(await search("%")).toEqual(["Limits"]);
    expect(await search("n_n")).toEqual(["Limits"]);
    expect(await search("on_")).toEqual(["Limits"]);
    expect(await search('"hi"')).toEqual(["Quotes"]);
    expect(await search("subgraph", "&notebookId=nb")).toEqual(["Graphs"]);
    expect(await search("nothing like this")).toEqual([]);
  });

  it("gives the matching line of each chat when it is asked for", async () => {
    await finished("Graphs", "Explain trees.", `A tree has no cycles.\n${"x".repeat(80)} every spanning tree keeps the vertices ${"y".repeat(300)}`);
    await finished("Spanning", "Is it unique?", "No.");
    const found = async (extra: string) => (await call(t, "GET", `/api/chat/threads?q=spanning${extra}`)).body.threads as Json[];
    expect((await found("")).map((x) => x.match)).toEqual([undefined, undefined]);
    const [title, answer] = await found("&matches=1");
    expect(title).toMatchObject({ title: "Spanning" });
    expect(title.match).toBeUndefined();
    expect(answer.match).toMatch(/^….*every spanning tree keeps the vertices y+…$/);
    expect((answer.match as string).length).toBeLessThanOrEqual(202);
  });

  it("finds a running turn's answer before it is indexed, and leaves out deleted and archived chats", async () => {
    const th = await newThread({ title: "Live" });
    const a = await turnOf(th.id, { question: "go" });
    await claim();
    await update(a.jobId, { output: "streaming eigenvalues" });
    expect(await search("eigenval")).toEqual(["Live"]);
    const gone = await finished("Gone", "eigenvalue question", "x");
    await call(t, "DELETE", `/api/chat/threads/${gone.th.id}`);
    const old = await finished("Old", "eigenvalue archived", "x");
    await call(t, "PATCH", `/api/chat/threads/${old.th.id}`, { archived: true });
    expect(await search("eigenval")).toEqual(["Live"]);
    expect(await search("eigenval", "&archived=1")).toEqual(["Old"]);
    // Once finished, its answer is found through the index.
    await update(a.jobId, { status: "done" });
    expect(row("select count(*) as n from chat_search where job_id = ? and text like '%eigenvalues%'", a.jobId)).toEqual([{ n: 1 }]);
    expect(await search("eigenval")).toEqual(["Live"]);
  });
});

it("limits notebook excerpts to an active opted-in chat lease and excludes hidden solutions", async () => {
  const th = await newThread();
  const a = await turnOf(th.id);
  const job = await claim();
  const search = (b = mac, claimId = job.claimId) => call(t, "POST", `/api/bridge/jobs/${a.jobId}/library`, { query: "bayes", claimId }, { bearer: b.token });
  expect((await search()).status).toBe(403);
  await call(t, "PUT", "/api/prefs", { key: "ai.subagents", value: { library: true, verify: true, warm: true, python: true, autoRoute: true } });
  t.room.sql.exec("insert into entities(id,kind,notebook_id,data,hlc,seq) values('book','notebook','book',?,'a',1),('page','section','book',?,'b',2)",
    JSON.stringify({ title: "Statistics" }), JSON.stringify({ blocks: [{ type: "markdown", text: "Bayes rule" }], solution: "Bayes secret" }));
  expect((await search(other)).status).toBe(403);
  expect((await search(mac, "clm_wrong")).status).toBe(403);
  expect((await search()).body).toEqual({ sources: [], notebooks: [{ notebook: "Statistics", notebookId: "book", title: null, page: "page", excerpt: "Bayes rule" }] });
  await update(a.jobId, { status: "done", output: "ok" });
  expect((await search()).status).toBe(403);
});
