import { z } from "zod";
import { VOICE_PATH_RE, MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, fileBytes } from "../../../src/lib/bundle";
import type { ThreadSummary, Turn } from "../../../src/lib/chat-types";
import { MAX_TOTAL_CHARS, MAX_UPLOAD_FILES, type UploadSpec } from "../../../src/lib/uploads";
import type { SqlValue } from "../core";
import {
  ACTIVE, ACTIVE_SQL, AGENTS, MAX_OUTPUT, keepChatInputs, bridgeSeenAt, chatHint, cpLeft, cpLength, cpSlice, holdsClaim, insertJob, iso, jobFilesSchema, jobOptionsSchema, parse,
  subtasksOf, subtasksOfThread, traceSchema, uploadSchema, wakeBridge, type JobFile, type JobOptions, type JobRow,
} from "./jobs";
import { error, fromBase64, json, type Area, type RoomContext } from "./types";

// Chat threads (docs/developer/09-chat-and-voice.md). Each turn is one `jobs`
// row with kind "chat", numbered from the thread's next_turn. Every change to a thread or its turns
// sends devices {t: "chat", threadId, at} (worker/src/api/jobs.ts chatHint), which replaced the Neon
// Realtime live query the open chat used to watch.

/** A client's key for one request (FT-032): sent again, it finds what the first one made. */
const clientRequestId = z.string().regex(/^[A-Za-z0-9_-]{8,80}$/).optional();

export const threadSchema = z.object({
  clientRequestId,
  notebookId: z.string().max(100).default(""),
  title: z.string().max(200).default(""),
  agent: z.enum(AGENTS),
  options: jobOptionsSchema.default({}),
});
/** Only the fields sent change. (The Next route built this from threadSchema, whose defaults zod 4
 *  applies inside .partial(): pinning a chat also cleared its title and options.) */
export const patchSchema = z
  .object({ title: z.string().max(200), agent: z.enum(AGENTS), options: jobOptionsSchema, pinned: z.boolean(), archived: z.boolean() })
  .partial();

const contextSchema = z.object({
  scope: z.enum(["none", "section", "sections", "selection", "notebook", "cards", "sources"]),
  sectionIds: z.array(z.string().max(100)).max(2000),
  label: z.string().max(500),
  bytes: z.number().nonnegative(),
  tokens: z.number().nonnegative(),
});
export const newTurnSchema = z.object({
  /** Empty for a voice message: the bridge fills it in with the transcript. */
  question: z.string().trim().max(4000),
  files: z.array(z.unknown()).default([]),
  uploads: z.array(z.unknown()).default([]),
  context: contextSchema.optional(),
  options: jobOptionsSchema.optional(),
  trace: traceSchema("client").optional(),
  clientRequestId,
});
type Context = z.infer<typeof contextSchema>;

/** What a sent file can be looked at as. Never markup: it is served from the app's own origin. */
const SHOWN_MIME = /^(image\/(png|jpeg|webp|gif)|application\/pdf)$/;

/** A turn as the room stores it, once the Worker has checked its files. */
export interface TurnInput {
  question: string;
  files: JobFile[];
  uploads: UploadSpec[];
  context?: Context;
  options?: JobOptions;
  trace?: Record<string, number>;
  /** The client's key for this request: a retry returns the turn the first one made. */
  clientRequestId?: string;
}

/** Checks a new turn's attachments the way createTurn did; throws a ZodError or "Invalid attachments". */
export function turnInput(raw: z.infer<typeof newTurnSchema>): TurnInput {
  const files = jobFilesSchema.parse(raw.files);
  const uploads = z.array(uploadSchema).max(MAX_UPLOAD_FILES).parse(raw.uploads);
  if (
    new Set([...files, ...uploads].map((f) => f.path.toLowerCase())).size !== files.length + uploads.length ||
    uploads.reduce((n, u) => n + u.size, 0) > MAX_TOTAL_CHARS
  )
    throw new Error("Invalid attachments");
  const voices = [...files, ...uploads].filter((f) => VOICE_PATH_RE.test(f.path)).length;
  if (voices > 1 || (!raw.question && !voices)) throw new Error("Invalid attachments");
  return { question: raw.question, files, uploads, context: raw.context, options: raw.options, trace: raw.trace, ...(raw.clientRequestId ? { clientRequestId: raw.clientRequestId } : {}) };
}

interface ThreadRow extends Record<string, SqlValue> {
  id: string; notebook_id: string; title: string; agent: string; options: string; pinned: number; archived: number;
  agent_session: string | null; forked_from: string | null; created_at: number; updated_at: number;
  last_message_at: number | null; deleted_at: number | null; next_turn: number;
  turn_count: number; last_status: string | null; preview: string | null;
}

