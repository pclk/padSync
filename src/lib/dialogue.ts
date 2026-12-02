import { db, deviceId } from "./db";
import { putEntities } from "./store";
import type { DeviceKind, Entity } from "./types";

// Dialogue mode: a spoken conversation with the AI about the section you're on, while you keep
// writing. Any device can be a microphone and any device a speaker; by default the Mac does both
// (you draw on the iPad and talk to the Mac). One device turns it on (the iPad's mic circle, or the
// Mac's chat), and every device sees it through synced presence rows (like chat-handoff.ts):
// - `dialogue-on-<notebook>`: whether dialogue mode is on for the notebook (whoever last toggled).
// - `dialogue-status-<device>`: what that device is doing (listening, thinking, speaking) and the
//   caption it is speaking, so the other devices can show subtitles and the circle's state.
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

export interface DialogueStatusData {
  deviceKind: "dialogue";
  device: string;
  phase: DialoguePhase;
  /** What is being said now: the reply's sentence, or what you said ("You: …"). */
  caption: string;
  at: number;
}

export type DialogueControl = Entity<"presence", DialogueControlData>;
export type DialogueStatus = Entity<"presence", DialogueStatusData>;

export async function setDialogueOn(notebookId: string, on: boolean, interrupt?: number) {
  const id = DIALOGUE_ON_PREFIX + notebookId;
  const prev = await db.entities.get(id);
  const data: DialogueControlData = { deviceKind: "dialogue", on, by: deviceId(), at: Date.now(), ...(interrupt ? { interrupt } : {}) };
  await putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

let lastStatus = "";
/** Publishes this device's dialogue state; repeats of the same state are skipped. */
export async function publishDialogueStatus(notebookId: string, phase: DialoguePhase, caption = "") {
  const key = `${notebookId}|${phase}|${caption}`;
  if (key === lastStatus) return;
  lastStatus = key;
  const id = DIALOGUE_STATUS_PREFIX + deviceId();
  const prev = await db.entities.get(id);
  const data: DialogueStatusData = { deviceKind: "dialogue", device: deviceId(), phase, caption: caption.slice(0, 600), at: Date.now() };
  await putEntities([{ id, kind: "presence", notebookId, parentId: "", data, hlc: prev?.hlc ?? "", deleted: 0, dirty: 1 }]);
}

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

// hangMs is paid on every turn before anything else can start (docs/dialogue-latency.md): long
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

export { FIRST_CLAUSE_MIN, nextSentences, speakable } from "../../bridge/speech-text";
