// Latency trace of a chat turn, from the key press to the reply on screen. Each machine stamps
// what it saw with its own clock (epoch ms): the device ("client."), padSync's server and database
// ("server."), and the Mac bridge ("bridge."). Device and bridge clocks are shifted onto the
// server's with offsets measured from round trips, so stages that cross machines line up.
//
// The device's stamps from before the turn exists travel with the turn; the ones after (response,
// first words seen, reply seen) are kept in this browser and sent to the turn's trace as they happen,
// so a report has them on any device.
//
// A spoken dialogue turn (chat/useDialogue.ts) goes further, to the AI's voice: when you stopped
// talking, the first whole sentence, the Mac's voice for it (its wait and synthesis, from the
// speak endpoint's Server-Timing) and when it began to play. See voicePipeline.

import type { ThreadSummary, Turn } from "./chat-types";

export type Trace = Record<string, number>;

/** Server time minus device time, from the round trip with the smallest delay. */
let clock: { offset: number; rtt: number; at: number } | null = null;

/** Called around a request whose response carries the server's time. */
export function noteServerTime(serverNow: string | number, sentAt: number, receivedAt: number) {
  const server = typeof serverNow === "number" ? serverNow : Date.parse(serverNow);
  const rtt = receivedAt - sentAt;
  if (!Number.isFinite(server) || rtt < 0) return;
  // A sample from the last minute with a shorter round trip is the better estimate.
  if (clock && clock.rtt <= rtt && receivedAt - clock.at < 60_000) return;
  clock = { offset: server - (sentAt + receivedAt) / 2, rtt, at: receivedAt };
}

export const clientClock = () => clock;

const KEY = "padsync.chat.trace.";
const local = new Map<string, Trace>();

/** This browser's own stamps for a turn (see the header). */
export function localMarks(jobId: string): Trace {
  let marks = local.get(jobId);
  // Read again while empty: the tab that sent the turn may have stamped it since this one looked.
  if (!marks || !Object.keys(marks).length) {
    try {
      marks = JSON.parse(localStorage.getItem(KEY + jobId) ?? "{}") as Trace;
    } catch {
      marks = {};
    }
    local.set(jobId, marks);
  }
  return marks;
}

/** Stamps `key` once (the first time is the one that counts); true when this call did. */
export function markLocal(jobId: string, key: string, at = Date.now()): boolean {
  const marks = localMarks(jobId);
  if (marks[key] !== undefined) return false;
  marks[key] = at;
  try {
    localStorage.setItem(KEY + jobId, JSON.stringify(marks));
  } catch {
    // Storage full or blocked: the trace still works until reload.
  }
  return true;
}

export interface Stage {
  label: string;
  /** Milliseconds from the start of the turn, on the server's clock. */
  start: number;
  ms: number;
  /** Crosses the network (includes polling delays where noted in the label). */
  network: boolean;
  /** On the way to what the turn waits for (the AI's voice when spoken, else the finished reply). */
  onPath: boolean;
  /** "beside": runs alongside that way; "after": once the turn has what it waited for (speaking it). */
  note?: "beside" | "after";
}

/**
 * Where a stage sits: "path" on every turn's way; "reply" on a typed turn's way but beside a
 * spoken one's (its voice starts with the first sentence, not the finished reply); "voice" on a
 * spoken turn's way only; "beside" alongside the way; "after" once the turn has what it waited for.
 */
type StageKind = "path" | "reply" | "voice" | "beside" | "after";

/**
 * How a voice turn's agent met its words (bridge/padsync-bridge.ts handleJob): "early", started
 * while they were transcribed and handed them after; "overlap", started once they were, the
 * transcript going to padSync beside it; "sequential", the transcript sent first (older bridges,
 * and turns without a voice message).
 */
export type AgentOrder = "early" | "overlap" | "sequential";

export function agentOrder(at: Trace): AgentOrder {
  const spawn = at["bridge.agent_spawn"];
  if (spawn === undefined) return "sequential";
  if (at["bridge.prompt_sent"] !== undefined && at["bridge.transcribed"] !== undefined && spawn < at["bridge.transcribed"]) return "early";
  if (at["bridge.transcript_sent"] !== undefined && spawn < at["bridge.transcript_sent"]) return "overlap";
  return "sequential";
}

const ALL: AgentOrder[] = ["early", "overlap", "sequential"];

