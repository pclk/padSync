import { pipelineProgress } from "../../../src/lib/pipeline-progress";
import type { RecoveryStatus } from "../../../bridge/live-routing";
import type { RunStep } from "../../../src/lib/run-steps";
import { z } from "zod";
import type { Subtask } from "../../../src/lib/chat-types";
import { BUNDLE_MIMES, BUNDLE_PATH_RE, MAX_BUNDLE_BYTES, MAX_BUNDLE_FILES, fileBytes, isBinaryMime } from "../../../src/lib/bundle";
import { MAX_FILE_CHARS, MAX_TOTAL_CHARS, MAX_UPLOAD_FILES, PART_CHARS, partLength, partsFor, type UploadSpec } from "../../../src/lib/uploads";
import { base64url } from "../auth";
import type { SqlValue } from "../core";
import { error, json, type Area, type RoomContext } from "./types";
import { waitingTools } from "./course-tools";
import { courseActivity, courseFiles, picks, resolvePicks, sameFiles, saveFiles, selectedFiles } from "./course-activity";

// AI jobs: the iPad/Mac queue a question about a section, or a chat turn
// (worker/src/api/chat.ts); the Mac bridge claims it, runs Claude Code, Codex or Antigravity locally,
// and streams the answer back (worker/src/api/bridge.ts). Each op runs alone in the room, so a claim
// or an update reads and writes without the row locks Postgres needed. Stale reclaim can still
// overlap execution during network partitions.
//
// The room tells sockets what changed: {t: "jobs"} to the bridge when a job becomes claimable, and
// {t: "chat", threadId, at} to devices when a chat turn changes, so an open chat fetches at once.

export const AGENTS = ["claude", "codex", "antigravity"] as const;
export type Agent = (typeof AGENTS)[number];
export type JobStatus = "uploading" | "queued" | "running" | "done" | "error" | "cancelled";
/** "ask": a question about notebook sections. "chat": a turn in a chat thread. */
/** "sources": Update sources, a scan of a course's folder on the Mac (bridge/sources.ts), no agent. */
export const JOB_KINDS = ["ask", "chat", "sources", "pipeline"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

/** A running job whose bridge went quiet this long is handed to the next claim. The bridge
 *  heartbeats every few seconds (an empty update). */
export const STALE_AFTER_MS = 600_000;
export const MAX_OUTPUT = 200_000;

const routeId = z.string().max(160).regex(/^(?:claude|codex|antigravity):[a-zA-Z0-9_-]{1,40}:[a-zA-Z0-9][a-zA-Z0-9._:[\]-]{0,79}$/);
const runRouting = z.object({
  primary: routeId.optional(),
  effort: z.string().regex(/^[a-z0-9_-]{1,24}$/).optional(),
  mechanical: z.union([routeId, z.enum(["auto", "primary"])]).optional(),
  fallbacks: z.array(routeId).max(12).optional(),
  separateReview: z.boolean().optional(),
}).strict().refine(r => (!r.effort || !!r.primary) &&
  new Set(r.fallbacks).size === (r.fallbacks?.length ?? 0) && !(r.primary && r.fallbacks?.includes(r.primary)));

export const MAX_THINKING = 100_000;
export const MAX_IMAGE = 3_000_000;
// Only the bridge reads image, context and files, and only while running, so all are dropped when a job
// finishes or is cancelled.
//
// A job is one row, and the room's SQLite refuses a row over 8 MB. These caps keep the largest row
// under ROW_BYTES: while it runs, an ask job's files, image and context plus the most its output,
// thinking and error can grow to (code points of up to 4 bytes); once done, a chat turn's replay
// copy of its files plus the returned files. tests/worker-api-jobs.test.ts adds them up.
export const ROW_BYTES = 8_000_000;

export const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;

/** How the bridge runs the agent. Unset fields fall back to the agent's own defaults. */
export const jobOptionsSchema = z
  .object({
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:[\]-]{0,79}$/, "model: letters, digits and . _ : - [ ] only").optional(),
    effort: z.enum(EFFORTS).optional(),
    pipelineStep: z.enum(["concepts", "assign", "plan", "process", "pages"]).optional(),
    webSearch: z.boolean().optional(),
    allowEdits: z.boolean().optional(),
    allowCode: z.boolean().optional(),
    account: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/, "account: letters, digits, _ and - only").optional(),
    /** The client already routed this chat turn. Keep the thread's default for future turns. */
    pinnedAgent: z.enum(AGENTS).optional(),
    dialogue: z.boolean().optional(),
    dialogueVisual: z.boolean().optional(),
    /** A turn the Mac added with background sub-agents' answers (docs/developer/09-chat-and-voice.md). */
    followup: z.boolean().optional(),
  })
  .strict();
export type JobOptions = z.infer<typeof jobOptionsSchema>;

export const MAX_RESULT_FILES = 20;
export const MAX_RESULT_BYTES = 2_000_000;
// A single week can exceed the bridge's multi-week packing budget. The final
// pipeline row drops its inputs and has no chat replay copy to store alongside it.
export const MAX_PIPELINE_RESULT_BYTES = 3_200_000;

/** A course run's pictures: base64 characters in one request or answer, and in one run (about a term's weeks). */
export const PICTURE_BATCH_CHARS = 1_800_000;
export const MAX_RUN_PICTURE_CHARS = 160_000_000;
export const pictureId = z.string().regex(/^[0-9a-f]{32}$/);
export const picturesSchema = z.array(z.object({
  id: pictureId, mime: z.enum(["image/webp", "image/jpeg", "image/png"]),
  data: z.string().min(1).max(PICTURE_BATCH_CHARS).regex(/^[A-Za-z0-9+/]+=*$/, "base64 only"),
}).strict()).min(1).max(60).refine(ps => ps.reduce((n, p) => n + p.data.length, 0) <= PICTURE_BATCH_CHARS, "too many pictures in one request");
export type RunPicture = z.infer<typeof picturesSchema>[number];

export const jobFileSchema = z
  .object({
    path: z.string().regex(BUNDLE_PATH_RE, "path: letters, digits, . _ - and one folder; no leading dot"),
    mime: z.enum(BUNDLE_MIMES),
    text: z.string().optional(),
    base64: z.string().regex(/^[A-Za-z0-9+/]*=*$/, "base64 only").optional(),
  })
  .strict()
  .refine((f) => (f.text === undefined) !== (f.base64 === undefined), "a file has text or base64, not both")
  .refine((f) => (f.base64 !== undefined) === isBinaryMime(f.mime), "images and PDFs are base64, text files are text");

const fileList = (maxFiles: number, maxBytes: number) =>
  z
    .array(jobFileSchema)
    .max(maxFiles)
    .refine((fs) => new Set(fs.map((f) => f.path.toLowerCase())).size === fs.length, "file paths must be unique")
    .refine((fs) => fs.reduce((n, f) => n + fileBytes(f), 0) <= maxBytes, `files may total at most ${maxBytes} bytes`);

export const jobFilesSchema = fileList(MAX_BUNDLE_FILES, MAX_BUNDLE_BYTES);
export const resultFilesSchema = fileList(MAX_RESULT_FILES, MAX_RESULT_BYTES);
const pipelineResultSchema = fileList(1, MAX_PIPELINE_RESULT_BYTES).refine(
  fs => fs[0]?.path === "result.json" && fs[0].mime === "application/json",
);
export type JobFile = z.infer<typeof jobFileSchema>;

export const uploadSchema = z
  .object({
    path: z.string().regex(BUNDLE_PATH_RE, "path: letters, digits, . _ - and one folder; no leading dot"),
    mime: z.enum(BUNDLE_MIMES),
    size: z.number().int().positive().max(MAX_FILE_CHARS, `a file may be at most ${MAX_FILE_CHARS} base64 characters`),
    parts: z.number().int().positive(),
  })
  .strict()
  .refine((u) => u.size % 4 === 0, "size must be a base64 length (a multiple of 4)")
  .refine((u) => u.parts === partsFor(u.size), `parts must be size / ${PART_CHARS}, rounded up`);

export const newJobSchema = z.object({
  kind: z.enum(JOB_KINDS).default("ask"),
  notebookId: z.string().max(100).default(""),
  sectionId: z.string().min(1).max(100).nullable().default(null),
  agent: z.enum(AGENTS),
  question: z.string().trim().min(1).max(4000),
  context: z.string().max(100_000).default(""),
  image: z
    .string()
    .max(MAX_IMAGE)
    .regex(/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/, "image must be a base64 PNG data URL")
    .nullable()
    .default(null),
  files: jobFilesSchema.default([]),
  uploads: z.array(uploadSchema).max(MAX_UPLOAD_FILES).default([]),
  options: jobOptionsSchema.default({}),
})
  .refine((j) => j.notebookId.length > 0, { path: ["notebookId"], message: "required for a question" })
  .refine((j) => !j.uploads.length, { path: ["uploads"], message: "questions send files inline, not as uploads" })
  .refine((j) => j.uploads.reduce((n, u) => n + u.size, 0) <= MAX_TOTAL_CHARS, { path: ["uploads"], message: `uploads may total at most ${MAX_TOTAL_CHARS} base64 characters` })
  .refine((j) => new Set([...j.files, ...j.uploads].map((f) => f.path.toLowerCase())).size === j.files.length + j.uploads.length, { path: ["uploads"], message: "file paths must be unique" });
export type NewJob = z.infer<typeof newJobSchema>;

export const jobInputSchema = z
  .object({
    path: z.string().regex(BUNDLE_PATH_RE),
    part: z.number().int().nonnegative(),
    data: z.string().max(PART_CHARS).regex(/^[A-Za-z0-9+/]*=*$/, "base64 only"),
  })
  .strict();

