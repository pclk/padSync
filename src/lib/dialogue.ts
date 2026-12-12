import { db, deviceId } from "./db";
import { putEntities } from "./store";
import { sendRoomFrame, type RoomFrame } from "./sync-socket";
import type { DeviceKind, Entity } from "./types";

// Dialogue mode: a spoken conversation with the AI about the section you're on, while you keep
// writing. Any device can be a microphone and any device a speaker; by default the Mac does both
// (you draw on the iPad and talk to the Mac). One device turns it on (the iPad's mic circle, or the
// Mac's chat), and every device sees it through synced presence rows (like chat-handoff.ts):
// - `dialogue-on-<notebook>`: whether dialogue mode is on for the notebook (whoever last toggled).
// - `dialogue-status-<device>`: what that device is doing (listening, thinking, speaking) and the
//   caption it is speaking, so the other devices can show subtitles and the circle's state. The
//   same status also goes straight to the other devices as a room frame ({t: "dialogue"}), since
//   the row takes a sync to get there; the row is for a device that looks later.
// The device whose mic is on runs the conversation (chat/useDialogue.ts): its chat sends each
// thing you say as a voice message, which the Mac bridge transcribes, and speaks the reply.

export const DIALOGUE_ON_PREFIX = "dialogue-on-";
export const DIALOGUE_STATUS_PREFIX = "dialogue-status-";

/** listening: waiting for you; hearing: you're talking; thinking: waiting for the reply. */
export type DialoguePhase = "off" | "listening" | "hearing" | "thinking" | "speaking";

export interface DialogueControlData {
  deviceKind: "dialogue";
  on: boolean;
  /** The device that last turned it on or off. */
  by: string;
  at: number;
  /** When someone last cut the AI off mid-reply: the speaking device stops and listens again. */
  interrupt?: number;
}

/** When a caption is said: its voice starts at `startAt` (the sync room's clock, serverNow) and lasts `durationMs`. */
export interface CaptionVoice {
  startAt: number;
  durationMs: number;
}

export interface DialogueStatusData {
  deviceKind: "dialogue";
  device: string;
  phase: DialoguePhase;
  /** What is being said now: the reply's sentence, or what you said ("You: …"). */
  caption: string;
  at: number;
  /** The caption's voice, for karaoke subtitles (each word lights up as it is said). */
  voice?: CaptionVoice;
  /** Its voice is still on the way: the words show unlit until `voice` says when they are said. */
  pending?: boolean;
}

export type DialogueControl = Entity<"presence", DialogueControlData>;
export type DialogueStatus = Entity<"presence", DialogueStatusData>;