/** label, from, to (first present mark of each list wins), crosses the network, where it sits, for which orders. */
const STAGES: [string, string[], string[], boolean, StageKind, AgentOrder[]?][] = [
  ["Finish the recording (dialogue: the quiet that ends it)", ["client.speech_end", "client.pressed"], ["client.recorded"], false, "path"],
  ["Prepare on this device (context, attachments)", ["client.recorded", "client.pressed"], ["client.sent"], false, "path"],
  ["Request to padSync", ["client.sent"], ["server.received"], true, "path"],
  ["Server saves the turn", ["server.received"], ["server.created"], false, "path"],
  ["Response back to the device", ["server.created"], ["client.response"], true, "beside"],
  ["Upload attachments", ["client.response"], ["server.queued"], true, "path"],
  ["Wait for the Mac to ask for it (realtime wake, else its poll)", ["server.queued", "server.created"], ["server.claimed"], true, "path"],
  ["Job reaches the Mac", ["server.claimed"], ["bridge.claimed"], true, "path"],
  ["Fetch attachments", ["bridge.claimed"], ["bridge.inputs_fetched"], true, "path"],
  ["Transcribe the voice message", ["bridge.transcribe_start"], ["bridge.transcribed"], false, "path"],
  ["Send the transcript", ["bridge.transcribed"], ["bridge.transcript_sent"], true, "path", ["sequential"]],
  ["Send the transcript (beside the agent)", ["bridge.transcribed"], ["bridge.transcript_sent"], true, "beside", ["early", "overlap"]],
  ["Prepare the job folder", ["bridge.transcript_sent", "bridge.inputs_fetched", "bridge.claimed"], ["bridge.agent_spawn"], false, "path", ["sequential"]],
  ["Prepare the job folder", ["bridge.transcribed"], ["bridge.agent_spawn"], false, "path", ["overlap"]],
  ["Prepare the job folder (beside the transcription)", ["bridge.inputs_fetched", "bridge.claimed"], ["bridge.agent_spawn"], false, "beside", ["early"]],
  ["Agent starts up", ["bridge.agent_spawn"], ["bridge.agent_first_event"], false, "path", ["overlap", "sequential"]],
  ["Agent starts up (beside the transcription)", ["bridge.agent_spawn"], ["bridge.prompt_sent"], false, "beside", ["early"]],
  ["Agent takes its prompt (started already)", ["bridge.transcribed"], ["bridge.agent_first_event"], false, "path", ["early"]],
  ["Agent thinks (to its first words)", ["bridge.agent_first_event", "bridge.agent_spawn"], ["bridge.first_text"], false, "path"],
  ["Agent writes the reply", ["bridge.first_text"], ["bridge.agent_exit"], false, "reply"],
  ["Collect returned files", ["bridge.agent_exit"], ["bridge.final_sent"], false, "reply"],
  ["Final update to padSync", ["bridge.final_sent"], ["server.finished"], true, "reply"],
  ["Device sees the finished reply", ["server.finished"], ["client.done_seen"], true, "reply"],
  ["First sentence to say reaches the device (from the model's first words)", ["bridge.first_text"], ["client.tts_first_sentence"], true, "voice"],
  ["Mac's voice for it (wait, synthesis, transfer)", ["client.tts_requested"], ["client.tts_fetched"], true, "voice"],
  ["Decode and start playing", ["client.tts_fetched"], ["client.audio_start"], false, "voice"],
  ["Speak the reply", ["client.audio_start"], ["client.audio_end"], false, "after"],
];

/** Durations and counts, not times. */
const isOffset = (k: string) => k.endsWith("clock_offset") || k.endsWith("_rtt") || k.endsWith("_ms") || k.endsWith("updates") || k.endsWith("_count");

/**
 * Narrows a clock offset (server minus machine) so nothing arrives before it was sent: each
 * `before` pair is [the machine's stamp, the server stamp it led to], each `after` pair [a server
 * stamp, the machine's stamp that followed it]. One round trip only pins the offset to half its
 * length (a 240 ms claim leaves ±120 ms, enough to make a stage negative); the turn's own messages
 * pin it far closer. Stamps that contradict each other (a clock stepped mid-turn) leave it alone.
 */
export function causalOffset(offset: number, d: Trace, before: [string, string][], after: [string, string][]) {
  let lo = -Infinity;
  let hi = Infinity;
  for (const [mine, server] of before) if (d[mine] !== undefined && d[server] !== undefined) hi = Math.min(hi, d[server] - d[mine]);
  for (const [server, mine] of after) if (d[mine] !== undefined && d[server] !== undefined) lo = Math.max(lo, d[server] - d[mine]);
  return lo > hi ? offset : Math.min(hi, Math.max(lo, offset));
}

