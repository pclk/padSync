"use client";

import type { DialoguePhase } from "@/lib/dialogue";
import { Icon } from "./Icons";

// The dialogue mode toggle (src/lib/dialogue.ts): the circle toolbar's mic circle, the bar's mic
// button and the chat's. A tap turns dialogue mode on or off; while the AI is speaking it
// interrupts instead. A ring shows what the conversation is doing.

export interface DialogueButtonState {
  on: boolean;
  phase: DialoguePhase;
  /** Turn it on or off, or cut the AI off mid-reply. */
  onPress(): void;
}

export const PHASE_LABEL: Record<DialoguePhase, string> = {
  off: "Dialogue off",
  listening: "Listening",
  hearing: "Hearing you",
  thinking: "Thinking",
  speaking: "Speaking",
};

const RING: Record<DialoguePhase, string> = {
  off: "",
  listening: "ring-2 ring-brand-500",
  hearing: "ring-4 ring-emerald-500",
  thinking: "ring-2 ring-amber-500 animate-pulse",
  speaking: "ring-4 ring-violet-500",
};

/** What a press does now, for the button's label. */
export const dialogueAction = (s: DialogueButtonState) =>
  !s.on ? "Start dialogue: talk to the AI about this page" : s.phase === "speaking" ? "Interrupt the AI" : "End dialogue";

/** The mic, ringed by the phase; `size` is the button's diameter. */
export function DialogueGlyph({ state, size }: { state: DialogueButtonState; size: number }) {
  const phase = state.on ? state.phase : "off";
  return (
    <span
      className={`relative flex items-center justify-center rounded-full transition-shadow ${state.on ? "bg-brand-600 text-white" : ""} ${RING[phase]}`}
      style={{ width: size, height: size }}
      data-dialogue-phase={phase}
    >
      <Icon name="dialogue" />
    </span>
  );
}