export async function setDialogueOn(notebookId: string, on: boolean, interrupt?: number) {
  const id = DIALOGUE_ON_PREFIX + notebookId;
  const prev = await db.entities.get(id);
  const data: DialogueControlData = { deviceKind: "dialogue", on, by: deviceId(), at: Date.now(), ...(interrupt ? { interrupt } : {}) };
  await putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

export const DIALOGUE_FRAME = "dialogue";

let lastStatus = "";
/**
 * Publishes this device's dialogue state, to the other devices at once (a room frame) and in its
 * synced row; repeats of the same state are skipped. `voice`: the caption's timing, or "pending"
 * while its voice is on the way.
 */
export async function publishDialogueStatus(notebookId: string, phase: DialoguePhase, caption = "", voice?: CaptionVoice | "pending" | null) {
  const key = JSON.stringify([notebookId, phase, caption, voice ?? null]);
  if (key === lastStatus) return;
  lastStatus = key;
  const id = DIALOGUE_STATUS_PREFIX + deviceId();
  const data: DialogueStatusData = {
    deviceKind: "dialogue", device: deviceId(), phase, caption: caption.slice(0, 2000), at: Date.now(),
    ...(voice === "pending" ? { pending: true } : voice ? { voice } : {}),
  };
  sendRoomFrame({ t: DIALOGUE_FRAME, notebookId, ...data });
  const prev = await db.entities.get(id);
  await putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

/** A dialogue status that came as a room frame for this notebook, or null. */
export function dialogueFrame(f: RoomFrame, notebookId: string): DialogueStatusData | null {
  if (f.t !== DIALOGUE_FRAME || f.notebookId !== notebookId || typeof f.phase !== "string" || typeof f.caption !== "string" || typeof f.at !== "number") return null;
  const data = { ...f } as Partial<RoomFrame>;
  delete data.t;
  delete data.notebookId;
  return data as unknown as DialogueStatusData;
}

/**
 * The status to show: the freshest of the synced rows' (latestDialogueStatus) and the last frame
 * (which gets here first, the row catching up with it a sync later). A device that went "off" shows none.
 */
export function freshestDialogueStatus(row: DialogueStatusData | null, frame: DialogueStatusData | null, now = Date.now()): DialogueStatusData | null {
  if (!frame || now - frame.at >= STATUS_STALE_MS || (row && row.at >= frame.at)) return row;
  return frame.phase === "off" ? (row && row.device !== frame.device ? row : null) : frame;
}

/**
 * When each word of a caption is said, as a fraction of its voice (0 to 1): the voice gives no
 * word times, so by length, with the pauses a comma or a full stop makes. The iPad's subtitles
 * (NotebookViewController.swift DialogueSubtitleView) do the same.
 */
export function wordStarts(text: string): { word: string; at: number }[] {
  const words = text.split(/\s+/).filter(Boolean);
  const weight = (w: string) => w.replace(/[^\p{L}\p{N}]/gu, "").length + 2 + (/[.!?]["')\]]*$/.test(w) ? 7 : /[,;:\u2014\u2013]["')\]]*$/.test(w) ? 4 : 0);
  const total = words.reduce((n, w) => n + weight(w), 0) || 1;
  let sum = 0;
  return words.map((word) => {
    const at = sum / total;
    sum += weight(word);
    return { word, at };
  });
}

/** How far through its voice a caption is now (0 to 1); `now` on the sync room's clock. */
export const captionProgress = (voice: CaptionVoice, now: number) => Math.min(1, Math.max(0, (now - voice.startAt) / Math.max(1, voice.durationMs)));

const isControl = (e: Entity, notebookId: string): e is DialogueControl => e.id === DIALOGUE_ON_PREFIX + notebookId && !e.deleted;

/** The notebook's dialogue control row's data, if any. */
export function dialogueControl(rows: Entity[], notebookId: string): DialogueControlData | null {
  const row = rows.find((r) => isControl(r, notebookId));
  return row ? (row.data as DialogueControlData) : null;
}

/** Whether dialogue mode is on for the notebook, from the presence rows. */
export const dialogueOn = (rows: Entity[], notebookId: string) => dialogueControl(rows, notebookId)?.on === true;

/** What the mic button does: turn dialogue on, cut the AI off while it speaks, or turn it off. */
export function pressDialogue(notebookId: string, on: boolean, phase: DialoguePhase) {
  if (!on) return setDialogueOn(notebookId, true);
  if (phase === "speaking") return setDialogueOn(notebookId, true, Date.now());
  return setDialogueOn(notebookId, false);
}

/** A status older than this is from a device that went away mid-dialogue. */
export const STATUS_STALE_MS = 2 * 60_000;

/** The freshest status from a device in this notebook's dialogue (this one included), if any. */
export function latestDialogueStatus(rows: Entity[], notebookId: string, now = Date.now()): DialogueStatusData | null {
  const fresh = rows
    .filter((r) => r.id.startsWith(DIALOGUE_STATUS_PREFIX) && r.notebookId === notebookId && !r.deleted)
    .map((r) => r.data as DialogueStatusData)
    .filter((d) => d.phase !== "off" && now - d.at < STATUS_STALE_MS)
    .sort((a, b) => b.at - a.at);
  return fresh[0] ?? null;
}

// ---------------------------------------------------------------------------------------------
// Which devices listen and speak: this device's own setting, the Mac doing both by default.

export interface DialogueAudio {
  mic: boolean;
  speaker: boolean;
}

export const DIALOGUE_AUDIO_KEY = "padsync.dialogueAudio";
export const defaultDialogueAudio = (kind: DeviceKind): DialogueAudio => (kind === "desktop" ? { mic: true, speaker: true } : { mic: false, speaker: false });
export const isDialogueAudio = (v: unknown): v is DialogueAudio =>
  !!v && typeof v === "object" && typeof (v as DialogueAudio).mic === "boolean" && typeof (v as DialogueAudio).speaker === "boolean";

// ---------------------------------------------------------------------------------------------
// Hearing you: an utterance starts when the level rises well above the room's and ends after a
// pause. Fed levels (RMS, 0–1) from an AnalyserNode; pure, so it can be tested.

export interface VadOptions {
  /** Speech is this many times the room's level, and at least `floorMin`. */
  ratio: number;
  floorMin: number;
  /** An utterance ends after this much quiet. */
  hangMs: number;
  /** Shorter utterances (a cough, a click) are dropped. */
  minSpeechMs: number;
  /** A longer one is cut here and sent. */
  maxMs: number;
}

// hangMs is paid on every turn before anything else can start (docs/developer/09-chat-and-voice.md): long
// enough for a breath between phrases, no longer.
export const VAD_DEFAULTS: VadOptions = { ratio: 3, floorMin: 0.012, hangMs: 700, minSpeechMs: 450, maxMs: 60_000 };

/** `lastSpeech`: when the speech itself stopped (the last loud moment), before the quiet that ended it. */
export type VadEvent = { type: "start" } | { type: "end"; keep: boolean; speechMs: number; lastSpeech: number };

export class Vad {
  private floor = 0.005;
  private startedAt: number | null = null;
  private lastLoud = 0;
  private speechMs = 0;
  private lastT = 0;
  constructor(private o: VadOptions = VAD_DEFAULTS) {}

  get speaking() {
    return this.startedAt !== null;
  }

  /** The level at time `t` (ms); returns an event when an utterance starts or ends. */
  push(level: number, t: number): VadEvent | null {
    const dt = this.lastT ? Math.min(200, t - this.lastT) : 0;
    this.lastT = t;
    const threshold = Math.max(this.o.floorMin, this.floor * this.o.ratio);
    const loud = level > threshold;
    if (this.startedAt === null) {
      // The room's level follows the quiet, slowly, so steady noise (a fan) doesn't count as speech.
      if (!loud) this.floor = this.floor * 0.95 + level * 0.05;
      if (!loud) return null;
      this.startedAt = t;
      this.lastLoud = t;
      this.speechMs = 0;
      return { type: "start" };
    }
    if (loud) {
      this.lastLoud = t;
      this.speechMs += dt;
    }
    if (t - this.lastLoud >= this.o.hangMs || t - this.startedAt >= this.o.maxMs) {
      const speechMs = this.speechMs;
      this.startedAt = null;
      return { type: "end", keep: speechMs >= this.o.minSpeechMs, speechMs, lastSpeech: this.lastLoud };
    }
    return null;
  }

  /** Forget an utterance in progress (dialogue paused, or the AI started speaking). */
  reset() {
    this.startedAt = null;
  }
}

// ---------------------------------------------------------------------------------------------
// Speaking the reply: shared with the Mac bridge, which voices each sentence ahead of the device.

export { dialoguePartsOf, FIRST_CLAUSE_MIN, HANDWRITING_RE, mentionsHandwriting, nextSentences, speakable } from "../../bridge/speech-text";

// ---------------------------------------------------------------------------------------------
// Spoken cues: something said at once while the reply takes its time (docs/developer/09-chat-and-voice.md).
// Recorded in the Mac's voice when dialogue starts (VoiceStream.keep), so they play instantly.

/** "think": the reply is slow to come; the rest are what the agent is doing (bridge/cues.ts). */
export type Cue = "think" | "search" | "look" | "consult" | "work";

export const CUE_LINES: Record<Cue, string[]> = {
  think: ["Hmm, let me think.", "Okay, one moment.", "Let me think about that."],
  search: ["Let me search the web for that.", "I'll look that up."],
  look: ["Let me look at your page."],
  consult: ["Let me check with another model."],
  work: ["One moment, I'm working on it."],
};

export const isCue = (c: string): c is Cue => Object.hasOwn(CUE_LINES, c);

/** Every cue line, to record ahead. */
export const allCueLines = () => Object.values(CUE_LINES).flat();

/** The `n`th line for a cue, so the same words don't come every time. */
export const cueLine = (cue: Cue, n: number) => CUE_LINES[cue][n % CUE_LINES[cue].length];

/**
 * When a silent reply gets the thinking cue: a while after you stopped talking, and after your
 * words were heard (a turn with none ends in an error, not a cue), so a quick reply never waits
 * behind one. Epoch ms; `heardAt` undefined until the transcript is back.
 */
export function thinkCueAt(speechEnd: number, heardAt: number | undefined): number | null {
  if (heardAt === undefined) return null;
  return Math.max(speechEnd + THINK_CUE_AFTER_SPEECH_MS, heardAt + THINK_CUE_AFTER_HEARD_MS);
}
export const THINK_CUE_AFTER_SPEECH_MS = 3500;
export const THINK_CUE_AFTER_HEARD_MS = 2000;