const BRIDGE_BEFORE: [string, string][] = [["bridge.claim_sent", "server.claimed"], ["bridge.first_text", "server.first_output"], ["bridge.final_sent", "server.finished"]];
const BRIDGE_AFTER: [string, string][] = [["server.claimed", "bridge.claimed"], ["server.created", "bridge.claimed"]];
const CLIENT_BEFORE: [string, string][] = [["client.sent", "server.received"]];
const CLIENT_AFTER: [string, string][] = [["server.created", "client.response"], ["server.first_output", "client.first_output_seen"], ["server.finished", "client.done_seen"]];

/** Every stamp on the server's clock. */
export function alignedMarks(trace: Trace, mine: Trace, fallbackClientOffset = 0): Trace {
  const d = { ...trace, ...mine };
  const clientOffset = causalOffset(trace["client.clock_offset"] ?? fallbackClientOffset, d, CLIENT_BEFORE, CLIENT_AFTER);
  const bridgeOffset = causalOffset(trace["bridge.clock_offset"] ?? 0, d, BRIDGE_BEFORE, BRIDGE_AFTER);
  const out: Trace = {};
  for (const [k, v] of Object.entries(d)) {
    if (isOffset(k) || typeof v !== "number") continue;
    out[k] = k.startsWith("client.") ? v + clientOffset : k.startsWith("bridge.") ? v + bridgeOffset : v;
  }
  return out;
}

export function timeline(trace: Trace, mine: Trace, fallbackClientOffset = 0) {
  const at = alignedMarks(trace, mine, fallbackClientOffset);
  const first = (keys: string[]) => keys.map((k) => at[k]).find((v) => v !== undefined);
  const t0 = at["client.pressed"] ?? at["server.received"] ?? at["server.created"] ?? Math.min(...Object.values(at));
  const spoken = at["client.audio_start"] !== undefined;
  const order = agentOrder(at);
  const stages: Stage[] = [];
  for (const [label, from, to, network, kind, orders = ALL] of STAGES) {
    if (!orders.includes(order)) continue;
    const a = first(from);
    const b = first(to);
    if (a === undefined || b === undefined) continue;
    const onPath = kind === "path" || (kind === "reply" && !spoken) || (kind === "voice" && spoken);
    const note = kind === "after" ? "after" : onPath ? undefined : "beside";
    stages.push({ label, start: a - t0, ms: b - a, network, onPath, ...(note ? { note } : {}) });
  }
  const since = (k: string) => (at[k] === undefined ? undefined : at[k] - t0);
  const firstAudio = since("client.audio_start");
  const total = since("client.done_seen") ?? since("server.finished");
  const cue = since("client.cue_start");
  return {
    stages,
    firstWords: since("client.first_output_seen"),
    /** Dialogue: the AI's voice began. */
    firstAudio,
    /** Dialogue: something was said, a cue ("Let me search the web") or the reply. */
    firstSound: cue !== undefined && (firstAudio === undefined || cue < firstAudio) ? cue : firstAudio,
    total,
    /** What the turn waited for: the AI's voice when spoken, else the finished reply. */
    wait: firstAudio ?? total,
  };
}

export type VoiceGroup = "you" | "device" | "network" | "stt" | "llm" | "tts";
export interface VoiceStep {
  label: string;
  /** A word or two for the turn's one-line summary. */
  short: string;
  group: VoiceGroup;
  ms: number;
}

/**
 * A spoken dialogue turn, from when you stopped talking to the AI's voice, cut into steps that
 * follow each other (so they add up to `total`): the quiet that ends your turn, getting to the Mac,
 * speech to text, the model to its first whole sentence, and the voice for that sentence. Null for
 * a turn without the stamps (typed, an older bridge, or not spoken on this Mac's speaker).
 */