/** Latency stamps a device or bridge reports: "<who>.<event>" → epoch ms (or a duration). */
export const traceSchema = (who: "client" | "bridge") =>
  z
    .record(z.string().regex(new RegExp(`^${who}\\.[a-z_]{1,40}$`)), z.number().finite())
    .refine((t) => Object.keys(t).length <= 40, "at most 40 trace entries");

/** The lease a claim hands out (jobs.claim); every later call for that run names it. */
export const claimIdSchema = z.string().regex(/^clm_[A-Za-z0-9_-]{1,40}$/);

export const jobUpdateSchema = z
  .object({
    /** Which claim of the job this run is; absent from bridges before leases. */
    claimId: claimIdSchema.optional(),
    trace: traceSchema("bridge").optional(),
    /** The question with a voice message's transcript; only for a turn that has one. */
    question: z.string().trim().min(1).max(4000).optional(),
    sessionId: z.string().min(1).max(200).optional(),
    append: z.string().max(MAX_OUTPUT).optional(),
    output: z.string().max(MAX_OUTPUT).optional(),
    thinking: z.string().max(MAX_THINKING).optional(),
    thinkingAppend: z.string().max(MAX_THINKING).optional(),
    status: z.enum(["done", "error"]).optional(),
    error: z.string().max(4000).optional(),
    files: resultFilesSchema.or(pipelineResultSchema).optional(),
  })
  .refine((u) => !(u.append !== undefined && u.output !== undefined), "send append or output, not both")
  .refine((u) => !(u.thinkingAppend !== undefined && u.thinking !== undefined), "send thinkingAppend or thinking, not both")
  .refine((u) => u.files === undefined || u.status === "done", "files come with the final done update");
export type JobUpdate = z.infer<typeof jobUpdateSchema>;

export interface Job {
  id: string;
  kind: JobKind;
  notebookId: string;
  sectionId: string | null;
  agent: Agent;
  question: string;
  options: JobOptions;
  status: JobStatus;
  output: string;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
  uploads: UploadSpec[];
  resultFiles: (Pick<JobFile, "path" | "mime"> & { size: number; text?: string; base64?: string })[];
}

export interface ClaimedJob extends Job {
  /** This run's lease: a reclaim (after the job went stale) hands out a new one, and the old run's calls are refused. */
  claimId: string;
  /** Continue the numbering of saved pipeline steps after a reclaim. */
  lastStep?: number;
  context: string;
  image: string | null;
  files: JobFile[];
  /** A chat turn's thread (its agent session) and earlier answers. */
  thread?: { id?: string; agent: string; agent_session: unknown };
  history?: { question: string; output: string }[];
  /** Pipeline permission is explicit so a bridge can distinguish older claims carrying chat settings. */
  subagents?: { scope?: "pipeline"; pref: unknown; disabled: Record<string, string[]> };
}

/** A jobs row as SQLite holds it: times in ms, JSON as text, booleans as 0/1. */
export interface JobRow extends Record<string, SqlValue> {
  id: string; kind: JobKind; notebook_id: string; section_id: string | null; agent: Agent; question: string;
  context: string; image: string | null; options: string; files: string | null; uploads: string | null;
  result_files: string | null; status: JobStatus; output: string; thinking: string; error: string | null;
  claimed_by: string | null; claimed_at: number | null; claim_id: string | null; created_at: number; updated_at: number; finished_at: number | null;
  thread_id: string | null; turn: number | null; chat_context: string | null; chat_files: string | null;
  attachments: string; transcribed: number; trace: string;
  /** The room-wide sequence number of the job's last change (migration 5's triggers). */
  rev: number;
  /** Bumped when output (thinking) was replaced rather than extended: a reclaim or a resent answer. */
  output_rev: number; thinking_rev: number;
}

// Helpers the chat area shares.
export const iso = (ms: number | null) => (ms == null ? null : new Date(ms).toISOString());
export const parse = <T>(text: string | null, fallback: T): T => (text == null ? fallback : (JSON.parse(text) as T));
/** Postgres measured text in code points (left(), length(), substring()); so do these. */
export const cpLength = (s: string) => {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // A high surrogate followed by a low one is a single code point.
    if (!(c >= 0xdc00 && c <= 0xdfff && i > 0 && s.charCodeAt(i - 1) >= 0xd800 && s.charCodeAt(i - 1) <= 0xdbff)) n++;
  }
  return n;
};
export const cpSlice = (s: string, start: number, end?: number): string => {
  if (start <= 0 && end === undefined) return s;
  let u16Start = s.length;
  let u16End = s.length;
  let cp = 0;
  let i = 0;
  if (start <= 0) u16Start = 0;
  while (i < s.length) {
    if (cp === start) u16Start = i;
    if (end !== undefined && cp === end) { u16End = i; break; }
    const c = s.charCodeAt(i);
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && s.charCodeAt(i + 1) >= 0xdc00 && s.charCodeAt(i + 1) <= 0xdfff ? 2 : 1;
    cp++;
  }
  return u16Start >= u16End ? "" : s.slice(u16Start, u16End);
};
export const cpLeft = (s: string, n: number) => (s.length <= n ? s : cpSlice(s, 0, n));
export const randomId = (prefix: string, bytes: number) => prefix + base64url(crypto.getRandomValues(new Uint8Array(bytes)));

export const ACTIVE = ["uploading", "queued", "running"] as const;
export const ACTIVE_SQL = `(${ACTIVE.map((s) => `'${s}'`).join(", ")})`;
/** A voice message the bridge still has to transcribe (src/lib/context.ts VOICE_PATH_RE). */
const NEEDS_TRANSCRIPT = (j: string) =>
  `(${j}.transcribed = 0 and exists (select 1 from json_each(coalesce(${j}.attachments, '[]')) a where json_extract(a.value, '$.path') glob 'voice-message.*'))`;

/** What a bridge can run beyond plain questions; an older bridge sends none and never gets chats. */
export const BRIDGE_FEATURES = ["chat", "voice", "sources", "pipeline"] as const;

/** Tells the Mac bridge a job can be claimed, over its socket to this room (bridge/room.ts). */
export const wakeBridge = (room: RoomContext) => room.sendBridges({ t: "jobs" });
/** Tells devices a chat thread changed; an open chat fetches its turns (src/components/chat/useChat.ts). */
/** Streamed text that rides on a chat hint, so an open chat shows it without fetching
 *  (src/lib/chat-api.ts applyTurnDelta). Offsets and text are in code points, like the polls. */
export interface TurnDelta {
  jobId: string; turn: number; status: JobStatus; updatedAt: string;
  /** The change's place in the room's sequence, and the texts' revisions (a delta only extends the same revision). */
  rev: number; outputRev: number; thinkingRev: number;
  output: { offset: number; text: string };
  thinking: { offset: number; text: string };
}
/** Longer deltas (a whole answer resent) stay out of the frame; the device fetches them. */
const MAX_DELTA_CHARS = 32_000;

export const chatHint = (room: RoomContext, threadId: string | null, delta?: TurnDelta) => {
  if (!threadId) return;
  const small = delta && delta.output.text.length + delta.thinking.text.length <= MAX_DELTA_CHARS;
  room.sendDevices({ t: "chat", threadId, at: room.now(), ...(small ? { delta } : {}) });
};

/**
 * A job outside any chat (a course run, Update sources, marking) changed: devices watching it fetch
 * its steps or status at once instead of waiting for their next poll (performance plan 2.2,
 * src/components/sources/PipelineRun.tsx useRunSteps). A chat turn gets the chat hint instead.
 */
export const jobHint = (room: RoomContext, r: { id: string; thread_id: string | null }) => {
  if (r.thread_id) chatHint(room, r.thread_id);
  else room.sendDevices({ t: "job", jobId: r.id, at: room.now() });
};

/** When any active device token was last used: the bridge counts as online if this is recent. */
export const bridgeSeenAt = (room: RoomContext) =>
  iso(room.sql.exec<{ at: number | null }>("select max(last_used_at) as at from device_tokens where revoked_at is null").toArray()[0]?.at ?? null);

/**
 * Whether a call comes from the job's current run: when it names a lease, it must be the job's
 * latest one. A bridge from before leases names none and is matched by its device alone.
 */
export const holdsClaim = (r: { claim_id: string | null }, claimId: string | undefined) => claimId === undefined || r.claim_id == null || r.claim_id === claimId;

const one = (room: RoomContext, id: string) => room.sql.exec<JobRow>("select * from jobs where id = ?", id).toArray()[0];

function toJob(r: JobRow, withContent = false): Job {
  return {
    id: r.id,
    kind: r.kind ?? "ask",
    notebookId: r.notebook_id,
    sectionId: r.section_id,
    agent: r.agent,
    question: r.question,
    options: parse(r.options, {}),
    status: r.status,
    output: r.output,
    error: r.error,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
    finishedAt: iso(r.finished_at),
    uploads: parse(r.uploads, []),
    resultFiles: parse<JobFile[]>(r.result_files, []).map((f) => ({ path: f.path, mime: f.mime, size: (f.text ?? f.base64 ?? "").length, ...(withContent ? (f.base64 !== undefined ? { base64: f.base64 } : { text: f.text }) : {}) })),
  };
}