const COLS = `t.*,
  (select count(*) from jobs j where j.thread_id = t.id) as turn_count,
  (select status from jobs j where j.thread_id = t.id order by turn desc limit 1) as last_status,
  coalesce((select substr(case when output = '' then question else output end, 1, 160) from jobs j where j.thread_id = t.id order by turn desc limit 1), '') as preview`;

/** How many threads a search shows the matching line of. */
const MATCHED = 12;
/** The line of `text` holding `q`, cut to its neighbourhood, or undefined. */
const lineWith = (text: string, q: string): string | undefined => {
  const line = text.split("\n").find((l) => l.toLowerCase().includes(q.toLowerCase()));
  if (line === undefined) return undefined;
  const from = Math.max(0, line.toLowerCase().indexOf(q.toLowerCase()) - 60);
  return `${from ? "…" : ""}${line.slice(from, from + 200).trim()}${line.length > from + 200 ? "…" : ""}`;
};

const toThread = (r: ThreadRow): ThreadSummary => ({
  id: r.id,
  notebookId: r.notebook_id,
  title: r.title,
  agent: r.agent as ThreadSummary["agent"],
  options: parse(r.options, {}),
  pinned: !!r.pinned,
  archived: !!r.archived,
  createdAt: iso(r.created_at)!,
  updatedAt: iso(r.updated_at)!,
  lastMessageAt: iso(r.last_message_at),
  forkedFrom: parse(r.forked_from, null),
  turnCount: r.turn_count,
  lastStatus: r.last_status as ThreadSummary["lastStatus"],
  preview: r.preview ?? "",
});