export function voicePipeline(trace: Trace, mine: Trace, fallbackClientOffset = 0) {
  const at = alignedMarks(trace, mine, fallbackClientOffset);
  const d = { ...trace, ...mine };
  const t0 = at["client.speech_end"];
  const end = at["client.audio_start"];
  if (t0 === undefined || end === undefined) return null;
  const steps: VoiceStep[] = [];
  const step = (label: string, short: string, group: VoiceGroup, ms: number) => steps.push({ label, short, group, ms });
  const span = (label: string, short: string, group: VoiceGroup, a?: number, b?: number) => {
    if (a !== undefined && b !== undefined) step(label, short, group, b - a);
  };
  const sttWait = d["bridge.stt_wait_ms"];
  const ttsWait = d["client.tts_wait_ms"];
  const ttsSynth = d["client.tts_synth_ms"];
  span("Quiet that ends your turn (silence detection)", "silence", "you", t0, at["client.recorded"]);
  if (at["client.sent"] !== undefined) {
    span("Prepare on the device (context, voice file)", "prepare", "device", at["client.recorded"], at["client.sent"]);
    span("Up to padSync and picked up by the Mac", "to the Mac", "network", at["client.sent"], at["bridge.transcribe_start"]);
  } else span("To the Mac (prepare, upload, queue, claim)", "to the Mac", "network", at["client.recorded"], at["bridge.transcribe_start"]);
  if (sttWait !== undefined) step("Speech to text: waiting for the speech worker", "speech worker wait", "stt", sttWait);
  span(sttWait !== undefined ? "Speech to text: Whisper" : "Speech to text", "Whisper", "stt", (at["bridge.transcribe_start"] ?? 0) + (sttWait ?? 0), at["bridge.transcribed"]);
  // Newer bridges send the transcript beside the agent, which may have started already.
  const order = agentOrder(at);
  if (order === "sequential") span("Transcript to padSync", "transcript", "network", at["bridge.transcribed"], at["bridge.transcript_sent"]);
  const modelFrom = order === "sequential" ? (at["bridge.transcript_sent"] ?? at["bridge.transcribed"]) : at["bridge.transcribed"];
  if (at["bridge.agent_first_event"] !== undefined) {
    if (order === "early") span("Model: takes its prompt (its CLI started during the transcription)", "prompt", "llm", modelFrom, at["bridge.agent_first_event"]);
    else span("Model: its CLI starts", "CLI start", "llm", modelFrom, at["bridge.agent_first_event"]);
    span("Model: thinks, to its first words", "thinking", "llm", at["bridge.agent_first_event"], at["bridge.first_text"]);
  } else span("Model starts and thinks (to its first words)", "model", "llm", modelFrom, at["bridge.first_text"]);
  span("Model finishes the first sentence; it reaches the device", "first sentence", "llm", at["bridge.first_text"], at["client.tts_first_sentence"]);
  // Made ahead on the Mac as the model wrote it (bridge/speech.ts prepare): only the rest of it is waited for.
  const early = d["client.tts_early_count"] === 1;
  if (ttsWait !== undefined) step(early ? "Voice: made ahead, waiting for the rest of it" : "Voice: waiting for the speech worker", "voice wait", "tts", ttsWait);
  if (ttsSynth !== undefined && !early) step("Voice: Kokoro makes the first sentence", "Kokoro", "tts", ttsSynth);
  const fetched = at["client.tts_fetched"];
  if (fetched !== undefined && at["client.tts_first_sentence"] !== undefined)
    step("Voice: request and transfer", "voice transfer", "network", fetched - at["client.tts_first_sentence"] - (ttsWait ?? 0) - (ttsSynth ?? 0));
  span("Voice: decode and start playing", "play", "tts", fetched, end);
  return {
    steps,
    total: end - t0,
    /** Silence between sentences once speaking: the reply hadn't got there yet, or its voice wasn't ready. */
    llmStall: d["client.llm_stall_ms"],
    ttsStall: d["client.tts_stall_ms"],
    sentences: d["client.sentences_count"],
    early,
    /** A cue was said before the reply ("Hmm, let me think"): how long after you stopped talking. */
    cue: at["client.cue_start"] !== undefined && at["client.cue_start"] < end ? at["client.cue_start"] - t0 : undefined,
    spoken: at["client.audio_end"] === undefined ? undefined : at["client.audio_end"] - end,
  };
}

