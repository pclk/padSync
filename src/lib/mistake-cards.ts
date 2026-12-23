import { nanoid } from "nanoid";
import { cardRow, newCard, putCardRows } from "./cards";
import { db } from "./db";
import { sectionSource } from "./export";
import { showNotice } from "./course-jobs";
import { pipelineJobModel } from "./task-models";
import type { Box } from "@/ink/geometry";
import type { CardData, CardEntity, MistakeRef, SectionEntity, StrokeEntity } from "./types";

// A review card from a handwritten mistake (FT-018). Lasso the working, pick Make card: a picture
// of the selected ink (small enough to sync with the card) and the page's text go to the AI, which
// drafts one card on the mistaken reasoning. The draft is a pending card from the start — it
// carries the picture and where it came from, and the job drafting it — so whichever device asked
// (web or the iPad app, which writes the same row), any open padSync fills it in when the job is
// done. It reaches review only when approved, and approving twice approves one card.

export type { MistakeRef };

/** The crop's size limit, as a data URL. */
export const MAX_CROP_SRC = 180_000;

export const mistakeCardId = (seed: string) => `card-mistake-${seed}`;

/** The strokes a selection holds, or null when it holds no ink (Make card is then unavailable). */
export function selectedInk(sel: { sectionId: string; ids: Set<string> | string[] } | null, strokes: Pick<StrokeEntity, "id" | "deleted">[]): string[] | null {
  if (!sel) return null;
  const ids = new Set(sel.ids);
  const out = strokes.filter((s) => !s.deleted && ids.has(s.id)).map((s) => s.id);
  return out.length ? out : null;
}

/** What the AI is asked (the iPad app sends the same words: MistakeCard.swift). */
export const MISTAKE_QUESTION = [
  "`mistake.jpg` is part of a student's handwritten working on the page in `page.txt`. It contains a mistake, or a mistake and its correction.",
  "Draft ONE flashcard that would catch this mistake next time: the front asks about the mistaken step or reasoning (not the whole problem again), the back gives the right reasoning first, briefly, then one line on what went wrong.",
  "Read every supplied file first. Write `out/card.json` as `{ \"front\", \"back\", \"why\", \"concept\" }`: Markdown, maths in LaTeX inside \\( … \\); `why` says in a line what the card tests and the mistake it targets; `concept` is the page's concept id if it names one, else omit it.",
].join("\n");

export interface MistakeDraft { front: string; back: string; why?: string; concept?: string }

/** The model's card, or null when it isn't one. */
export function parseMistakeDraft(text: string): MistakeDraft | null {
  try {
    const raw = JSON.parse(text.replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, ""));
    const c = Array.isArray(raw?.cards) ? raw.cards[0] : raw;
    const s = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    const front = s(c?.front), back = s(c?.back);
    if (!front || !back) return null;
    return { front, back, ...(s(c.why) ? { why: s(c.why) } : {}), ...(s(c.concept) ? { concept: s(c.concept) } : {}) };
  } catch {
    return null;
  }
}

/** A JPEG data URL of `png` within MAX_CROP_SRC: smaller and lower quality until it fits. */
export async function shrinkCrop(png: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(png);
  try {
    for (let scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height)); scale > 0.05; scale *= 0.75) {
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const q of [0.8, 0.6]) {
        const src = canvas.toDataURL("image/jpeg", q);
        if (src.length <= MAX_CROP_SRC) return src;
      }
    }
    return null;
  } finally {
    bitmap.close?.();
  }
}