const newId = () => "chat_" + [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
/**
 * The id a request with this client key makes, the same every time: a retry (a reply lost on
 * reconnect, an offline queue drained twice) finds the thread or turn the first one made instead
 * of making another. 96 bits from two FNV-1a passes over the scope and key.
 */
const FNV_PRIME = BigInt("0x100000001b3");
export function requestId(scope: string, key: string) {
  const fnv = (s: string, seed: number) => {
    let h = BigInt(seed);
    for (const c of new TextEncoder().encode(s)) h = BigInt.asUintN(64, (h ^ BigInt(c)) * FNV_PRIME);
    return h;
  };
  const a = fnv(`${scope}\u0000${key}`, 0xcbf29ce4), b = fnv(`${key}\u0000${scope}`, 0x84222325);
  return "chat_" + (a.toString(16).padStart(16, "0") + b.toString(16).padStart(16, "0")).slice(0, 24);
}
const firstLine = (s: string) => cpLeft(s.split("\n")[0], 60);
/** Turns made from an earlier one drop its voice message: the transcript is already the question. */
const withoutVoice = <T extends { path: string }>(fs: T[]) => fs.filter((f) => !VOICE_PATH_RE.test(f.path));

function getThread(room: RoomContext, id: string) {
  const r = room.sql.exec<ThreadRow>(`select ${COLS} from chat_threads t where id = ? and deleted_at is null`, id).toArray()[0];
  return r ? toThread(r) : null;
}

/** Which turns a poll wants: one job, everything, or what changed after a point (with the unfinished ones). */
export type TurnsSince = { rev: number } | { ms: number } | undefined;

/**
 * A thread's turns. `from` is "turn:outputLength:thinkingLength:outputRev:thinkingRev" per turn the
 * device already has (code points), so a running turn comes back as only the text past it, but only
 * while its revision is the one the device has: after a reclaim or a replaced answer the whole text
 * comes back. Unfinished turns come back on every poll. `since` is a rev (the room's sequence,
 * which orders changes within one millisecond too) or, from older devices, a time.
 */
function getTurns(room: RoomContext, threadId: string, since?: TurnsSince, from = "", jobId?: string): Turn[] {
  const known: Record<string, { len: number; tlen: number; rev: number; trev: number }> = {};
  for (const pair of from.split(",")) {
    const [n, len, tlen, rev, trev] = pair.split(":").map(Number);
    if (!Number.isInteger(n)) continue;
    const ok = (x: number) => (Number.isInteger(x) && x >= 0 ? x : undefined);
    // An older device sends no revisions: 0, so it gets the whole text once a turn was replaced.
    known[n] = { len: ok(len) ?? 0, tlen: ok(tlen) ?? 0, rev: ok(rev) ?? 0, trev: ok(trev) ?? 0 };
  }
  // Three shapes, each on its own index: one job; the whole thread; or the turns changed after
  // `since` plus the active ones (jobs_thread_rev_idx and jobs_thread_active_idx), deduplicated.
  let rows: JobRow[];
  if (jobId !== undefined) rows = room.sql.exec<JobRow>("select * from jobs where thread_id = ? and id = ?", threadId, jobId).toArray();
  else if (since === undefined) rows = room.sql.exec<JobRow>("select * from jobs where thread_id = ? order by turn", threadId).toArray();
  else {
    const changed = "rev" in since
      ? room.sql.exec<JobRow>("select * from jobs where thread_id = ? and rev > ?", threadId, since.rev).toArray()
      : room.sql.exec<JobRow>("select * from jobs where thread_id = ? and updated_at >= ?", threadId, since.ms).toArray();
    const active = room.sql.exec<JobRow>(`select * from jobs where thread_id = ? and status in ${ACTIVE_SQL}`, threadId).toArray();
    const byId = new Map([...changed, ...active].map((r) => [r.id, r]));
    rows = [...byId.values()].sort((a, b) => a.turn! - b.turn!);
  }
  const subtasks = jobId === undefined && since === undefined ? subtasksOfThread(room, threadId) : subtasksOf(room, rows.map((r) => r.id));
  return rows.map((r) => {
    const running = r.status === "running";
    const k = known[r.turn!];
    const outputOffset = running && k && k.rev === r.output_rev ? Math.min(cpLength(r.output), k.len) : 0;
    const thinkingOffset = running && k && k.trev === r.thinking_rev ? Math.min(cpLength(r.thinking), k.tlen) : 0;
    return {
      jobId: r.id,
      turn: r.turn!,
      question: r.question,
      context: parse(r.chat_context, null),
      attachments: parse(r.attachments, []),
      trace: parse(r.trace, {}),
      agent: r.agent,
      options: parse(r.options, {}),
      status: r.status,
      output: outputOffset ? cpSlice(r.output, outputOffset) : r.output,
      outputOffset,
      thinking: thinkingOffset ? cpSlice(r.thinking, thinkingOffset) : r.thinking,
      thinkingOffset,
      error: r.error,
      createdAt: iso(r.created_at)!,
      updatedAt: iso(r.updated_at)!,
      rev: r.rev,
      outputRev: r.output_rev,
      thinkingRev: r.thinking_rev,
      finishedAt: iso(r.finished_at),
      resultFiles: parse<JobFile[]>(r.result_files, []).map((f) => ({ path: f.path, mime: f.mime, size: cpLength(f.text ?? f.base64 ?? "") })),
      ...(subtasks.has(r.id) ? { subtasks: subtasks.get(r.id) } : {}),
    };
  });
}

/** Only the latest turn keeps a replay copy. A turn still waiting or running keeps its files: the bridge reads them from chat_files. */
function pruneReplay(room: RoomContext, threadId: string, deleted = false) {
  const older = `select id from jobs where thread_id = ? and (? or turn < (select max(turn) from jobs where thread_id = ?))`;
  room.sql.exec(`update jobs set chat_files = null where chat_files is not null and status not in ${ACTIVE_SQL} and id in (${older})`, threadId, deleted ? 1 : 0, threadId);
  room.sql.exec(`delete from chat_input_parts where job_id in (${older})`, threadId, deleted ? 1 : 0, threadId);
  if (deleted) room.sql.exec("delete from job_inputs where job_id in (select id from jobs where thread_id = ?)", threadId);
}

type ReplayPart = { path: string; part: number; data: string };
function replayParts(room: RoomContext, threadId: string, turn: number) {
  return room.sql.exec<ReplayPart>(
    `select distinct p.path, p.part, p.data
     from (select * from chat_input_parts union all select * from job_inputs) p
     join jobs j on j.id = p.job_id where j.thread_id = ? and j.turn = ?`,
    threadId, turn,
  ).toArray();
}

function copyParts(room: RoomContext, jobId: string, parts: ReplayPart[]) {
  for (const p of parts) room.sql.exec("insert into job_inputs (job_id, path, part, data) values (?, ?, ?, ?) on conflict do nothing", jobId, p.path, p.part, p.data);
}

/**
 * What a turn's inputs lack to be sent again: an upload part that isn't kept, or inline files that
 * were let go (only the latest turn keeps them). Every part of every upload must be there, not just
 * as many parts: a turn stopped mid-upload has some.
 */
function replayGap(uploads: UploadSpec[], parts: ReplayPart[], chatFiles: JobFile[] | null, attachments: { path: string }[]): string | null {
  const have = new Set(parts.map((p) => `${p.path}\u0000${p.part}`));
  for (const u of uploads) for (let i = 0; i < u.parts; i++) if (!have.has(`${u.path}\u0000${i}`)) return "Some attached files from that message are incomplete or no longer available. Re-attach the files and resend.";
  const inline = attachments.filter((a) => !uploads.some((u) => u.path === a.path));
  if (chatFiles === null && inline.length) return "Original inputs are no longer available. Re-attach the files and rebuild the notebook context before resending.";
  return null;
}

/**
 * A new turn. With `parts` (a regenerate or an edit sending earlier uploads again, all of them), the
 * parts go in with it and it is queued at once, in one transaction: never a turn left "uploading"
 * that nothing will upload to, which would hold up every later turn of its thread.
 */
function createTurn(room: RoomContext, threadId: string, input: TurnInput, expectedLastTurn?: number, receivedAt = room.now(), parts?: ReplayPart[], completed?: string): Turn | null {
  const now = room.now();
  const t = room.sql.exec<ThreadRow>("select * from chat_threads where id = ? and deleted_at is null", threadId).toArray()[0];
  if (!t || (expectedLastTurn !== undefined && t.next_turn !== expectedLastTurn)) return null;
  const jobId = input.clientRequestId ? requestId(`turn:${threadId}`, input.clientRequestId) : newId();
  // Asked before (a retry after a lost reply): the turn it made, not a second one.
  if (input.clientRequestId && room.sql.exec("select 1 from jobs where id = ?", jobId).toArray().length) return getTurns(room, threadId, undefined, "", jobId)[0];
  const turn = t.next_turn + 1;
  const meta = [...input.files.map((f) => ({ path: f.path, mime: f.mime, size: (f.text ?? f.base64 ?? "").length })), ...input.uploads];
  room.transaction(() => {
    room.sql.exec(
      "update chat_threads set next_turn = ?, updated_at = ?, last_message_at = ?, title = ? where id = ?",
      turn, now, now, t.next_turn === 0 && t.title === "" ? firstLine(input.question) : t.title, threadId,
    );
    const files = JSON.stringify(input.files);
    insertJob(room, {
      id: jobId, kind: "chat", threadId, turn, notebookId: t.notebook_id, sectionId: null, agent: input.options?.pinnedAgent ?? t.agent, question: input.question,
      // One copy of the files, in chat_files: it is both what the bridge gets and the replay copy.
      options: input.options ? JSON.stringify(input.options) : t.options, files: null, chatFiles: files, uploads: JSON.stringify(input.uploads),
      status: input.uploads.length && !parts ? "uploading" : "queued", chatContext: JSON.stringify(input.context ?? null), attachments: JSON.stringify(meta),
      trace: JSON.stringify({ ...(input.trace ?? {}), "server.received": receivedAt, "server.created": now }),
    });
    if (parts) copyParts(room, jobId, parts);
    // A /study worker has already read the originals and written the student-facing answer.
    // Publish it atomically so another bridge cannot claim it for a second model call.
    if (completed !== undefined) {
      room.sql.exec("update jobs set status = 'done', output = ?, finished_at = ? where id = ?", completed, now, jobId);
      room.sql.exec("update chat_threads set agent_session = null where id = ?", threadId);
      if (parts) {
        keepChatInputs(room, { id: jobId, thread_id: threadId, turn });
        room.sql.exec("delete from job_inputs where job_id = ?", jobId);
      }
    }
    pruneReplay(room, threadId);
  });
  if (completed === undefined && (!input.uploads.length || parts)) wakeBridge(room);
  chatHint(room, threadId);
  return getTurns(room, threadId, undefined, "", jobId)[0];
}

function forkThread(room: RoomContext, threadId: string, upto: number, title?: string) {
  const src = room.sql.exec<ThreadRow>("select * from chat_threads where id = ? and deleted_at is null", threadId).toArray()[0];
  if (!src) return null;
  const id = newId();
  const now = room.now();
  room.transaction(() => {
    const last = room.sql.exec<{ n: number | null }>("select max(turn) as n from jobs where thread_id = ? and turn <= ? and status = 'done'", threadId, upto).toArray()[0].n;
    room.sql.exec(
      `insert into chat_threads (id, notebook_id, title, agent, options, forked_from, next_turn, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, src.notebook_id, title ?? src.title, src.agent, src.options, JSON.stringify({ threadId, turn: upto }), last ?? 0, now, now,
    );
    room.sql.exec(
      `insert into jobs (id, kind, thread_id, turn, notebook_id, agent, question, options, status, output, thinking, chat_context,
         attachments, result_files, finished_at, transcribed, created_at, updated_at)
       select ? || '_' || turn, 'chat', ?, turn, notebook_id, agent, question, options, 'done', output, thinking, chat_context,
         attachments, result_files, finished_at, transcribed, ?, ?
       from jobs where thread_id = ? and turn <= ? and status = 'done'`,
      id, id, now, now, threadId, upto,
    );
  });
  chatHint(room, id);
  return getThread(room, id);
}

export type EditResult = { thread: ThreadSummary } | { conflict: string } | null;
export type RegenerateResult = { turn: Turn } | { conflict: string } | null;

export const chat: Area = {
  name: "chat",
  schema: [
    `create table if not exists chat_threads (
       id text primary key, notebook_id text not null default '', title text not null default '', agent text not null,
       options text not null default '{}', pinned integer not null default 0, archived integer not null default 0,
       agent_session text, forked_from text, created_at integer not null, updated_at integer not null,
       last_message_at integer, deleted_at integer, next_turn integer not null default 0)`,
    `create index if not exists chat_threads_list_idx on chat_threads(deleted_at, archived, last_message_at desc)`,
  ],
  // Replay bytes only for the latest turn of a live thread.
  housekeeping(room: RoomContext) {
    room.sql.exec(`update jobs set chat_files = null where thread_id is not null and chat_files is not null and status not in ${ACTIVE_SQL} and
       (not exists (select 1 from chat_threads t where t.id = jobs.thread_id and deleted_at is null)
        or turn < (select max(turn) from jobs j where j.thread_id = jobs.thread_id))`);
    room.sql.exec(`delete from chat_input_parts where not exists (
       select 1 from jobs j join chat_threads t on t.id = j.thread_id
       where j.id = chat_input_parts.job_id and t.deleted_at is null
         and j.turn = (select max(turn) from jobs where thread_id = j.thread_id))`);
  },
  ops: {
    list(room: RoomContext, f: { notebookId?: string; q?: string; archived?: boolean; matches?: boolean }) {
      const q = f.q ?? "";
      // The text as typed, anywhere in a word, any ASCII case (SQLite's like): % and _ are literal.
      const like = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
      const where = `deleted_at is null and archived = ? and (? is null or notebook_id = ?)`;
      const order = "order by pinned desc, last_message_at desc nulls last, created_at desc limit 50";
      const filters = [f.archived ? 1 : 0, f.notebookId ?? null, f.notebookId ?? null];
      const matches = (j: string) => `(${j}.question like ? escape '\\' or ${j}.output like ? escape '\\')`;
      let rows: ThreadRow[];
      if (!q) rows = room.sql.exec<ThreadRow>(`select ${COLS} from chat_threads t where ${where} ${order}`, ...filters).toArray();
      else if (cpLength(q) < 3) {
        // Too short for the trigram index: every turn is read, as before.
        rows = room.sql.exec<ThreadRow>(
          `select ${COLS} from chat_threads t where ${where}
             and (title like ? escape '\\' or exists (select 1 from jobs j where j.thread_id = t.id and ${matches("j")})) ${order}`,
          ...filters, like, like, like,
        ).toArray();
      } else {
        // chat_search (migration 5) holds questions and finished answers: its trigram index finds
        // the turns that might match, like confirms them (exactly as before), and the few running
        // turns, whose answers aren't indexed yet, are checked directly.
        const phrase = `"${q.replace(/"/g, '""')}"`;
        rows = room.sql.exec<ThreadRow>(
          `select ${COLS} from chat_threads t where ${where}
             and (title like ? escape '\\'
               or t.id in (select j.thread_id from chat_search s join jobs j on j.rowid = s.rowid where chat_search match ? and ${matches("j")})
               or exists (select 1 from jobs j where j.thread_id = t.id and j.status in ${ACTIVE_SQL} and ${matches("j")}))
           ${order}`,
          ...filters, like, phrase, like, like, like, like,
        ).toArray();
      }
      if (!q || !f.matches) return { threads: rows.map(toThread), bridgeSeenAt: bridgeSeenAt(room) };
      // The line each of the first few was found by: the newest turn with the words, or none when the title has them.
      const threads = rows.map((row, i) => {
        const thread = toThread(row);
        if (i >= MATCHED) return thread;
        const turn = room.sql.exec<{ question: string | null; output: string | null }>(
          `select j.question, j.output from jobs j where j.thread_id = ? and ${matches("j")} order by j.turn desc limit 1`, row.id, like, like,
        ).toArray()[0];
        const match = turn && (lineWith(turn.question ?? "", q) ?? lineWith(turn.output ?? "", q));
        return match ? { ...thread, match } : thread;
      });
      return { threads, bridgeSeenAt: bridgeSeenAt(room) };
    },
    create(room: RoomContext, input: z.infer<typeof threadSchema>) {
      const id = input.clientRequestId ? requestId("thread", input.clientRequestId) : newId();
      // Made before (a retry): that thread, whatever became of it since.
      if (input.clientRequestId && room.sql.exec("select 1 from chat_threads where id = ?", id).toArray().length) return getThread(room, id);
      const now = room.now();
      room.sql.exec(
        "insert into chat_threads (id, notebook_id, title, agent, options, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)",
        id, input.notebookId, input.title, input.agent, JSON.stringify(input.options), now, now,
      );
      chatHint(room, id);
      return getThread(room, id);
    },
    /**
     * The thread and its turns changed after `sinceRev` (or, from older devices, `since`, ISO), with
     * the bridge's last activity and `rev`, where the next poll starts.
     */
    get(room: RoomContext, a: { id: string; since?: string; sinceRev?: number; from?: string }) {
      const now = room.now();
      const thread = getThread(room, a.id);
      if (!thread) return null;
      const rev = room.sql.exec<{ n: number }>("select n from job_rev").toArray()[0]?.n ?? 0;
      const since: TurnsSince = a.sinceRev !== undefined ? { rev: a.sinceRev } : a.since ? { ms: Date.parse(a.since) } : undefined;
      const turns = getTurns(room, a.id, since, a.from ?? "");
      return { thread, turns, bridgeSeenAt: bridgeSeenAt(room), now: iso(now)!, rev };
    },
    patch(room: RoomContext, a: { id: string; patch: z.infer<typeof patchSchema> }) {
      const p = a.patch;
      const b = (v: boolean | undefined) => (v === undefined ? null : v ? 1 : 0);
      room.sql.exec(
        `update chat_threads set title = coalesce(?, title), pinned = coalesce(?, pinned), archived = coalesce(?, archived),
           agent = coalesce(?, agent), options = coalesce(?, options), updated_at = ? where id = ? and deleted_at is null`,
        p.title ?? null, b(p.pinned), b(p.archived), p.agent ?? null, p.options ? JSON.stringify(p.options) : null, room.now(), a.id,
      );
      chatHint(room, a.id);
      return getThread(room, a.id);
    },
    /** Soft-deletes the thread, cancels its unfinished turns and drops every input and replay copy. */
    delete(room: RoomContext, a: { id: string }) {
      const now = room.now();
      room.transaction(() => {
        const found = room.sql.exec<{ id: string }>("update chat_threads set deleted_at = ?, updated_at = ? where id = ? returning id", now, now, a.id).toArray().length;
        if (found)
          room.sql.exec(
            `update jobs set status = 'cancelled', finished_at = ?, updated_at = ?, files = null, image = null, context = ''
             where thread_id = ? and status in (${ACTIVE.map((s) => `'${s}'`).join(", ")})`,
            now, now, a.id,
          );
        pruneReplay(room, a.id, true);
      });
      chatHint(room, a.id);
      return true;
    },
    createTurn(room: RoomContext, a: { id: string; input: TurnInput; receivedAt: number }) {
      return createTurn(room, a.id, a.input, undefined, a.receivedAt);
    },
    /**
     * Background sub-agents' answers, handed back to the lead that started them as a new turn of
     * its chat (bridge/harness.ts), with the same model. Only for a chat turn the device claimed.
     */
    followUp(room: RoomContext, a: { jobId: string; deviceId: string; claimId?: string; results: string; count: number; studyPack?: boolean }): Turn | null {
      const r = room.sql.exec<JobRow>("select * from jobs where id = ? and claimed_by = ? and kind = 'chat' and thread_id is not null", a.jobId, a.deviceId).toArray()[0];
      if (!r || !holdsClaim(r, a.claimId)) return null;
      const options = { ...parse<JobOptions>(r.options, {}), followup: true };
      delete options.dialogue;
      delete options.dialogueVisual;
      if (a.studyPack && (!a.claimId || r.claim_id !== a.claimId || !/^\/study\s+/i.test(r.question) ||
          a.count !== 1 || !["running", "done"].includes(r.status) || a.results.length > MAX_OUTPUT)) return null;

      // Reuse only the triggering turn's inputs, never a newer message's. Preserve the
      // normal replay lifetime and do not copy partial uploads or voice recordings.
      const files = withoutVoice(parse<JobFile[]>(r.chat_files, []));
      const uploads = withoutVoice(parse<UploadSpec[]>(r.uploads, []))
        .filter(f => a.studyPack || f.path.toLowerCase() !== "subagent-results.md");
      const parts = uploads.length ? withoutVoice(replayParts(room, r.thread_id!, r.turn!)) : [];
      const complete = uploads.filter(u => !replayGap([u], parts, [], []));
      const available = parts.filter(p => complete.some(u => u.path === p.path));
      if (!a.studyPack) {
        const result: JobFile = { path: "subagent-results.md", mime: "text/markdown", text: a.results };
        const originals = files.filter(f => f.path.toLowerCase() !== result.path);
        files.splice(0, files.length, result);
        let budget = MAX_BUNDLE_BYTES - fileBytes(result);
        for (const f of originals) {
          if (files.length >= MAX_BUNDLE_FILES) break;
          const size = fileBytes(f);
          if (size > budget) continue;
          files.push(f);
          budget -= size;
        }
      }
      return createTurn(room, r.thread_id!, {
        question: a.studyPack ? "Study pack" : a.count === 1 ? "The background sub-agent finished: its answer is attached." : `The ${a.count} background sub-agents finished: their answers are attached.`,
        files, uploads: complete, options,
        ...(a.studyPack ? { clientRequestId: "study_" + r.id } : {}),
      }, undefined, room.now(), available.length ? available : undefined, a.studyPack ? a.results : undefined);
    },
    /**
     * Runs the last turn again as a new turn; null unless `turn` is the last. Its inputs must all
     * still be here (a turn stopped mid-upload has only some): otherwise nothing is created and the
     * conflict says to attach the files again.
     */
    regenerate(room: RoomContext, a: { id: string; turn: number }): RegenerateResult {
      const r = room.sql.exec<JobRow>("select * from jobs where thread_id = ? and turn = ? and turn = (select max(turn) from jobs where thread_id = ?)", a.id, a.turn, a.id).toArray()[0];
      if (!r) return null;
      // Untranscribed (it failed, or was stopped first): send the recording again.
      const keep = r.transcribed ? withoutVoice : <T,>(fs: T[]) => fs;
      const parts = keep(replayParts(room, a.id, a.turn));
      const uploads = keep(parse<UploadSpec[]>(r.uploads, []));
      const chatFiles = parse<JobFile[] | null>(r.chat_files, null);
      const gap = replayGap(uploads, parts, chatFiles, keep(parse<{ path: string }[]>(r.attachments, [])));
      if (gap) return { conflict: gap };
      const created = createTurn(room, a.id, {
        question: r.question,
        files: keep(chatFiles ?? []),
        uploads,
        options: parse(r.options, {}),
        context: parse<Context | null>(r.chat_context, null) ?? undefined,
      }, a.turn, room.now(), uploads.length ? parts : undefined);
      return created ? { turn: created } : null;
    },
    /**
     * One file a turn was sent with, so the student can see what the AI saw. Kept as long as the
     * turn's replay copy is (pruneReplay: the thread's latest turn); null once it's let go.
     */
    sentFile(room: RoomContext, a: { jobId: string; path: string }): { mime: string; base64: string } | null {
      const r = room.sql.exec<Pick<JobRow, "chat_files" | "uploads">>(
        `select chat_files, uploads from jobs where id = ? and kind = 'chat'
           and exists (select 1 from chat_threads t where t.id = jobs.thread_id and t.deleted_at is null)`,
        a.jobId,
      ).toArray()[0];
      if (!r) return null;
      const inline = parse<JobFile[]>(r.chat_files, []).find((f) => f.path === a.path);
      if (inline) return inline.base64 === undefined ? null : { mime: inline.mime, base64: inline.base64 };
      const spec = parse<UploadSpec[]>(r.uploads, []).find((u) => u.path === a.path);
      if (!spec) return null;
      const parts = room.sql.exec<ReplayPart>(
        `select distinct path, part, data from (select * from chat_input_parts union all select * from job_inputs)
         where job_id = ? and path = ? order by part`,
        a.jobId, a.path,
      ).toArray();
      return replayGap([spec], parts, [], []) ? null : { mime: spec.mime, base64: parts.map((p) => p.data).join("") };
    },
    fork(room: RoomContext, a: { id: string; upto: number; title?: string }) {
      return forkThread(room, a.id, a.upto, a.title);
    },
    /** A new thread with the turns before `turn`, then `question` with that turn's inputs. */
    edit(room: RoomContext, a: { id: string; turn: number; question: string }): EditResult {
      const source = room.sql.exec<JobRow>("select * from jobs where thread_id = ? and turn = ?", a.id, a.turn).toArray()[0];
      if (!source || !getThread(room, a.id)) return null;
      const parts = replayParts(room, a.id, a.turn);
      const chatFiles = parse<JobFile[] | null>(source.chat_files, null);
      const uploads = parse<UploadSpec[] | null>(source.uploads, null);
      if (
        (chatFiles === null && parse<unknown[]>(source.attachments, []).length > 0) ||
        replayGap(uploads ?? [], parts, chatFiles ?? [], [])
      )
        return { conflict: "Original inputs are no longer available. Re-attach the files and rebuild the notebook context before resending." };
      const fork = forkThread(room, a.id, a.turn - 1);
      if (!fork) return null;
      const kept = withoutVoice(parts);
      const keptUploads = withoutVoice(uploads ?? []);
      createTurn(room, fork.id, {
        question: a.question,
        files: withoutVoice(chatFiles ?? []),
        uploads: keptUploads,
        context: parse<Context | null>(source.chat_context, null) ?? undefined,
        options: parse(source.options, {}),
      }, undefined, room.now(), keptUploads.length ? kept : undefined);
      const thread = getThread(room, fork.id);
      return thread ? { thread } : null;
    },
  },
  routes: [
    {
      method: "GET", path: "/api/chat/threads", auth: "session",
      async handler(ctx) {
        const q = ctx.url.searchParams;
        return json(await ctx.room("chat", "list", { notebookId: q.get("notebookId") ?? undefined, q: q.get("q") ?? "", archived: q.get("archived") === "1", matches: q.get("matches") === "1" }));
      },
    },
    {
      method: "POST", path: "/api/chat/threads", auth: "session",
      async handler(ctx) {
        const p = threadSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!p.success) return error(400, p.error.message);
        return json({ thread: await ctx.room("chat", "create", p.data) }, 201);
      },
    },
    {
      method: "GET", path: "/api/chat/threads/:id", auth: "session",
      async handler(ctx) {
        const since = ctx.url.searchParams.get("since") ?? undefined;
        if (since && !Number.isFinite(Date.parse(since))) return error(400, "Invalid since");
        const rawRev = ctx.url.searchParams.get("sinceRev");
        const sinceRev = rawRev === null ? undefined : Number(rawRev);
        if (sinceRev !== undefined && !(Number.isSafeInteger(sinceRev) && sinceRev >= 0)) return error(400, "Invalid sinceRev");
        const data = await ctx.room<object | null>("chat", "get", { id: ctx.params.id, since, sinceRev, from: ctx.url.searchParams.get("from") ?? "" });
        if (!data) return error(404, "Thread not found");
        // serverTime: as late as possible, so the device can estimate its clock offset (chat-trace.ts).
        return json({ ...data, serverTime: Date.now() });
      },
    },
    {
      method: "PATCH", path: "/api/chat/threads/:id", auth: "session",
      async handler(ctx) {
        const p = patchSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!p.success) return error(400, p.error.message);
        const thread = await ctx.room("chat", "patch", { id: ctx.params.id, patch: p.data });
        return thread ? json({ thread }) : error(404, "Thread not found");
      },
    },
    {
      method: "DELETE", path: "/api/chat/threads/:id", auth: "session",
      async handler(ctx) {
        await ctx.room("chat", "delete", { id: ctx.params.id });
        return json({ ok: true });
      },
    },
    {
      method: "POST", path: "/api/chat/threads/:id/fork", auth: "session",
      async handler(ctx) {
        const b = (await ctx.req.json().catch(() => null)) as { uptoTurn?: unknown; title?: unknown } | null;
        if (!b || !Number.isInteger(b.uptoTurn) || (b.uptoTurn as number) < 0 || (b.title !== undefined && typeof b.title !== "string")) return error(400, "Invalid fork");
        const thread = await ctx.room("chat", "fork", { id: ctx.params.id, upto: b.uptoTurn, title: b.title });
        return thread ? json({ thread }, 201) : error(404, "Thread not found");
      },
    },
    {
      // Chat used to watch a Neon Realtime live query on the thread; the room now sends {t: "chat"}
      // down the sync socket instead, so this only tells older clients to poll.
      method: "POST", path: "/api/chat/threads/:id/live", auth: "session",
      handler: () => json({ enabled: false }),
    },
    {
      method: "POST", path: "/api/chat/threads/:id/turns", auth: "session",
      async handler(ctx) {
        const receivedAt = Date.now();
        const p = newTurnSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!p.success) return error(400, p.error.message);
        let input: TurnInput;
        try {
          input = turnInput(p.data);
        } catch (e) {
          return error(400, (e as Error).message);
        }
        const turn = await ctx.room("chat", "createTurn", { id: ctx.params.id, input, receivedAt });
        return turn ? json({ turn, serverTime: Date.now() }, 201) : error(404, "Thread not found");
      },
    },
    {
      // A picture or PDF the turn was sent with (the page as the AI got it).
      method: "GET", path: "/api/chat/turns/:jobId/file", auth: "session",
      async handler(ctx) {
        const file = await ctx.room<{ mime: string; base64: string } | null>("chat", "sentFile", { jobId: ctx.params.jobId, path: ctx.url.searchParams.get("path") ?? "" });
        if (!file || !SHOWN_MIME.test(file.mime)) return error(404, "This picture is no longer kept.");
        return new Response(fromBase64(file.base64), {
          headers: { "Content-Type": file.mime, "Cache-Control": "private, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
        });
      },
    },
    {
      method: "POST", path: "/api/chat/threads/:id/turns/:turn/regenerate", auth: "session",
      async handler(ctx) {
        const n = Number(ctx.params.turn);
        const r = Number.isInteger(n) ? await ctx.room<RegenerateResult>("chat", "regenerate", { id: ctx.params.id, turn: n }) : null;
        if (r && "conflict" in r) return error(409, r.conflict);
        return r ? json({ turn: r.turn }, 201) : error(409, "Only the last turn can be regenerated");
      },
    },
    {
      method: "POST", path: "/api/chat/threads/:id/turns/:turn/edit", auth: "session",
      async handler(ctx) {
        const parsed = newTurnSchema.pick({ question: true }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success || !parsed.data.question) return error(400, "Enter a question between 1 and 4000 characters.");
        const n = Number(ctx.params.turn);
        const r = Number.isInteger(n) ? await ctx.room<EditResult>("chat", "edit", { id: ctx.params.id, turn: n, question: parsed.data.question }) : null;
        if (r && "conflict" in r) return error(409, r.conflict);
        return r ? json({ thread: r.thread }, 201) : error(404, "Turn not found");
      },
    },
  ],
};