export interface NewJobRow {
  id: string; kind: JobKind; notebookId: string; sectionId: string | null; agent: string; question: string;
  context?: string; image?: string | null; options: string; files: string | null; uploads: string | null; status: JobStatus;
  threadId?: string; turn?: number; chatContext?: string | null; chatFiles?: string | null; attachments?: string; trace?: string;
}
export function insertJob(room: RoomContext, j: NewJobRow) {
  const now = room.now();
  room.sql.exec(
    `insert into jobs (id, kind, notebook_id, section_id, agent, question, context, image, options, files, uploads, status,
       created_at, updated_at, thread_id, turn, chat_context, chat_files, attachments, trace)
     values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    j.id, j.kind, j.notebookId, j.sectionId, j.agent, j.question, j.context ?? "", j.image ?? null, j.options, j.files, j.uploads, j.status,
    now, now, j.threadId ?? null, j.turn ?? null, j.chatContext ?? null, j.chatFiles ?? null, j.attachments ?? "[]", j.trace ?? "{}",
  );
}

/** Keeps a chat turn's uploaded parts for a regenerate or an edit: only the latest turn of a live thread. */
export function keepChatInputs(room: RoomContext, r: Pick<JobRow, "id" | "thread_id" | "turn">) {
  if (r.thread_id == null) return;
  room.sql.exec(
    `insert into chat_input_parts (job_id, path, part, data)
     select p.job_id, p.path, p.part, p.data from job_inputs p where p.job_id = ?
       and ? = (select max(turn) from jobs where thread_id = ?)
       and exists (select 1 from chat_threads where id = ? and deleted_at is null)
     on conflict do nothing`,
    r.id, r.turn, r.thread_id, r.thread_id,
  );
}

/**
 * A turn that ends after a newer one was sent (or after its chat was deleted) can never be sent
 * again, so its inline files and upload copies go as it finishes (the newer turn's prune skipped
 * them while it ran). The latest turn keeps its copy, for a regenerate or an edit.
 */
export function dropSupersededReplay(room: RoomContext, r: Pick<JobRow, "id" | "thread_id">) {
  if (r.thread_id == null) return;
  const superseded = room.sql.exec(
    `select 1 as x from jobs where id = ?
       and (not exists (select 1 from chat_threads where id = ? and deleted_at is null) or turn < (select max(turn) from jobs where thread_id = ?))`,
    r.id, r.thread_id, r.thread_id,
  ).toArray().length;
  if (!superseded) return;
  room.sql.exec("update jobs set chat_files = null where id = ? and chat_files is not null", r.id);
  room.sql.exec("delete from chat_input_parts where job_id = ?", r.id);
}

/** A finished turn may unblock the next one in its thread: tell the bridge. */
function wakeIfThreadWaiting(room: RoomContext, threadId: string | null) {
  if (threadId && room.sql.exec("select 1 as x from jobs where thread_id = ? and status = 'queued' limit 1", threadId).toArray().length) wakeBridge(room);
}

export function cancelJob(room: RoomContext, id: string): Job | null {
  const r = one(room, id);
  if (!r || !(ACTIVE as readonly string[]).includes(r.status)) return null;
  const now = room.now();
  room.transaction(() => {
    room.sql.exec("update jobs set status = 'cancelled', updated_at = ?, finished_at = ?, image = null, context = '', files = null where id = ?", now, now, id);
    keepChatInputs(room, r);
    room.sql.exec("delete from job_inputs where job_id = ?", id);
    dropSupersededReplay(room, r);
  });
  jobHint(room, r);
  wakeIfThreadWaiting(room, r.thread_id);
  return toJob(one(room, id));
}

/** One part of a declared upload; the last one queues the job. A 409 carries the job's status. */
export type InputResult = { ok: true; status: JobStatus; received: number; expected: number } | { ok: false; status: 400 | 404 | 409; error: string; jobStatus?: JobStatus };

export type UpdateResult = { ok: true; status: JobStatus } | { ok: false; reason: "cancelled" | "not_claimed" | "result_too_large" };

/** Read the applicable permission when claiming the job. The room has one user. */
function subagentPrefs(room: RoomContext, scope: "chat" | "pipeline" = "chat"): NonNullable<ClaimedJob["subagents"]> {
  const read = (key: string) => {
    const v = room.sql.exec<{ value: string }>("select value from user_prefs where key = ? order by updated_at desc limit 1", key).toArray()[0]?.value;
    try {
      return v ? JSON.parse(v) : null;
    } catch {
      return null;
    }
  };
  const disabled = read("chat.disabledModels") ?? {};
  // Older bridges interpret a missing preference as permission to use every personal model.
  if (scope === "pipeline") return { scope, pref: read("ai.pipelineSubagents") ?? { enabled: false, models: {} }, disabled };
  return { pref: read("ai.subagents"), disabled };
}

/** Bound values per statement this code uses at most: the Durable Object's SQLite refuses more than 100. */
export const MAX_SQL_BINDS = 50;

/** Days a finished course run keeps its AI steps (src/lib/run-steps.ts). */
export const STEP_DAYS = 30;

/** Every sub-agent card of these jobs, by job (any number of jobs: asked for MAX_SQL_BINDS at a time). */
export function subtasksOf(room: RoomContext, jobIds: string[]): Map<string, Subtask[]> {
  const rows: { job_id: string; data: string; cancel: number }[] = [];
  for (let i = 0; i < jobIds.length; i += MAX_SQL_BINDS) {
    const chunk = jobIds.slice(i, i + MAX_SQL_BINDS);
    rows.push(...room.sql.exec<{ job_id: string; data: string; cancel: number }>(
      `select job_id, data, cancel from job_subtasks where job_id in (${chunk.map(() => "?").join(", ")}) order by job_id, cast(substr(id, 2) as integer)`,
      ...chunk,
    ).toArray());
  }
  return subtaskMap(rows);
}

/** Every sub-agent card of a thread's turns, in one statement however long the thread. */
export function subtasksOfThread(room: RoomContext, threadId: string): Map<string, Subtask[]> {
  return subtaskMap(room.sql.exec<{ job_id: string; data: string; cancel: number }>(
    `select s.job_id, s.data, s.cancel from job_subtasks s join jobs j on j.id = s.job_id
     where j.thread_id = ? order by s.job_id, cast(substr(s.id, 2) as integer)`,
    threadId,
  ).toArray());
}

function subtaskMap(rows: { job_id: string; data: string; cancel: number }[]) {
  const out = new Map<string, Subtask[]>();
  for (const r of rows) {
    const sub = parse<Subtask>(r.data, null as unknown as Subtask);
    if (!sub) continue;
    const list = out.get(r.job_id) ?? [];
    list.push(r.cancel && (sub.status === "queued" || sub.status === "running") ? { ...sub, cancelRequested: true } : sub);
    out.set(r.job_id, list);
  }
  return out;
}

// The bridge can be in the middle of a multi-hour job when the app updates.
// Report one current snapshot, even when no artifact changed since the last
// poll. The partial index skips completed calls and their output.
function liveProgress(room: RoomContext, id: string, state?: { control?: { paused: boolean }; recovery?: Parameters<typeof pipelineProgress>[2] }) {
  const job = room.sql.exec<{ output: string; claimed_at: number }>(
    "select output, claimed_at from jobs where id=?", id).toArray()[0];
  const rows = state ? [] : room.sql.exec<{ key: string; data: string }>(
    "select key, data from pipeline_artifacts where job_id=? and key in ('control','recovery')", id).toArray();
  const control = state?.control ?? parse<{ paused: boolean } | undefined>(rows.find(r => r.key === "control")?.data ?? null, undefined);
  const recovery = state?.recovery ?? parse<RecoveryStatus | undefined>(rows.find(r => r.key === "recovery")?.data ?? null, undefined);
  const calls = room.sql.exec<{ title: string; model: string; account: string; phase?: RunStep["phase"]; source?: string }>(
    `select json_extract(data,'$.title') title, json_extract(data,'$.model') model,
            json_extract(data,'$.account') account, json_extract(data,'$.phase') phase, json_extract(data,'$.source') source
       from job_subtasks
      where job_id=? and updated_at>=? and id not like '%t%' and json_extract(data,'$.status')='running'
      order by json_extract(data,'$.createdAt') desc, rowid desc`, id, job.claimed_at).toArray();
  return pipelineProgress(job.output, control, recovery,
    calls.map(c => ({ ...c, source: c.source ? parse<RunStep["source"]>(c.source, undefined) : undefined })));
}

// A phone asks the desktop that owns the course settings to supply the inputs.
// Until then the existing upload gate keeps this job out of bridge claims.
const courseTarget = z.enum(["mac", "browser"]);
const courseRequest = z.object({
  requestId: z.string().uuid(), courseId: z.string().min(1).max(100),
  action: z.enum(["scan", "process"]), target: courseTarget,
  files: picks.optional(),
}).strict().refine(r => !r.files || r.action === "process");
const prepareCourse = z.object({
  target: courseTarget, owner: z.string().regex(/^[a-zA-Z0-9_-]{21,64}$/),
  job: newJobSchema.optional(), error: z.string().min(1).max(1000).optional(),
}).strict().refine(r => !!r.job !== !!r.error);

function courseCode(room: RoomContext, id: string) {
  const code = room.sql.exec<{ code: string }>(
    "select json_extract(data,'$.course.code') code from entities where id=? and kind='folder' and deleted=0", id).toArray()[0]?.code;
  return typeof code === "string" && code.trim() ? code : undefined;
}

function courseBusy(room: RoomContext, courseId: string, except = "") {
  return room.sql.exec(`select 1 from jobs where notebook_id=? and id!=? and kind in ('sources','pipeline')
    and status in ${ACTIVE_SQL} limit 1`, courseId, except).toArray().length > 0;
}

export function pendingCourses(room: RoomContext) {
  return room.sql.exec<{ id: string; courseId: string; kind: string; target: string }>(
    `select id, notebook_id courseId, kind, course_target target from jobs
     where status='uploading' and course_target is not null order by created_at`).toArray();
}

function requestCourse(room: RoomContext, r: z.infer<typeof courseRequest>) {
  const id = "job_" + r.requestId.toLowerCase();
  const kind = r.action === "scan" ? "sources" : "pipeline";
  const existing = one(room, id);
  if (existing) return existing.kind === kind && existing.notebook_id === r.courseId && existing.course_target === r.target
    && sameFiles(selectedFiles(room, id) ?? [], r.files ?? [])
    ? { id } : { error: "Request already used." };
  const code = courseCode(room, r.courseId);
  if (!code) return { error: "This course is unavailable. Sync your library and try again." };
  if (courseBusy(room, r.courseId)) return { error: "This course already has a job in progress." };
  const selected = r.files && resolvePicks(room, r.courseId, r.files);
  if (r.files && !selected) return { error: "A selected file changed or disappeared. Sync and choose the files again." };
  room.transaction(() => {
    insertJob(room, {
      id, kind, notebookId: r.courseId, sectionId: null, agent: "claude", status: "uploading",
      question: (kind === "sources" ? "Scan folder for " : selected ? "Process selected files for " : "Process pending files for ") + code,
      options: kind === "sources" ? "{}" : '{"pipelineStep":"process"}', files: null, uploads: null,
    });
    room.sql.exec("update jobs set course_target=? where id=?", r.target, id);
    if (selected) saveFiles(room, id, selected, true);
  });
  room.sendDevices({ t: "job", jobId: id, courseRequest: r.target });
  if (r.target === "mac") room.sendBridges({ t: "course" });
  return { id };
}

function supplyCourse(room: RoomContext, r: z.infer<typeof prepareCourse> & { id: string }) {
  const row = one(room, r.id);
  if (!row || row.course_target !== r.target || row.status !== "uploading") return null;
  const job = r.job;
  if (job && (job.kind !== row.kind || job.notebookId !== row.notebook_id ||
      (job.kind === "pipeline" && !["plan", "process"].includes(job.options.pipelineStep ?? "")))) return null;
  const now = room.now();
  const selection = selectedFiles(room, row.id);
  const files = job?.kind === "pipeline" ? courseFiles(job, selection) : undefined;
  const problem = r.error ?? (!courseCode(room, row.notebook_id) ? "This course was removed."
    : selection && (!files || !resolvePicks(room, row.notebook_id, selection))
      ? "The desktop could not match the selected files. Sync and choose the files again."
    : courseBusy(room, row.notebook_id, r.id) ? "Another course job started. Try again when it finishes." : null);
  if (!job || problem) {
    room.sql.exec("update jobs set status='error', error=?, updated_at=?, finished_at=? where id=?", problem, now, now, r.id);
  } else {
    room.transaction(() => {
      if (files) saveFiles(room, r.id, files, !!selection);
      room.sql.exec(`update jobs set status='queued', course_owner=?, agent=?, options=?, question=?, files=?, updated_at=? where id=?`,
        r.owner, job.agent, JSON.stringify(job.options), job.question, JSON.stringify(job.files), now, r.id);
    });
    wakeBridge(room);
  }
  jobHint(room, row);
  return { queued: !problem };
}

// Project short summaries in SQLite. Downloading all the inputs, results and
// streaming answers for every open job can exceed the room's memory limit.
function jobOverview(room: RoomContext) {
  // t1 is a chat helper, a12t1 belongs to a course step. The model call
  // itself (a12) has progress, but no independent cancellation handle.
  const helpers = room.sql.exec<{ job_id: string; id: string; title: string; model: string; status: string; cancel: number; background: number }>(
    `select job_id,id,json_extract(data,'$.title') title,json_extract(data,'$.model') model,
      json_extract(data,'$.status') status,cancel,json_extract(data,'$.background') background
     from job_subtasks where id glob '*t[0-9]*' and json_extract(data,'$.status') in ('queued','running')`).toArray();
  const entries = room.sql.exec<JobRow>(
    `with recent as (
      select j.id from jobs j where finished_at is not null
        and (thread_id is null or exists(select 1 from chat_threads where id=j.thread_id and deleted_at is null))
      order by finished_at desc, j.rowid desc limit 30
    ), visible as (
      select id from jobs where status in ${ACTIVE_SQL}
      union select id from recent
      union select job_id from job_subtasks where id glob '*t[0-9]*' and json_extract(data,'$.status') in ('queued','running')
       and json_extract(data,'$.background')=1
    )
    select j.id,j.kind,j.notebook_id,j.status,j.agent,substr(j.question,1,220) question,j.options,
      j.updated_at,j.created_at,substr(j.error,1,1000) error,j.course_target,j.finished_at,
      (select json_array_length(files) from course_job_files where job_id=j.id and selected=1) selected_count
    from visible join jobs j on j.id=visible.id
    where j.thread_id is null or exists(select 1 from chat_threads where id=j.thread_id and deleted_at is null)
    order by coalesce(j.finished_at,j.created_at) desc, j.rowid desc`).toArray();
  const jobs = entries.map(row => {
    const { model, effort, pipelineStep } = parse<JobOptions>(row.options, {});
    const running = row.status === "running";
    const subtasks = helpers.filter(h => h.job_id === row.id && (running || h.background && row.status === "done"))
      .map(h => ({ id: h.id, title: h.title, model: h.model, status: h.status, stopping: !!h.cancel }));
    const pipeline = row.kind === "pipeline" && (running || row.status === "queued");
    return {
      id: row.id, notebookId: row.notebook_id, kind: row.kind, status: row.status, target: row.course_target,
      question: row.kind === "sources" ? "Scan course folder" : row.question, error: row.error, selectedCount: row.selected_count,
      agent: row.agent, model, effort, pipelineStep, subtasks, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
      ...(pipeline ? runSummary(room, row.id, running) : {}),
    };
  });
  return { jobs, bridgeSeenAt: bridgeSeenAt(room) };
}

// Older bridges can write opaque workspace data. One malformed heartbeat
// must not make the whole account's job list unreadable on iPhone.
const count = z.number().int().nonnegative();
const usageSummary = z.object({ calls: count, input: count, output: count, maxCalls: count, maxTokens: count }).partial();
const recoverySummary = z.object({
  selected: z.string(), reason: z.string(), task: z.string(), reading: z.boolean(),
  failedCount: count, limit: z.enum(["model call", "token"]),
  failures: z.array(z.object({ name: z.string(), error: z.string() })),
}).partial();

function runSummary(room: RoomContext, id: string, running: boolean) {
  const rows = room.sql.exec<{ key: string; data: string }>(
    "select key,data from pipeline_artifacts where job_id=? and key in ('control','usage','recovery')", id).toArray();
  const read = <T,>(key: string) => {
    try { return parse<T | undefined>(rows.find(r => r.key === key)?.data ?? null, undefined); }
    catch { return undefined; }
  };
  const control = read<{ paused: boolean; skip: number[]; priority?: number; instructions: string;
    maxCalls?: number; maxTokens?: number; retryFailed?: boolean; routing?: { primary?: string } }>("control");
  const usage = usageSummary.safeParse(read("usage")).data;
  const recovery = recoverySummary.safeParse(read("recovery")).data;
  const progress = running ? liveProgress(room, id, { control, recovery }) : undefined;
  return {
    progress, paused: !!control?.paused, skip: control?.skip ?? [], priority: control?.priority, instructions: control?.instructions,
    maxCalls: control?.maxCalls ?? usage?.maxCalls, maxTokens: control?.maxTokens ?? usage?.maxTokens,
    calls: usage?.calls, input: usage?.input, outputTokens: usage?.output, primary: control?.routing?.primary,
    retryFailed: !!control?.retryFailed, reading: recovery?.reading, limit: recovery?.limit, reason: recovery?.reason,
    failures: recovery?.failures?.slice(0, 12).map(f => ({ name: f.name, error: f.error.slice(0, 300) })),
  };
}

export const jobs: Area = {
  name: "jobs",
  schema: [
    `create table if not exists jobs (
       id text primary key, kind text not null default 'ask', notebook_id text not null default '', section_id text,
       agent text not null, question text not null, context text not null default '', image text,
       options text not null default '{}', files text, uploads text, result_files text,
       status text not null default 'queued', output text not null default '', thinking text not null default '', error text,
       claimed_by text, claimed_at integer, created_at integer not null, updated_at integer not null, finished_at integer,
       thread_id text, turn integer, chat_context text, chat_files text, attachments text not null default '[]',
       transcribed integer not null default 0, trace text not null default '{}')`,
    `create unique index if not exists jobs_thread_turn_idx on jobs(thread_id, turn) where thread_id is not null`,
    `create index if not exists jobs_thread_updated_idx on jobs(thread_id, updated_at)`,
    `create index if not exists jobs_queue_idx on jobs(status, created_at)`,
    `create index if not exists jobs_section_idx on jobs(section_id, created_at)`,
    `create index if not exists jobs_notebook_idx on jobs(notebook_id, created_at)`,
    `create table if not exists job_inputs (job_id text not null, path text not null, part integer not null, data text not null, primary key (job_id, path, part))`,
    `create table if not exists chat_input_parts (job_id text not null, path text not null, part integer not null, data text not null, primary key (job_id, path, part))`,
    // A lead's sub-agents (bridge/harness.ts): one card each, sent by the bridge as it changes.
    `create table if not exists job_subtasks (job_id text not null, id text not null, data text not null, cancel integer not null default 0, updated_at integer not null, primary key (job_id, id))`,
  ],
  // Imports abandoned mid-upload (tab closed) for a day, and what finished or deleted jobs leave behind.
  housekeeping(room: RoomContext) {
    const now = room.now();
    room.sql.exec("delete from pipeline_artifacts where job_id not in (select id from jobs where finished_at is null or finished_at >= ?)", now - STEP_DAYS * 86_400_000);
    room.sql.exec("delete from pipeline_pictures where job_id not in (select id from jobs where finished_at is null or finished_at >= ?)", now - STEP_DAYS * 86_400_000);
    room.sql.exec("delete from job_subtasks where job_id not in (select id from jobs)");
    room.sql.exec("delete from course_job_files where job_id not in (select id from jobs)");
    // A course run's AI steps are its receipts: kept 30 days after it finished.
    room.sql.exec(
      "delete from job_subtasks where id like 'a%' and job_id in (select id from jobs where kind = 'pipeline' and finished_at is not null and finished_at < ?)",
      now - STEP_DAYS * 86_400_000,
    );
    room.sql.exec(
      "update jobs set status = 'cancelled', finished_at = ?, updated_at = ?, files = null where status = 'uploading' and updated_at < ?",
      now, now, now - 86_400_000,
    );
    room.sql.exec("delete from job_inputs where job_id not in (select id from jobs where status in ('uploading', 'queued', 'running'))");
  },
  ops: {
    overview: jobOverview,
    courseActivity,
    requestCourse,
    supplyCourse,
    courseRequests(room: RoomContext, a: { target: string; selection: boolean }) {
      // Older collectors must never interpret a selection as all pending files.
      const requests = pendingCourses(room).filter(r => r.target === a.target).flatMap(r => {
        const files = selectedFiles(room, r.id);
        return files && !a.selection ? [] : [{ ...r, files }];
      });
      const tools = waitingTools(room).filter(t => t.target === a.target).map(t => t.id);
      const head = requests.length || tools.length ? room.sql.exec<{ n: number }>("select coalesce(max(seq),0) n from entities").toArray()[0].n : 0;
      return { requests, head, ...(tools.length ? { tools } : {}) };
    },
    /** The bridge's half: keeps a running course run's pictures. Null: not this claim's job, or full. */
    addPictures(room: RoomContext, a: { id: string; deviceId: string; claimId?: string; pictures: RunPicture[] }) {
      const job = room.sql.exec<JobRow>("select claimed_by, claim_id, status from jobs where id = ? and kind = 'pipeline'", a.id).toArray()[0];
      if (!job || job.claimed_by !== a.deviceId || job.claim_id !== a.claimId || job.status !== "running") return null;
      // A reply can be lost after the whole batch was saved. Charge only new
      // content, and check the whole batch before writing any of it.
      const fresh = new Map<string, RunPicture>();
      for (const p of a.pictures) if (!fresh.has(p.id)) fresh.set(p.id, p);
      const existing = room.sql.exec<{ id: string }>(
        "select id from pipeline_pictures where job_id=? and id in (select value from json_each(?))",
        a.id, JSON.stringify([...fresh.keys()])).toArray();
      for (const row of existing) fresh.delete(row.id);
      if (!fresh.size) return { ok: true };
      const size = room.sql.exec<{ n: number }>("select coalesce(sum(size),0) n from pipeline_pictures where job_id=?", a.id).toArray()[0].n;
      if ([...fresh.values()].reduce((n, p) => n + p.data.length, size) > MAX_RUN_PICTURE_CHARS) return null;
      room.transaction(() => {
        for (const p of fresh.values())
          room.sql.exec("insert into pipeline_pictures values(?,?,?,?,?)", a.id, p.id, p.mime, p.data, p.data.length);
      });
      return { ok: true };
    },
    /** The app's half: as many of the asked-for pictures as fit one answer; it asks again for the rest. */
    pictures(room: RoomContext, a: { id: string; ids: string[] }) {
      const out: Record<string, { mime: string; data: string }> = {};
      let chars = 0;
      for (const id of a.ids) {
        const row = room.sql.exec<{ size: number }>("select size from pipeline_pictures where job_id=? and id=?", a.id, id).toArray()[0];
        if (!row) continue;
        if (chars && chars + row.size > PICTURE_BATCH_CHARS) break;
        chars += row.size;
        out[id] = room.sql.exec<{ mime: string; data: string }>("select mime, data from pipeline_pictures where job_id=? and id=?", a.id, id).toArray()[0];
      }
      return { pictures: out };
    },
    workspace(room: RoomContext, a: { id: string; deviceId?: string; claimId?: string; key?: string; data?: string; since?: number }) {
      const job = room.sql.exec<JobRow>("select id, thread_id, claimed_by, claim_id, status from jobs where id = ? and kind = 'pipeline'", a.id).toArray()[0];
      if (!job) return null;
      if (a.deviceId && (job.claimed_by !== a.deviceId || job.claim_id !== a.claimId || job.status !== "running")) return null;
      if (a.key && a.data !== undefined) {
        if (!["running", "queued"].includes(job.status) || (!a.deviceId && a.key !== "control")) return null;
        if (a.key === "control") {
          const previous = room.sql.exec<{data:string}>("select data from pipeline_artifacts where job_id=? and key='control'", a.id).toArray()[0];
          const base = previous ? JSON.parse(previous.data) : { paused:false, priority:null, skip:[], instructions:"" };
          const patch = JSON.parse(a.data);
          // A phone changes one week at a time. Merge against the current
          // list here so a stale screen cannot undo a skip from another device.
          if (patch.weekChange) {
            const { week, skip } = patch.weekChange;
            const weeks = new Set<number>(base.skip);
            if (skip) weeks.add(week);
            else weeks.delete(week);
            if (weeks.size > 500) return null;
            if (skip && base.priority === week) patch.priority = null;
            patch.skip = [...weeks];
            delete patch.weekChange;
          }
          if (patch.reviews) patch.reviews = { ...base.reviews, ...patch.reviews };
          a.data = JSON.stringify({ ...base, ...patch });
          if (a.data.length > 60_000) return null;
        }
        const size = room.sql.exec<{ n: number }>("select coalesce(sum(length(cast(data as blob))),0) n from pipeline_artifacts where job_id=? and key!=?", a.id, a.key).toArray()[0].n;
        // Keep space for checked pages and controls even when model inputs are large.
        const cap = a.key === "control" ? 16_300_000 : a.key === "recovery" ? 16_200_000 : a.key.startsWith("call/") ? 10_000_000 : 16_000_000;
        if (size + new TextEncoder().encode(a.data).length > cap) return null;
        room.sql.exec("insert or replace into pipeline_artifacts values(?,?,?,(select coalesce(max(revision),0)+1 from pipeline_artifacts where job_id=?))", a.id, a.key, a.data, a.id);
        jobHint(room, job);
        // A change should wake the bridge even if it was restarted while the
        // run was waiting and its normal idle poll is still minutes away.
        if (a.key === "control") wakeBridge(room);
      }
      const rows = room.sql.exec<{key: string; data: string; revision: number}>(
        "select key,data,revision from pipeline_artifacts where job_id=? and revision>? and " +
        (a.deviceId ? "key='control'" : a.data ? "key='control'" : a.key ? "key=?" : "key not like 'call/%'") + " order by revision",
        a.id, a.since ?? 0, ...(!a.deviceId && !a.data && a.key ? [a.key] : []),
      ).toArray();
      // An empty delta can be a queued job or the last poll of a finished one.
      if (!a.deviceId && !a.key)
        return { rows, status: job.status, progress: job.status === "running" ? liveProgress(room, a.id) : undefined };
      return { rows };
    },
    create(room: RoomContext, input: NewJob) {
      const id = randomId("job_", 9);
      insertJob(room, {
        id, kind: input.kind, notebookId: input.notebookId, sectionId: input.sectionId, agent: input.agent, question: input.question,
        context: input.context, image: input.image, options: JSON.stringify(input.options ?? {}),
        files: input.files?.length ? JSON.stringify(input.files) : null,
        uploads: input.uploads?.length ? JSON.stringify(input.uploads) : null,
        status: input.uploads?.length ? "uploading" : "queued",
      });
      if (input.kind === "pipeline") {
        const files = courseFiles(input);
        if (files?.length) saveFiles(room, id, files, false);
      }
      if (!input.uploads?.length) wakeBridge(room);
      return toJob(one(room, id));
    },
    list(room: RoomContext, f: { sectionId?: string; notebookId?: string; limit?: number }) {
      const [col, value] = f.sectionId ? ["section_id", f.sectionId] : ["notebook_id", f.notebookId ?? ""];
      const rows = room.sql.exec<JobRow>(`select * from jobs where thread_id is null and ${col} = ? order by created_at desc, rowid desc limit ?`, value, f.limit ?? 20).toArray();
      return { jobs: rows.map((r) => toJob(r)), bridgeSeenAt: bridgeSeenAt(room) };
    },
    get(room: RoomContext, a: { id: string }) {
      const r = one(room, a.id);
      if (!r) return null;
      const job = { ...toJob(r, true), ...(r.course_owner ? { courseOwner: r.course_owner } : {}) };
      if (r.kind !== "pipeline") return job;
      const row = room.sql.exec<{data:string}>("select data from pipeline_artifacts where job_id=? and key='control'", a.id).toArray()[0];
      return row ? { ...job, control: parse(row.data, {}) } : job;
    },
    /** The device's latency stamps; the first of each name wins, so a retry or a second tab can't move one. */
    addTrace(room: RoomContext, a: { id: string; trace: Record<string, number> }) {
      const r = one(room, a.id);
      if (!r) return false;
      room.sql.exec("update jobs set trace = ? where id = ?", JSON.stringify({ ...a.trace, ...parse(r.trace, {}) }), a.id);
      return true;
    },
    cancel(room: RoomContext, a: { id: string }) {
      return cancelJob(room, a.id);
    },
    /**
     * The bridge's sub-agent cards for a job it claimed (bridge/harness.ts). Background ones go on
     * after the job finished, so its status doesn't matter. Answers with the ones the student cancelled.
     */
    saveSubtasks(room: RoomContext, a: { id: string; deviceId: string; claimId?: string; subtasks: Subtask[] }): { ok: boolean; cancel: string[] } {
      const r = room.sql.exec<{ thread_id: string | null; claim_id: string | null }>("select thread_id, claim_id from jobs where id = ? and claimed_by = ?", a.id, a.deviceId).toArray()[0];
      if (!r || !holdsClaim(r, a.claimId)) return { ok: false, cancel: [] };
      const now = room.now();
      room.transaction(() => {
        for (const sub of a.subtasks) {
          room.sql.exec(
            `insert into job_subtasks (job_id, id, data, updated_at) values (?, ?, ?, ?)
              on conflict (job_id, id) do update set data = excluded.data, updated_at = excluded.updated_at`,
            a.id, sub.id, JSON.stringify(sub), now,
          );
        }
        // Devices fetch turns changed since their last look, so a finished turn's cards still reach them.
        if (a.subtasks.length) room.sql.exec("update jobs set updated_at = max(updated_at + 1, ?) where id = ?", now, a.id);
      });
      if (a.subtasks.length) jobHint(room, { id: a.id, thread_id: r.thread_id });
      const cancel = room.sql.exec<{ id: string; data: string }>("select id, data from job_subtasks where job_id = ? and cancel = 1", a.id).toArray()
        .filter((x) => ["queued", "running"].includes(parse<Subtask>(x.data, { status: "done" } as Subtask).status))
        .map((x) => x.id);
      return { ok: true, cancel };
    },
    /**
     * A course run's AI steps and their sub-agents changed after `since` (src/lib/run-steps.ts),
     * with the cursor for the next ask. Null when there's no such job.
     */
    steps(room: RoomContext, a: { id: string; since: number }): { steps: Subtask[]; at: number } | null {
      if (!one(room, a.id)) return null;
      const rows = room.sql.exec<{ job_id: string; data: string; cancel: number; updated_at: number }>(
        "select job_id, data, cancel, updated_at from job_subtasks where job_id = ? and updated_at > ? order by updated_at limit 400",
        a.id, a.since,
      ).toArray();
      const steps = subtaskMap(rows).get(a.id) ?? [];
      // A full page may have left rows with the same stamp behind: ask again from just before it.
      const at = rows.length === 400 ? rows[rows.length - 1].updated_at - 1 : Math.max(a.since, ...rows.map((r) => r.updated_at));
      return { steps, at };
    },
    /** The student stops one sub-agent; the bridge hears it with its next card update (within seconds). */
    cancelSubtask(room: RoomContext, a: { id: string; sub: string }) {
      const r = room.sql.exec<{ data: string; thread_id: string | null }>("select s.data, j.thread_id from job_subtasks s join jobs j on j.id = s.job_id where s.job_id = ? and s.id = ?", a.id, a.sub).toArray()[0];
      if (!r) return null;
      const sub = parse<Subtask>(r.data, null as unknown as Subtask);
      if (!sub || !["queued", "running"].includes(sub.status)) return { ok: false };
      room.sql.exec("update job_subtasks set cancel = 1, updated_at = ? where job_id = ? and id = ?", room.now(), a.id, a.sub);
      room.sql.exec("update jobs set updated_at = max(updated_at + 1, ?) where id = ?", room.now(), a.id);
      jobHint(room, { id: a.id, thread_id: r.thread_id });
      return { ok: true };
    },
    /** Hands the oldest runnable job to this device (or reclaims a stale one). A claim doubles as its heartbeat. */
    claim(room: RoomContext, a: { deviceId: string; agents: Agent[]; features: string[]; info?: Record<string, unknown>; busy?: string[]; courseOnly?: boolean; notebookId?: string }): ClaimedJob | null {
      const now = room.now();
      if (a.info) room.sql.exec("update device_tokens set last_used_at = ?, last_seen_info = ? where id = ?", now, JSON.stringify(a.info), a.deviceId);
      if (!a.agents.length) return null;
      const chat = a.features.includes("chat") ? 1 : 0;
      const voice = a.features.includes("voice") ? 1 : 0;
      const sources = a.features.includes("sources") ? 1 : 0;
      const pipeline = a.features.includes("pipeline") ? 1 : 0;
      // A sources job runs no agent: any bridge that can scan takes it, whatever agent it names.
      // A queued or stale pipeline may have switched providers. Respect the
      // saved override on claim without mutating the original job or its inputs.
      const pipelineAgent = `coalesce((
        select substr(id, 1, instr(id, ':') - 1) from (
          select json_extract(data, '$.routing.primary') as id from pipeline_artifacts
          where job_id=j.id and key='control'
        )
      ), j.agent)`;
      // Course jobs run side by side on the Mac, but never two for one course (they share its
      // folder and .padsync/): one for a course the bridge is busy with waits, and the next is picked.
      const busy = a.busy ?? [];
      const pick = room.sql.exec<JobRow>(
        `select * from jobs j
         where (((case when kind='pipeline' then ${pipelineAgent} else agent end) in (${a.agents.map(() => "?").join(", ")}) and (kind = 'ask' or (kind = 'chat' and ? = 1) or (kind = 'pipeline' and ? = 1)))
                or (kind = 'sources' and ? = 1))
           and (? = 1 or not ${NEEDS_TRANSCRIPT("j")})
           and (j.thread_id is null or not exists (select 1 from jobs earlier where earlier.thread_id = j.thread_id and earlier.turn < j.turn and earlier.status in ('uploading', 'queued', 'running')))
           and (status = 'queued' or (status = 'running' and updated_at < ?))
           ${a.courseOnly ? "and kind in ('pipeline', 'sources')" : ""}
           ${busy.length ? `and not (kind in ('pipeline', 'sources') and notebook_id in (${busy.map(() => "?").join(", ")}))` : ""}
           ${a.notebookId !== undefined ? "and notebook_id = ?" : ""}
         order by created_at, rowid limit 1`,
        ...a.agents, chat, pipeline, sources, voice, now - STALE_AFTER_MS, ...busy, ...(a.notebookId !== undefined ? [a.notebookId] : []),
      ).toArray()[0];
      if (!pick) return null;
      const trace = { ...parse<Record<string, number>>(pick.trace, {}), "server.claimed": now };
      // A new lease every claim, so a run this replaces (stale, even on the same Mac) can't write.
      const claimId = randomId("clm_", 9);
      room.sql.exec(
        // A reclaim starts the text again: a new revision, so no device extends the old run's text
        // with the new one's. (A first claim has no text yet to confuse.)
        "update jobs set status = 'running', claimed_by = ?, claimed_at = ?, claim_id = ?, updated_at = ?, output = '', thinking = '', output_rev = output_rev + ?, thinking_rev = thinking_rev + ?, error = null, trace = ? where id = ?",
        a.deviceId, now, claimId, now, pick.status === "running" ? 1 : 0, pick.status === "running" ? 1 : 0, JSON.stringify(trace), pick.id,
      );
      const r = one(room, pick.id);
      jobHint(room, r);
      // A chat turn's files live once, in chat_files (worker/src/api/chat.ts createTurn).
      const job: ClaimedJob = { ...toJob(r), claimId, context: r.context ?? "", image: r.image ?? null, files: parse(r.files ?? (r.kind === "chat" ? r.chat_files : null), []) };
      // A course pipeline step may lead sub-agents too (bridge/pipeline.ts recipes).
      if (r.kind === "pipeline") {
        if (pick.status === "running") {
          // Step cards and their call artifacts travel separately. Either can
          // arrive before the Mac sleeps, so preserve both sets of ids.
          job.lastStep = room.sql.exec<{ n: number }>(
            `select coalesce(max(n),0) n from (
              select cast(substr(id,2) as integer) n from job_subtasks where job_id=? and id glob 'a[0-9]*'
              union all
              select cast(substr(key,7) as integer) n from pipeline_artifacts where job_id=? and key glob 'call/a[0-9]*'
            )`, r.id, r.id).toArray()[0].n;
          room.sql.exec(`update job_subtasks set data=json_set(data,'$.status','cancelled','$.endedAt',?), updated_at=?
            where job_id=? and json_extract(data,'$.status') in ('queued','running')`, now, now, r.id);
        }
        return { ...job, subagents: subagentPrefs(room, "pipeline") };
      }
      if (r.kind !== "chat" || !r.thread_id) return job;
      // A chat turn also carries the thread's agent session and its earlier answers.
      const thread = room.sql.exec<{ agent: string; agent_session: string | null }>("select agent, agent_session from chat_threads where id = ?", r.thread_id).toArray()[0];
      const history = room.sql.exec<{ question: string; output: string }>("select question, output from jobs where thread_id = ? and turn < ? and status = 'done' order by turn", r.thread_id, r.turn).toArray();
      const subagents = subagentPrefs(room);
      if (job.options.pinnedAgent && subagents.pref && typeof subagents.pref === "object") {
        subagents.pref = { ...subagents.pref, autoRoute: false };
      }
      return { ...job, ...(thread ? { thread: { id: r.thread_id, agent: thread.agent, agent_session: parse(thread.agent_session, null) } } : {}), history, subagents };
    },
    /**
     * A bridge update to a job it holds. Only the claiming device may write, and only while the job is
     * running. A cancelled job reports "cancelled" so the bridge stops the agent.
     */
    update(room: RoomContext, a: { id: string; deviceId: string; u: JobUpdate }): UpdateResult {
      const { u } = a;
      const finishing = u.status !== undefined;
      // On streaming chunks (!finishing), avoid reading multi-MB image/context/files blobs from SQLite.
      const found = room.sql.exec<JobRow>(
        finishing
          ? "select * from jobs where id = ? and claimed_by = ? and status = 'running'"
          : "select id, kind, notebook_id, section_id, thread_id, turn, agent, question, transcribed, attachments, options, status, claim_id, output, thinking, error, finished_at, result_files, trace from jobs where id = ? and claimed_by = ? and status = 'running'",
        a.id,
        a.deviceId,
      ).toArray()[0];
      const r = found && holdsClaim(found, u.claimId) ? found : undefined;
      if (!r) {
        const cur = room.sql.exec<{ status: JobStatus; claim_id: string | null }>("select status, claim_id from jobs where id = ? and claimed_by = ?", a.id, a.deviceId).toArray()[0];
        // Another run's lease (a reclaim): not this run's job any more.
        if (!cur || !holdsClaim(cur, u.claimId)) return { ok: false, reason: "not_claimed" };
        if (cur.status === "cancelled") return { ok: false, reason: "cancelled" };
        // The same run sending its finish again (the answer to the first was lost after it was
        // saved): it already happened, so say so and change nothing.
        if (u.status !== undefined && cur.status === u.status && u.claimId !== undefined) return { ok: true, status: cur.status };
        return { ok: false, reason: "not_claimed" };
      }
      // The route cannot know the claimed job's kind. A filename alone must
      // never raise the allowance on a chat, ask or scan.
      if (r.kind !== "pipeline" && u.files && !resultFilesSchema.safeParse(u.files).success)
        return { ok: false, reason: "result_too_large" };
      const now = room.now();
      const needsTranscript = !r.transcribed && u.question !== undefined && parse<{ path: string }[]>(r.attachments, []).some((f) => /^voice-message\./.test(f.path));
      const transcript = u.question !== undefined && needsTranscript;
      const trace: Record<string, number> = { ...parse(r.trace, {}), ...(u.trace ?? {}) };
      if (r.output === "" && (u.output ?? u.append ?? "") !== "" && trace["server.first_output"] === undefined) trace["server.first_output"] = now;
      if (finishing) trace["server.finished"] = now;
      const status = u.status ?? r.status;
      const rawOutput = u.output ?? (u.append ? r.output + u.append : r.output);
      const output = rawOutput.length <= MAX_OUTPUT ? rawOutput : cpLeft(rawOutput, MAX_OUTPUT);
      const rawThinking = u.thinking ?? (u.thinkingAppend ? r.thinking + u.thinkingAppend : r.thinking);
      const thinking = rawThinking.length <= MAX_THINKING ? rawThinking : cpLeft(rawThinking, MAX_THINKING);
      // A full resend that only extends the text is still the same text; anything else replaces it.
      const outputReplaced = u.output !== undefined && !output.startsWith(r.output);
      const thinkingReplaced = u.thinking !== undefined && !thinking.startsWith(r.thinking);
      room.transaction(() => {
        if (finishing) {
          room.sql.exec(
            `update jobs set question = ?, transcribed = ?, trace = ?, output = ?, thinking = ?, status = ?, error = ?, updated_at = ?,
               finished_at = ?, image = null, context = '', files = null, result_files = ?, output_rev = output_rev + ?, thinking_rev = thinking_rev + ? where id = ?`,
            transcript ? u.question! : r.question,
            r.transcribed || transcript ? 1 : 0,
            JSON.stringify(trace),
            output,
            thinking,
            status,
            u.error ?? r.error,
            now,
            now,
            u.files ? JSON.stringify(u.files) : r.result_files,
            outputReplaced ? 1 : 0,
            thinkingReplaced ? 1 : 0,
            a.id,
          );
        } else {
          room.sql.exec(
            `update jobs set question = ?, transcribed = ?, trace = ?, output = ?, thinking = ?, status = ?, error = ?, updated_at = ?,
               result_files = ?, output_rev = output_rev + ?, thinking_rev = thinking_rev + ? where id = ?`,
            transcript ? u.question! : r.question,
            r.transcribed || transcript ? 1 : 0,
            JSON.stringify(trace),
            output,
            thinking,
            status,
            u.error ?? r.error,
            now,
            u.files ? JSON.stringify(u.files) : r.result_files,
            outputReplaced ? 1 : 0,
            thinkingReplaced ? 1 : 0,
            a.id,
          );
        }
        if (r.thread_id) {
          if (u.question !== undefined)
            room.sql.exec("update chat_threads set title = ?, updated_at = ? where id = ? and title = ''", cpLeft(u.question.split("\n")[0], 60), now, r.thread_id);
          if (status === "done" && r.kind === "chat" && u.sessionId === undefined) {
            // A warm, routed or reviewed reply exists only in history. Never resume a stale CLI session.
            room.sql.exec("update chat_threads set agent_session = null where id = ?", r.thread_id);
          }
          if (u.sessionId !== undefined && status === "done") {
            const account = parse<JobOptions>(r.options, {}).account;
            const session = { agent: r.agent, sessionId: u.sessionId, ...(account != null ? { account } : {}) };
            room.sql.exec("update chat_threads set agent_session = ?, updated_at = ? where id = ?", JSON.stringify(session), now, r.thread_id);
          }
        }
        if (finishing) {
          keepChatInputs(room, r);
          room.sql.exec("delete from job_inputs where job_id = ?", a.id);
          dropSupersededReplay(room, r);
        }
      });
      // A heartbeat or a trace changes nothing anyone is looking at.
      if ([u.output, u.append, u.thinking, u.thinkingAppend, u.status, u.question, u.error].some((v) => v !== undefined)) {
        // While it streams, the new text goes with the hint. A finish (result files, times) or a
        // transcribed question is fetched.
        const streaming = r.thread_id && !finishing && u.question === undefined;
        const part = (next: string, prev: string, replaced: boolean, appended?: string) => {
          if (replaced) return { offset: 0, text: next };
          const offset = cpLength(prev);
          // Fast path: pure append without truncation avoids re-scanning next from index 0.
          if (appended !== undefined && next.length === prev.length + appended.length) return { offset, text: appended };
          return { offset, text: offset ? cpSlice(next, offset) : next };
        };
        if (!r.thread_id) jobHint(room, r);
        const revs = room.sql.exec<{ rev: number; output_rev: number; thinking_rev: number }>("select rev, output_rev, thinking_rev from jobs where id = ?", r.id).toArray()[0];
        chatHint(room, r.thread_id, streaming ? {
          jobId: r.id, turn: r.turn!, status, updatedAt: iso(now)!, rev: revs.rev, outputRev: revs.output_rev, thinkingRev: revs.thinking_rev,
          output: part(output, r.output, u.output !== undefined, u.append),
          thinking: part(thinking, r.thinking, u.thinking !== undefined, u.thinkingAppend),
        } : undefined);
      }
      if (finishing) wakeIfThreadWaiting(room, r.thread_id);
      return { ok: true, status };
    },
    /**
     * Stores one part of a declared upload. The part must be in the manifest and exactly its expected
     * length. Once every part is in, the job moves from "uploading" to "queued". A part can be sent
     * again (a retry overwrites it).
     */
    putInput(room: RoomContext, a: { id: string; input: z.infer<typeof jobInputSchema> }): InputResult {
      const { input } = a;
      const job = one(room, a.id);
      if (!job) return { ok: false, status: 404, error: "not found" };
      if (job.status !== "uploading") return { ok: false, status: 409, error: `job is ${job.status}, not uploading`, jobStatus: job.status };
      const uploads = parse<UploadSpec[]>(job.uploads, []);
      const spec = uploads.find((u) => u.path === input.path);
      if (!spec) return { ok: false, status: 400, error: `${input.path} is not one of this job's uploads` };
      if (input.part >= spec.parts) return { ok: false, status: 400, error: `${input.path} has ${spec.parts} part(s)` };
      const want = partLength(spec.size, input.part);
      if (input.data.length !== want) return { ok: false, status: 400, error: `part ${input.part} of ${input.path} must be ${want} characters, got ${input.data.length}` };
      room.sql.exec(
        "insert into job_inputs (job_id, path, part, data) values (?, ?, ?, ?) on conflict (job_id, path, part) do update set data = excluded.data",
        a.id, input.path, input.part, input.data,
      );
      const expected = uploads.reduce((n, u) => n + u.parts, 0);
      const received = room.sql.exec<{ n: number }>("select count(*) as n from job_inputs where job_id = ?", a.id).toArray()[0].n;
      const now = room.now();
      if (received < expected) {
        room.sql.exec("update jobs set updated_at = ? where id = ?", now, a.id);
        return { ok: true, status: "uploading", received, expected };
      }
      room.sql.exec("update jobs set status = 'queued', updated_at = ?, trace = ? where id = ?", now, JSON.stringify({ ...parse(job.trace, {}), "server.queued": now }), a.id);
      wakeBridge(room);
      chatHint(room, job.thread_id);
      return { ok: true, status: "queued", received, expected };
    },
    /** An opted-in running chat can request short notebook excerpts. */
    library(room: RoomContext, a: { id: string; deviceId: string; claimId: string; query: string; fingerprints: string[] }) {
      const pref = subagentPrefs(room).pref as { library?: boolean; enabled?: boolean } | null;
      if (!pref?.library || pref.enabled === false) return null;
      if (!room.sql.exec("select 1 from jobs where id = ? and kind = 'chat' and claimed_by = ? and claim_id = ? and status = 'running'",
        a.id, a.deviceId, a.claimId).toArray().length) return null;
      // Project visible text explicitly. Hidden solutions, audio, ink and image data never leave the room.
      const sources = a.fingerprints.length ? room.sql.exec<{ hash: string; name: string }>(
        `select json_extract(data,'$.fingerprint') as hash, substr(json_extract(data,'$.name'),1,200) as name
         from entities where kind='source' and deleted=0 and json_extract(data,'$.fingerprint') in (${a.fingerprints.map(() => "?").join(",")}) limit 12`,
        ...a.fingerprints).toArray() : [];
      const notebooks = room.sql.exec(`with passages as (
        select e.notebook_id as nb, e.id as page, json_extract(b.value, '$.text') as body
        from entities e, json_each(e.data, '$.blocks') b
        where e.kind = 'section' and e.deleted = 0 and b.type = 'object'
        and json_extract(b.value, '$.type') in ('markdown','callout','prompt','rewrite')
        union all
        select notebook_id, parent_id, json_extract(data, '$.text') from entities where kind = 'textbox' and deleted = 0
      )
      select substr(json_extract(n.data, '$.title'),1,160) as notebook, p.nb as notebookId,
             substr(json_extract(s.data, '$.title'),1,160) as title, page,
             substr(body, max(1, instr(lower(body),lower(?))-160), 500) as excerpt
      from passages p join entities n on n.id=p.nb and n.kind='notebook' and n.deleted=0
      join entities s on s.id=p.page and s.kind='section' and s.notebook_id=p.nb and s.deleted=0
      where instr(lower(body),lower(?)) > 0 and json_extract(s.data,'$.orphaned') is null
      and json_extract(s.data,'$.migrationPending') is null limit 8`, a.query, a.query).toArray();
      return { notebooks, sources };
    },
    getInput(room: RoomContext, a: { id: string; deviceId: string; claimId?: string; path: string; part: number }) {
      const row = room.sql.exec<{ data: string; claim_id: string | null }>(
        `select i.data, j.claim_id from job_inputs i join jobs j on j.id = i.job_id
         where j.id = ? and j.claimed_by = ? and j.status = 'running' and i.path = ? and i.part = ?`,
        a.id, a.deviceId, a.path, a.part,
      ).toArray()[0];
      return row && holdsClaim(row, a.claimId) ? row.data : null;
    },
  },
  routes: [
    {
      method: "GET", path: "/api/jobs/overview", auth: "session",
      async handler(ctx) { return json(await ctx.room("jobs", "overview")); },
    },
    {
      method: "GET", path: "/api/jobs/:id/activity", auth: "session",
      async handler(ctx) {
        const result = await ctx.room("jobs", "courseActivity", { id: ctx.params.id, files: ctx.url.searchParams.get("files") === "1" });
        return result ? json(result) : error(404, "Course job not found.");
      },
    },
    {
      method: "GET", path: "/api/jobs/course-requests", auth: "session",
      async handler(ctx) {
        const target = courseTarget.safeParse(ctx.url.searchParams.get("target"));
        if (!target.success) return error(400, "Choose a desktop.");
        return json(await ctx.room("jobs", "courseRequests", { target: target.data, selection: ctx.url.searchParams.get("selection") === "1" }));
      },
    },
    {
      method: "POST", path: "/api/jobs/course-requests", auth: "session",
      async handler(ctx) {
        const parsed = courseRequest.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "Invalid course request.");
        const result = await ctx.room<ReturnType<typeof requestCourse>>("jobs", "requestCourse", parsed.data);
        return result.error ? error(409, result.error) : json(result, 201);
      },
    },
    {
      method: "POST", path: "/api/jobs/:id/prepare", auth: "session",
      async handler(ctx) {
        const parsed = prepareCourse.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, "Invalid course inputs. Check the files and settings.");
        const result = await ctx.room("jobs", "supplyCourse", { ...parsed.data, id: ctx.params.id });
        return result ? json(result) : error(409, "This request is no longer waiting.");
      },
    },
    {
      method: "GET", path: "/api/jobs", auth: "session",
      async handler(ctx) {
        const sectionId = ctx.url.searchParams.get("sectionId") || undefined;
        const notebookId = ctx.url.searchParams.get("notebookId") || undefined;
        if (!sectionId && !notebookId) return error(400, "sectionId or notebookId required");
        return json(await ctx.room("jobs", "list", { sectionId, notebookId }));
      },
    },
    {
      method: "POST", path: "/api/jobs", auth: "session",
      async handler(ctx) {
        const parsed = newJobSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        return json({ job: await ctx.room("jobs", "create", parsed.data) }, 201);
      },
    },
    {
      method: "GET", path: "/api/jobs/:id", auth: "session",
      async handler(ctx) {
        const job = await ctx.room("jobs", "get", { id: ctx.params.id });
        return job ? json({ job }) : error(404, "not found");
      },
    },
    {
      method: "POST", path: "/api/jobs/:id/cancel", auth: "session",
      async handler(ctx) {
        const job = await ctx.room("jobs", "cancel", { id: ctx.params.id });
        return job ? json({ job }) : error(409, "job is not queued or running");
      },
    },
    {
      method: "GET", path: "/api/jobs/:id/workspace", auth: "session",
      async handler(ctx) {
        const since = Number(ctx.url.searchParams.get("since"));
        const r = await ctx.room("jobs", "workspace", { id: ctx.params.id, key: ctx.url.searchParams.get("key") || undefined, since: Number.isSafeInteger(since) ? since : 0 });
        return r ? json(r) : error(404, "No pipeline run");
      },
    },
    {
      // Pictures of a course run's pages, by name (src/lib/run-pictures.ts).
      method: "GET", path: "/api/jobs/:id/pictures", auth: "session",
      async handler(ctx) {
        const ids = z.array(pictureId).min(1).max(100).safeParse((ctx.url.searchParams.get("ids") ?? "").split(","));
        if (!ids.success) return error(400, "Invalid picture names");
        return json(await ctx.room("jobs", "pictures", { id: ctx.params.id, ids: ids.data }));
      },
    },
    {
      method: "POST", path: "/api/jobs/:id/workspace", auth: "session",
      async handler(ctx) {
        const body = z.object({
          weekChange: z.object({ week: z.number().int().positive(), skip: z.boolean() }).strict(),
          routing: runRouting.nullable(), retryToken: z.string().uuid(), retryFailed: z.boolean(),
          paused: z.boolean(), maxCalls: z.number().int().min(0).max(10000), maxTokens: z.number().int().min(0).max(1000000000), priority: z.number().int().nullable(), skip: z.array(z.number().int()).max(500), instructions: z.string().max(4000), reviews: z.record(z.string().max(240), z.enum(["approve", "hold", "reject"])) }).partial().strict().safeParse(await ctx.req.json().catch(() => null));
        if (!body.success) return error(400, "Invalid pipeline controls");
        const r = await ctx.room("jobs", "workspace", { id: ctx.params.id, key: "control", data: JSON.stringify(body.data) });
        return r ? json(r) : error(409, "This run can no longer be changed");
      },
    },
    {
      // A course run's AI steps changed since a cursor (src/lib/run-steps.ts).
      method: "GET", path: "/api/jobs/:id/steps", auth: "session",
      async handler(ctx) {
        const since = Number(ctx.url.searchParams.get("since") ?? 0);
        const r = await ctx.room<{ steps: Subtask[]; at: number } | null>("jobs", "steps", { id: ctx.params.id, since: Number.isFinite(since) && since > 0 ? Math.floor(since) : 0 });
        return r ? json(r) : error(404, "not found");
      },
    },
    {
      // Stops one of a turn's sub-agents (bridge/harness.ts); the rest go on.
      method: "POST", path: "/api/jobs/:id/subtasks/:sub/cancel", auth: "session",
      async handler(ctx) {
        const r = await ctx.room<{ ok: boolean } | null>("jobs", "cancelSubtask", { id: ctx.params.id, sub: ctx.params.sub });
        if (!r) return error(404, "no such sub-agent");
        return r.ok ? json({ ok: true }) : error(409, "the sub-agent already finished");
      },
    },
    {
      // One base64 part of a declared upload (chat attachments, AI import lecture files).
      method: "PUT", path: "/api/jobs/:id/inputs", auth: "session",
      async handler(ctx) {
        const parsed = jobInputSchema.safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
        const r = await ctx.room<InputResult>("jobs", "putInput", { id: ctx.params.id, input: parsed.data });
        if (!r.ok) return json({ error: r.error, ...(r.jobStatus ? { jobStatus: r.jobStatus } : {}) }, r.status);
        return json({ status: r.status, received: r.received, expected: r.expected });
      },
    },
    {
      // The sending device's own stamps, kept with the turn so a latency report has them anywhere.
      method: "POST", path: "/api/jobs/:id/trace", auth: "session",
      async handler(ctx) {
        const parsed = z.object({ trace: traceSchema("client") }).safeParse(await ctx.req.json().catch(() => null));
        if (!parsed.success) return error(400, parsed.error.issues.map((i) => i.message).join("; "));
        return (await ctx.room<boolean>("jobs", "addTrace", { id: ctx.params.id, trace: parsed.data.trace })) ? json({ ok: true }) : error(404, "not found");
      },
    },
  ],
};