type Submit = (body: unknown) => Promise<{ id: string }>;
const submitJob: Submit = async (body) => {
  const r = await fetch("/api/jobs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || !d.job?.id) throw new Error(d.error ?? "Couldn't ask for the card. Check your connection.");
  return { id: d.job.id };
};

/**
 * Asks for a card on the selected mistake and saves its pending draft (front and back empty until
 * the AI's draft arrives). Returns the card's id.
 */
export async function startMistakeCard(section: SectionEntity, strokeIds: string[], box: Box, cropSrc: string, o: { submit?: Submit; now?: number; seed?: string } = {}): Promise<string> {
  if (!strokeIds.length) throw new Error("Select some handwriting first.");
  if (cropSrc.length > MAX_CROP_SRC) throw new Error("That selection is too large for a card. Select less.");
  const now = o.now ?? Date.now();
  const page = await sectionSource(section, true);
  const model = await pipelineJobModel();
  const job = await (o.submit ?? submitJob)({
    kind: "ask", notebookId: section.notebookId, sectionId: section.id, agent: model.agent, options: { ...model.options, allowEdits: true },
    question: MISTAKE_QUESTION,
    files: [
      { path: "mistake.jpg", mime: "image/jpeg", base64: cropSrc.slice(cropSrc.indexOf(",") + 1) },
      { path: "page.txt", mime: "text/plain", text: page.slice(0, 60_000) },
    ],
  });
  const id = mistakeCardId(o.seed ?? nanoid(12));
  const mistakeRef: MistakeRef = { notebookId: section.notebookId, sectionId: section.id, strokeIds, box, cropSrc, createdAt: now };
  const row = newCard(section.notebookId, section.id, { status: "pending", front: "", back: "", ...(section.data.html?.concept ? { concept: section.data.html.concept } : {}) }, id);
  await putCardRows([{ ...row, data: { ...row.data, mistakeRef, drafting: { jobId: job.id, at: now } } }]);
  return id;
}

/** The draft as the AI wrote it, put into the card unless the card was written in meanwhile. */
export function fillDraft(card: CardEntity, draft: MistakeDraft | null, error?: string): CardEntity {
  const data = { ...card.data };
  delete data.drafting;
  if (!draft) {
    return { ...card, data: { ...data, front: data.front || "What went wrong in this working?", back: data.back || "_(write the right reasoning here)_", warnings: [error ?? "The AI couldn't draft this card: write it yourself."] } };
  }
  return { ...card, data: { ...data, front: data.front || draft.front, back: data.back || draft.back, ...(draft.why && !data.why ? { why: draft.why } : {}), ...(draft.concept && !data.concept ? { concept: draft.concept } : {}) } };
}

type Fetch = (jobId: string) => Promise<{ status: number; job?: { status: string; error?: string; resultFiles?: { path: string; text?: string }[] } }>;
const fetchJob: Fetch = async (jobId) => {
  const r = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
  return { status: r.status, ...(r.ok || r.status === 404 ? await r.json().catch(() => ({})) : {}) };
};

/** Cards waiting for their draft. */
export async function draftingCards(): Promise<CardEntity[]> {
  return ((await db.entities.where("kind").equals("card").toArray()) as CardEntity[]).filter((c) => !c.deleted && c.data.drafting);
}

/** Fills in every card whose job is over. Returns the ids filled. */
export async function collectMistakeDrafts(get: Fetch = fetchJob): Promise<string[]> {
  const done: string[] = [];
  for (const card of await draftingCards()) {
    const res = await get(card.data.drafting!.jobId).catch(() => null);
    if (!res || (res.status !== 200 && res.status !== 404)) continue;
    const status = res.status === 404 ? "error" : res.job?.status;
    if (status !== "done" && status !== "error" && status !== "cancelled") continue;
    const file = res.job?.resultFiles?.find((f) => /(^|\/)card\.json$/.test(f.path));
    const draft = status === "done" && file?.text ? parseMistakeDraft(file.text) : null;
    // Again, now: another tab or device may have filled it meanwhile.
    const now = (await cardRow(card.id)) as CardEntity | undefined;
    if (!now || now.deleted || !now.data.drafting) continue;
    await putCardRows([fillDraft(now, draft, status === "done" ? undefined : res.job?.error || "The card job ended before it drafted the card.")]);
    done.push(card.id);
  }
  return done;
}

const approving = new Set<string>();

/**
 * Approves a card once: a second approval (a double tap, another device) changes nothing — and it's
 * one card id, so review has it once whichever approval lands.
 */
export async function approveCard(id: string, edits: Partial<Pick<CardData, "front" | "back" | "why" | "concept">> = {}): Promise<boolean> {
  if (approving.has(id)) return false;
  approving.add(id);
  try {
    return await approveOnce(id, edits);
  } finally {
    approving.delete(id);
  }
}

async function approveOnce(id: string, edits: Partial<Pick<CardData, "front" | "back" | "why" | "concept">>): Promise<boolean> {
  const card = (await cardRow(id)) as CardEntity | undefined;
  if (!card || card.deleted || card.data.drafting) return false;
  if (card.data.status === "approved") return false;
  await putCardRows([{ ...card, data: { ...card.data, ...edits, status: "approved", feedback: undefined, revisionOf: undefined } }]);
  return true;
}

/** Keeps the draft for the Approve queue, with the edits made so far. */
export async function keepDraft(id: string, edits: Partial<Pick<CardData, "front" | "back" | "why" | "concept">>) {
  const card = (await cardRow(id)) as CardEntity | undefined;
  if (!card || card.deleted || card.data.status === "approved") return;
  await putCardRows([{ ...card, data: { ...card.data, ...edits, status: "pending" } }]);
}

/** Throws the draft away. */
export async function discardDraft(id: string) {
  const card = (await cardRow(id)) as CardEntity | undefined;
  if (!card || card.deleted || card.data.status === "approved") return;
  await putCardRows([{ ...card, deleted: 1 }]);
}

/** Fires when a draft this device asked for arrives, to open it for editing. */
export const MISTAKE_DRAFT_EVENT = "padsync:mistake-draft";

let started = false;
/** Polls for drafts every few seconds, on any open padSync (one tab at a time). */
export function startMistakeDraftCollector() {
  if (started || typeof window === "undefined") return;
  started = true;
  const poll = async () => {
    try {
      const run = async () => {
        for (const id of await collectMistakeDrafts()) {
          window.dispatchEvent(new CustomEvent(MISTAKE_DRAFT_EVENT, { detail: { id } }));
          showNotice({ tone: "done", message: "Your card from a mistake is drafted.", href: "/cards?tab=approve", action: "Review it" });
        }
      };
      if (!(await draftingCards()).length) return;
      if (navigator.locks) await navigator.locks.request("padsync.mistakeDrafts", run);
      else await run();
    } finally {
      window.setTimeout(() => void poll().catch(() => {}), 4000);
    }
  };
  void poll().catch(() => {});
}
