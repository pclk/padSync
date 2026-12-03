import { clozeText } from "@/lib/cards";
import type { CardData } from "@/lib/types";

// What the Mac offers the phone remote (CardRemote.tsx) and how the phone reads it: plain data, so
// the frame format and the question shown on the phone can be tested without a page.

export type Action = "tap" | "left" | "right" | "again" | "easy" | "undo";
export type Tone = "good" | "hard" | "bad" | "info";
export const STAGES = ["question", "answer", "proposal", "approve", "finish", "done"] as const;
const ACTIONS: Action[] = ["tap", "left", "right", "again", "easy", "undo"];
const TONES: Tone[] = ["good", "hard", "bad", "info"];
export interface Offer {
  stage: (typeof STAGES)[number];
  /** Where you are, e.g. "4 due · 2 new". */
  title: string;
  /** The question as Markdown (never the answer), so the phone shows which card it's on. */
  snippet?: string;
  /** What a proposal does: "New card", "Edit", "Remove". */
  badge?: { text: string; tone: Tone };
  labels: Partial<Record<Action, string>>;
  /** Under the grades: when the card comes back. */
  hints?: Partial<Record<Action, string>>;
  /** Colours when they differ from the usual (right good, left bad): approving a removal is red. */
  tones?: Partial<Record<Action, Tone>>;
}
export type Offered = Offer & { token: string };

export const COLOR: Record<Tone, string> = { good: "#16a34a", hard: "#d97706", bad: "#dc2626", info: "#4b66ee" };
export function toneOf(o: Pick<Offer, "stage" | "tones">, action: Action): Tone {
  return o.tones?.[action] ?? (action === "right" || action === "easy" ? "good" : action === "again" ? "bad" : action === "left" ? (o.stage === "answer" ? "hard" : "bad") : "info");
}
export const dirOf = (action: Action) => (action === "right" || action === "easy" ? 1 : action === "left" || action === "again" ? -1 : 0);

/** A card's question for the phone: a cloze with number `n` blanked, or every deletion shown (`n` null). */
export function promptSnippet(card: Pick<CardData, "type" | "front">, n: number | null) {
  const text = card.type !== "cloze" ? card.front
    : n === null ? clozeText(card.front, -1).src
    : (({ src, blanks }) => src.replace(/\uE000(\d+)\uE001/g, (_, i) => `[${blanks[Number(i)]?.hint || "…"}]`))(clozeText(card.front, n));
  return text.length > 600 ? text.slice(0, 599) + "…" : text;
}

/** An offer frame from the room, checked field by field; null if it isn't one. */
export function readOffer(f: Record<string, unknown>): Offered | null {
  const strings = (v: unknown) => {
    if (!v || typeof v !== "object") return undefined;
    const out: Partial<Record<Action, string>> = {};
    for (const a of ACTIONS) { const s = (v as Record<string, unknown>)[a]; if (typeof s === "string") out[a] = s.slice(0, 40); }
    return out;
  };
  if (typeof f.token !== "string" || !STAGES.includes(f.stage as Offer["stage"]) || typeof f.title !== "string") return null;
  const tones: Partial<Record<Action, Tone>> = {};
  for (const [a, t] of Object.entries(strings(f.tones) ?? {})) if (TONES.includes(t as Tone)) tones[a as Action] = t as Tone;
  const b = f.badge as { text?: unknown; tone?: unknown } | undefined;
  return {
    token: f.token,
    stage: f.stage as Offer["stage"],
    title: f.title.slice(0, 120),
    snippet: typeof f.snippet === "string" ? f.snippet.slice(0, 2000) : undefined,
    badge: b && typeof b.text === "string" && TONES.includes(b.tone as Tone) ? { text: b.text.slice(0, 40), tone: b.tone as Tone } : undefined,
    labels: strings(f.labels) ?? {},
    hints: strings(f.hints),
    tones,
  };
}