export function formatMs(ms: number) {
  if (Math.abs(ms) < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const VOICE = /^voice-message\./;
/** The effort a dialogue turn runs at, whatever the chat's (bridge/lib.ts cleanOptions). */
const DIALOGUE_EFFORT = "low";

/**
 * Every turn's trace as Markdown, to paste into a conversation about speeding replies up: the
 * setup, a per-stage summary across turns, each turn's stages, then the raw stamps.
 */
export function latencyReport(
  thread: Pick<ThreadSummary, "id" | "title">,
  turns: Turn[],
  env: { device: string; pollMs: { active: number; idle: number }; bridgePollMs: number; realtime?: boolean; now?: Date },
) {
  const offset = clientClock()?.offset ?? 0;
  const rows = turns.map((t) => ({
    t,
    mine: localMarks(t.jobId),
    ...timeline(t.trace ?? {}, localMarks(t.jobId), offset),
    voice: voicePipeline(t.trace ?? {}, localMarks(t.jobId), offset),
  }));
  const traced = rows.filter((r) => r.stages.length);
  const lines: string[] = [
    `# padSync chat latency report`,
    ``,
    `- Chat: "${thread.title || "Untitled"}" (${thread.id}), ${turns.length} turns, ${traced.length} with timings`,
    `- Generated: ${(env.now ?? new Date()).toISOString()} on ${env.device}`,
    `- Device polls the thread every ${env.pollMs.active} ms while a reply is running (${env.pollMs.idle} ms otherwise); the bridge polls for jobs every ${env.bridgePollMs} ms when idle${env.realtime ? "; realtime push is connected, so changes reach the device as they happen and polling is a backup" : ""}`,
    `- Times are on the server's clock; device and bridge clocks are aligned from round trips, then narrowed so no message arrives before it was sent`,
  ];
  // The summary is of finished turns: a cancelled or failed one has no first words and stops early.
  const finished = traced.filter((r) => r.t.status === "done");
  if (finished.length) {
    const byStage = new Map<string, Stage[]>();
    for (const r of finished) for (const s of r.stages) byStage.set(s.label, [...(byStage.get(s.label) ?? []), s]);
    const stat = (xs: (number | undefined)[], what: string) => {
      const v = xs.filter((x): x is number => x !== undefined);
      if (v.length) lines.push(`- ${what}: median ${formatMs(median(v))}, max ${formatMs(Math.max(...v))}`);
    };
    const waited = finished.map((r) => r.wait).filter((v): v is number => v !== undefined).reduce((a, b) => a + b, 0);
    lines.push(``, `## Summary across turns`, ``);
    if (finished.length < traced.length) lines.push(`- ${finished.length} finished turns (${traced.length - finished.length} cancelled or failed left out)`);
    stat(finished.map((r) => r.firstWords), "First words on screen");
    stat(finished.map((r) => r.firstSound), "Something is said (a cue like \"let me think\", or the reply)");
    stat(finished.map((r) => r.firstAudio), "The AI's voice starts with the reply");
    stat(finished.map((r) => r.total), "Reply complete on screen");
    lines.push(
      `- Share: of the time each turn waited (for the AI's voice when spoken, else the finished reply). "beside" stages run alongside that wait, "after" ones once it is over`,
      ``,
      `| Stage | Turns | Median | Max | Share of the wait |`,
      `|---|---|---|---|---|`,
    );
    for (const [label, ss] of byStage) {
      const xs = ss.map((s) => s.ms);
      const on = ss.filter((s) => s.onPath);
      const share = on.length && waited ? `${Math.round((on.reduce((a, s) => a + s.ms, 0) / waited) * 100)}%` : (ss.find((s) => s.note)?.note ?? "–");
      lines.push(`| ${label} | ${xs.length} | ${formatMs(median(xs))} | ${formatMs(Math.max(...xs))} | ${share} |`);
    }
  }
  const spoken = rows.flatMap((r) => (r.voice ? [r.voice] : []));
  if (spoken.length) {
    const byStep = new Map<string, { group: VoiceGroup; xs: number[] }>();
    for (const v of spoken) for (const s of v.steps) {
      const e = byStep.get(s.label) ?? { group: s.group, xs: [] };
      e.xs.push(s.ms);
      byStep.set(s.label, e);
    }
    const totals = spoken.map((v) => v.total);
    const all = totals.reduce((a, b) => a + b, 0);
    const stalls = (k: "llmStall" | "ttsStall") => spoken.map((v) => v[k]).filter((x): x is number => x !== undefined);
    lines.push(
      ``,
      `## Spoken dialogue: from when you stop talking to the AI's voice`,
      ``,
      `- ${spoken.length} spoken turns; the AI's voice starts after: median ${formatMs(median(totals))}, max ${formatMs(Math.max(...totals))}`,
    );
    const cued = spoken.map((v) => v.cue).filter((x): x is number => x !== undefined);
    if (cued.length) lines.push(`- ${cued.length} of them said a cue first ("let me think", "let me search"), after: median ${formatMs(median(cued))}`);
    const llm = stalls("llmStall");
    const tts = stalls("ttsStall");
    if (llm.length || tts.length)
      lines.push(`- Silence between sentences once speaking, per turn: waiting for the reply median ${llm.length ? formatMs(median(llm)) : "–"}, waiting for its voice median ${tts.length ? formatMs(median(tts)) : "–"}`);
    lines.push(``, `| Step | Part | Turns | Median | Max | Share |`, `|---|---|---|---|---|---|`);
    for (const [label, { group, xs }] of byStep) {
      const sum = xs.reduce((a, b) => a + b, 0);
      lines.push(`| ${label} | ${group} | ${xs.length} | ${formatMs(median(xs))} | ${formatMs(Math.max(...xs))} | ${all ? `${Math.round((sum / all) * 100)}%` : "–"} |`);
    }
  }
  for (const r of rows) {
    const { t } = r;
    const tr = t.trace ?? {};
    const tools = [t.options.webSearch && "web search", t.options.allowEdits && "edits", t.options.allowCode && "code"].filter(Boolean).join(", ");
    const voice = t.attachments.find((a) => VOICE.test(a.path));
    const files = t.attachments.filter((a) => !VOICE.test(a.path));
    lines.push(
      ``,
      `## Turn ${t.turn}: ${t.status}`,
      ``,
      `- ${t.agent}${t.options.model ? ` · ${t.options.model}` : " · default model"}${t.options.dialogue ? ` · effort ${DIALOGUE_EFFORT} (dialogue)` : t.options.effort ? ` · effort ${t.options.effort}` : ""}${tools ? ` · ${tools}` : ""}${t.options.account ? ` · account ${t.options.account}` : ""}`,
      `- Question ${t.question.length} chars${voice ? ` (voice message, ${Math.round(voice.size * 0.75 / 1000)} KB${tr["client.recording_ms"] ? `, ${formatMs(tr["client.recording_ms"])} recorded` : ""})` : ""}; reply ${t.output.length} chars; ${files.length} attachments${files.length ? ` (${Math.round(files.reduce((n, a) => n + a.size * 0.75, 0) / 1000)} KB)` : ""}; context ${t.context ? `${t.context.scope}, ~${t.context.tokens.toLocaleString()} tokens` : "none"}${t.resultFiles.length ? `; returned ${t.resultFiles.length} files` : ""}`,
    );
    if (t.error) lines.push(`- Error: ${t.error.slice(0, 300)}`);
    if (!r.stages.length) {
      lines.push(`- No timings (sent before tracing, or by an older server/bridge)`);
      continue;
    }
    const clocks = [
      tr["client.clock_rtt"] !== undefined && `device ±${formatMs(tr["client.clock_rtt"] / 2)}`,
      tr["bridge.claim_rtt"] !== undefined && `bridge ±${formatMs(tr["bridge.claim_rtt"] / 2)}`,
      tr["bridge.updates"] && `${tr["bridge.updates"]} bridge updates, ${formatMs(tr["bridge.update_ms"] / tr["bridge.updates"])} each`,
    ].filter(Boolean);
    if (r.voice) {
      const v = r.voice;
      lines.push(
        `- Spoken: ${v.cue !== undefined ? `a cue after ${formatMs(v.cue)}, ` : ""}the AI's voice started ${formatMs(v.total)} after you stopped talking (${v.steps.map((s) => `${s.short} ${formatMs(s.ms)}`).join(", ")})` +
          (v.spoken !== undefined ? `; spoke ${v.sentences ?? "?"} sentences in ${formatMs(v.spoken)}` : "") +
          (v.llmStall !== undefined ? `, silent ${formatMs(v.llmStall)} waiting for the reply and ${formatMs(v.ttsStall ?? 0)} for its voice` : ""),
      );
    }
    lines.push(
      `- First words ${r.firstWords === undefined ? "–" : formatMs(r.firstWords)}; complete ${r.total === undefined ? "–" : formatMs(r.total)}${clocks.length ? `; ${clocks.join(", ")}` : ""}`,
      ``,
      `| Stage | Starts at | Took | |`,
      `|---|---|---|---|`,
      ...r.stages.map((s) => `| ${s.label} | +${formatMs(s.start)} | ${formatMs(s.ms)} | ${s.network ? "network" : "work"}${s.note ? `, ${s.note}` : ""} |`),
    );
  }
  lines.push(
    ``,
    `## Raw stamps (epoch ms; "device" = this browser's own)`,
    ``,
    "```json",
    JSON.stringify(rows.map((r) => ({ turn: r.t.turn, jobId: r.t.jobId, status: r.t.status, trace: r.t.trace ?? {}, device: r.mine })), null, 1),
    "```",
  );
  return lines.join("\n");
}
