import Dexie from "dexie";
import { nanoid } from "nanoid";
import { db, deviceId, getMeta, setMeta } from "./db";
import { nativeStore, type NativeStore } from "./native-store";
import { listNotebooks, logEvent, newEntity, putEntities } from "./store";
import { onShelf } from "./reading";
import type { CardData, CardEntity, CardStateData, CardStateEntity, Entity, EntityKind, NotebookEntity, SectionEntity } from "./types";

// Mini ACS (plan §7.3–7.4, docs/developer/11-studying.md): flashcards that live in padSync's store, reviewed with
// FSRS. A card is content only; each thing it asks (the card itself, or one cloze number) has its
// own `cardstate` row with the scheduler's state, so editing a card and reviewing it on another
// device never overwrite each other. Every answer is also logged as a `card_review` event, so the
// scheduler's weights can be fitted to this history later.

export type Rating = 1 | 2 | 3 | 4;
export const RATINGS: { rating: Rating; label: string; key: string }[] = [
  { rating: 1, label: "Again", key: "1" },
  { rating: 2, label: "Hard", key: "2" },
  { rating: 3, label: "Good", key: "3" },
  { rating: 4, label: "Easy", key: "4" },
];

export const DEFAULT_RETENTION = 0.9;

// ── Cloze ────────────────────────────────────────────────────────────────────────────────────
// Anki's syntax, so cards move between padSync, Anki Card Studio and Anki unchanged:
// {{c1::answer}} or {{c1::answer::hint}}. Each number is asked on its own; the others show.

const CLOZE_RE = /\{\{c(\d+)::([\s\S]*?)(?:::([\s\S]*?))?\}\}/g;

/** The cloze numbers a card's text uses, ascending; empty when it has none. */
export function clozeNumbers(text: string): number[] {
  const set = new Set<number>();
  for (const m of text.matchAll(CLOZE_RE)) if (Number(m[1]) > 0) set.add(Number(m[1]));
  return [...set].sort((a, b) => a - b);
}

/**
 * What a card asks: `0` for a basic card, each cloze number for a cloze card. A cloze card whose
 * text has lost its deletions still asks once (as 0), so it doesn't vanish from review.
 */
export function promptsOf(card: CardData): number[] {
  if (card.type !== "cloze") return [0];
  const ns = clozeNumbers(card.front);
  return ns.length ? ns : [0];
}

/** Marks where a blank goes: private-use characters, stripped from the text first (as StudyBlocks does). */
export const BLANK = (i: number) => `\uE000${i}\uE001`;

/**
 * The cloze text for number `n` (every number if null) as Markdown, each of its deletions replaced by BLANK(i); the other
 * deletions show their answer. `blanks[i]` is what goes in blank i: the answer, or the hint.
 */
export function clozeText(text: string, n: number | null): { src: string; blanks: { answer: string; hint: string }[] } {
  const blanks: { answer: string; hint: string }[] = [];
  const src = text.replace(/[\uE000\uE001]/g, "").replace(CLOZE_RE, (_, num: string, answer: string, hint?: string) => {
    if (n !== null && Number(num) !== n) return answer;
    blanks.push({ answer, hint: hint?.trim() ?? "" });
    return BLANK(blanks.length - 1);
  });
  return { src, blanks };
}

// ── Rows ─────────────────────────────────────────────────────────────────────────────────────
// Inside the iOS app (bridge version 3) cards are read from and written to the app's own store.
// The web view's copy only meets it through the server, and on a new device it lags hours behind
// while the whole ink history downloads, cards last. Elsewhere, the web store as usual.

/** The app's store when it can hold the cards, else null (a browser, or an older app build). */
export function cardsAppStore(): NativeStore | null {
  const store = nativeStore();
  return store && store.version >= 3 ? store : null;
}

async function rowsOfKind(kind: EntityKind, notebookId?: string): Promise<Entity[]> {
  const app = cardsAppStore();
  if (app) return app.list(notebookId, { kind });
  return notebookId
    ? db.entities.where("[notebookId+kind]").equals([notebookId, kind]).toArray()
    : db.entities.where("kind").equals(kind).toArray();
}

export async function cardRow(id: string): Promise<Entity | undefined> {
  const app = cardsAppStore();
  return app ? app.get(id) : db.entities.get(id);
}

/** Saves card and card state rows (a fresh hlc, then sync), wherever the cards live. */
export async function putCardRows<E extends Entity>(rows: E[]): Promise<E[]> {
  const app = cardsAppStore();
  return app ? ((await app.put(rows)) as E[]) : putEntities(rows);
}

export async function logCardEvent(notebookId: string, sectionId: string | null, type: string, data: Record<string, unknown> = {}) {
  const app = cardsAppStore();
  if (!app) return logEvent(notebookId, sectionId, type, data);
  await app.log([{ id: nanoid(), notebookId, sectionId, type, t: Date.now(), device: deviceId(), data, synced: 0 }]);
}

/** Live notebooks, for the cards screen's picker. Books on the shelf are kept apart from cards. */
export async function cardNotebooks(): Promise<NotebookEntity[]> {
  const app = cardsAppStore();
  const all = app ? ((await app.notebooks()).filter((n) => !n.deleted) as NotebookEntity[]) : await listNotebooks();
  return all.filter((n) => !onShelf(n.data));
}

/**
 * What's wrong with a card on its face, as Anki Card Studio's checker asks (docs/developer/11-studying.md, "The
 * approval queue"): one question, a working cloze, an answer, a readable length, balanced maths.
 */
export function cardChecks(c: Pick<CardData, "type" | "front" | "back" | "source" | "why">): string[] {
  const out: string[] = [];
  const front = c.front.trim();
  if (!front) out.push("The question is empty.");
  if (c.type === "cloze") {
    if (!clozeNumbers(front).length) out.push("A cloze card needs a {{c1::…}} deletion.");
    if (/\{\{c\d+::[^}]*\{\{/.test(front)) out.push("A deletion is nested in another.");
  } else {
    if (!c.back.trim()) out.push("The answer is empty.");
    // Numbered sub-questions ("(a) … (b) …", "1. … 2. …") ask more than one thing.
    if ((front.match(/\?/g) ?? []).length > 1 || /(^|\s)\(?a\)\s[\s\S]*\s\(?b\)\s/i.test(front)) out.push("It asks more than one question.");
  }
  if (front.replace(/\{\{c\d+::|::[^}]*\}\}|\}\}/g, "").length > 420) out.push("The question is long; one idea per card reads faster.");
  for (const [field, text] of [["question", front], ["answer", c.back]] as const) {
    if (((text.match(/(?<!\\)\$/g) ?? []).length % 2) || (text.match(/\\\(/g) ?? []).length !== (text.match(/\\\)/g) ?? []).length || (text.match(/\\\[/g) ?? []).length !== (text.match(/\\\]/g) ?? []).length) {
      out.push(`The maths in the ${field} isn't closed.`);
    }
  }
  if (!c.source?.quote?.trim()) out.push("No source quote: check it against the Reference.");
  if (!c.why?.trim()) out.push("No note on what it tests.");
  return out;
}

export const stateId = (cardId: string, n: number) => `${cardId}:${n}`;

export function newCard(notebookId: string, sectionId: string, data: Partial<CardData>, id?: string): CardEntity {
  return newEntity<"card", CardData>("card", notebookId, sectionId, {
    type: data.type ?? (clozeNumbers(data.front ?? "").length ? "cloze" : "basic"),
    front: data.front ?? "",
    back: data.back ?? "",
    ...(data.status ? { status: data.status } : {}),
    ...(data.why ? { why: data.why } : {}),
    ...(data.warnings ? { warnings: data.warnings } : {}),
    ...(data.concept ? { concept: data.concept } : {}),
    ...(data.source ? { source: data.source } : {}),
    ...(data.tags?.length ? { tags: data.tags } : {}),
    createdAt: Date.now(),
  }, id ?? nanoid());
}

export async function saveCards(cards: CardEntity[]) {
  return putCardRows(cards);
}

/** Live cards, in one notebook or (no id) every notebook, oldest first. */
export async function liveCards(notebookId?: string): Promise<CardEntity[]> {
  const rows = await rowsOfKind("card", notebookId);
  return (rows.filter((r) => !r.deleted) as CardEntity[]).sort((a, b) => a.data.createdAt - b.data.createdAt || a.id.localeCompare(b.id));
}

/** The notebooks with at least one live card: index keys only in the web store (no card is read). */
export async function notebookIdsWithCards(): Promise<Set<string>> {
  const app = cardsAppStore();
  if (app) return new Set((await app.list(undefined, { kind: "card" })).filter((r) => !r.deleted).map((r) => r.notebookId));
  const keys = await db.entities.where("[kind+deleted+notebookId]").between(["card", 0, Dexie.minKey], ["card", 0, Dexie.maxKey]).uniqueKeys();
  return new Set((keys as unknown as [string, number, string][]).map((k) => k[2]).filter(Boolean));
}

/** New prompts first answered today, in every notebook (the shared daily allowance). */
export async function introducedToday(now = Date.now()): Promise<number> {
  const today = dayStart(now);
  let n = 0;
  for (const s of (await rowsOfKind("cardstate")) as CardStateEntity[]) if (!s.deleted && s.data.reps && s.data.firstAt >= today) n++;
  return n;
}

export async function cardStates(notebookId?: string): Promise<Map<string, CardStateEntity>> {
  const rows = await rowsOfKind("cardstate", notebookId);
  return new Map((rows.filter((r) => !r.deleted) as CardStateEntity[]).map((r) => [r.id, r]));
}

// ── The queue ────────────────────────────────────────────────────────────────────────────────

export interface QueueItem {
  card: CardEntity;
  /** 0 for a basic card, else the cloze number asked. */
  n: number;
  state: CardStateData | null;
}

/** Midnight at the start of the local day `now` falls in. */
export const dayStart = (now: number) => {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};

export interface QueueCounts {
  /** Seen before and due now (learning steps and reviews). */
  due: number;
  /** Never seen, within today's new-card allowance. */
  fresh: number;
  /** Never seen in all. */
  unseen: number;
  /** Seen before, due later. */
  later: number;
  /** Introduced today (first answered since midnight). */
  newToday: number;
}

/**
 * What to review now: due cards first (most overdue first), then new cards up to the day's
 * allowance, in the order they were made. Suspended cards never come up.
 *
 * The allowance is one per device per day across every notebook (docs/native-app-plan.md §11,
 * decision 6): `introducedToday` counts new prompts first answered today in all decks, so reviewing
 * one deck and then another doesn't double it. Without it, only `cards`' own count is known.
 */
export function buildQueue(cards: CardEntity[], states: Map<string, CardStateEntity>, now: number, newPerDay: number, introducedToday?: number): { queue: QueueItem[]; counts: QueueCounts } {
  const today = dayStart(now);
  const due: QueueItem[] = [];
  const fresh: QueueItem[] = [];
  let later = 0, newToday = 0;
  for (const card of cards) {
    if (card.data.suspended || (card.data.status && card.data.status !== "approved")) continue;
    for (const n of promptsOf(card.data)) {
      const state = states.get(stateId(card.id, n))?.data ?? null;
      if (!state || !state.reps) fresh.push({ card, n, state });
      else {
        if (state.firstAt >= today) newToday++;
        if (state.due <= now) due.push({ card, n, state });
        else later++;
      }
    }
  }
  due.sort((a, b) => a.state!.due - b.state!.due);
  if (introducedToday !== undefined) newToday = Math.max(newToday, introducedToday);
  const allowance = Math.max(0, newPerDay - newToday);
  const picked = fresh.slice(0, allowance);
  return {
    queue: [...due, ...picked],
    counts: { due: due.length, fresh: picked.length, unseen: fresh.length, later, newToday },
  };
}

// ── FSRS ─────────────────────────────────────────────────────────────────────────────────────
// ts-fsrs keeps dates as Date objects; rows keep epoch ms, so they stay plain JSON.

type Scheduler = Awaited<ReturnType<typeof import("ts-fsrs").DefaultScheduler>>;
/** The fields of a ts-fsrs card this file touches; the rest travels untouched in `fsrs`. */
type FsrsCard = { dueAt: Date; lastReviewAt: Date | null; reps: number; lapses: number; cardId?: unknown } & Record<string, unknown>;

const schedulers = new Map<number, Promise<Scheduler>>();

/** One scheduler per target retention, made once (FSRS-7 weights, no fuzz: due dates are reproducible). */
export function scheduler(retention = DEFAULT_RETENTION): Promise<Scheduler> {
  let s = schedulers.get(retention);
  if (!s) {
    s = import("ts-fsrs").then(({ DefaultScheduler }) => DefaultScheduler({ desiredRetention: retention, enableFuzz: false }));
    schedulers.set(retention, s);
  }
  return s;
}

/** The state after answering `rating` at `now`. The library's card type depends on its model, so
 *  the stored fields are handed back as they came (the scheduler validates them). */
function reviewed(s: Scheduler, state: CardStateData | null, rating: Rating, now: number): CardStateData {
  const fresh = s.newCard({ now: new Date(now) }) as unknown as FsrsCard;
  const card = state ? { ...fresh, ...state.fsrs, dueAt: new Date(state.due), lastReviewAt: state.lastAt ? new Date(state.lastAt) : null } : fresh;
  const next = s.review({ card: card as never, grade: rating, now: new Date(now) }).card as unknown as FsrsCard;
  const { dueAt, lastReviewAt, cardId: _id, ...rest } = next;
  void _id;
  return {
    due: new Date(dueAt).getTime(),
    lastAt: lastReviewAt ? new Date(lastReviewAt).getTime() : now,
    firstAt: state?.firstAt ?? now,
    reps: next.reps,
    lapses: next.lapses,
    fsrs: JSON.parse(JSON.stringify(rest)) as Record<string, unknown>,
  };
}

/** The next state for each answer, without saving anything (for the buttons' intervals). */
export async function previewAnswers(state: CardStateData | null, now: number, retention = DEFAULT_RETENTION): Promise<Record<Rating, CardStateData>> {
  const s = await scheduler(retention);
  const out = {} as Record<Rating, CardStateData>;
  for (const { rating } of RATINGS) out[rating] = reviewed(s, state, rating, now);
  return out;
}

/** Saves an answer: the prompt's new state, and a `card_review` event with the review log. */
export async function answer(item: QueueItem, rating: Rating, opts: { now?: number; retention?: number; tookMs?: number } = {}) {
  const now = opts.now ?? Date.now();
  const retention = opts.retention ?? DEFAULT_RETENTION;
  const s = await scheduler(retention);
  const before = item.state;
  const next = reviewed(s, before, rating, now);
  const id = stateId(item.card.id, item.n);
  const prevRow = (await cardRow(id)) as CardStateEntity | undefined;
  const row: CardStateEntity = prevRow
    ? { ...prevRow, deleted: 0, data: next }
    : newEntity<"cardstate", CardStateData>("cardstate", item.card.notebookId, item.card.id, next, id);
  await putCardRows([row]);
  await logCardEvent(item.card.notebookId, item.card.parentId || null, "card_review", {
    card: item.card.id,
    n: item.n,
    rating,
    retention,
    ...(opts.tookMs != null ? { tookMs: Math.round(opts.tookMs) } : {}),
    before: before ? { due: before.due, lastAt: before.lastAt, reps: before.reps, ...before.fsrs } : null,
    after: { due: next.due, reps: next.reps, ...next.fsrs },
  });
  return row;
}

/** Puts a prompt back to new (Undo of an answer restores the previous row instead). */
export async function restoreState(previous: CardStateEntity | undefined, id: string) {
  const now = (await cardRow(id)) as CardStateEntity | undefined;
  if (!now) return;
  await putCardRows([previous ? { ...now, data: previous.data, deleted: previous.deleted } : { ...now, deleted: 1 }]);
}

/** "10m", "4d", "3mo", "1.2y": how far away a due time is. */
export function formatInterval(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min}m`;
  const h = min / 60;
  if (h < 24) return `${Math.round(h)}h`;
  const d = h / 24;
  if (d < 30) return `${Math.round(d)}d`;
  if (d < 365) return `${Math.round(d / 30)}mo`;
  return `${(d / 365).toFixed(1).replace(/\.0$/, "")}y`;
}

// ── Chat context ─────────────────────────────────────────────────────────────────────────────

/** The fields of a card the AI reads and writes in cards.json. */
export interface CardJson {
  id?: string;
  type?: "basic" | "cloze";
  front?: string;
  back?: string;
  concept?: string;
  source?: { quote: string; cite?: string };
  tags?: string[];
  /** Only in out/cards.json: remove this card. */
  delete?: boolean;
}

const cardJson = (c: CardEntity): CardJson => ({
  id: c.id,
  type: c.data.type,
  front: c.data.front,
  back: c.data.back,
  ...(c.data.concept ? { concept: c.data.concept } : {}),
  ...(c.data.source ? { source: c.data.source } : {}),
  ...(c.data.tags?.length ? { tags: c.data.tags } : {}),
});

export interface CardBundleInput {
  deckTitle: string;
  cards: CardEntity[];
  current: CardEntity | null;
  /** Where the cards came from, as Markdown: the notebook's sections (page text and typed notes). */
  notes?: string;
  /** What the course's dialogues recorded (lib/study.ts studyForCards): gaps, misconceptions, questions. */
  study?: string;
  allowEdits: boolean;
}

/** The files a card chat turn sends: README.md, cards.md (read by the AI) and cards.json. */
export function cardBundle(input: CardBundleInput) {
  const { cards, current } = input;
  const md = [`# Cards: ${input.deckTitle}`, `${cards.length} card${cards.length === 1 ? "" : "s"}.`];
  if (current) md.push("## The card on screen", cardMarkdown(current));
  const others = cards.filter((c) => c.id !== current?.id);
  if (others.length) md.push(current ? "## The other cards" : "## The cards", ...others.map(cardMarkdown));
  const files: { path: string; mime: "text/markdown" | "application/json"; text: string }[] = [
    { path: "README.md", mime: "text/markdown", text: cardReadme(input.allowEdits, !!input.notes) },
    { path: "cards.md", mime: "text/markdown", text: md.join("\n\n") + "\n" },
    { path: "cards.json", mime: "application/json", text: JSON.stringify({ cards: cards.map(cardJson) }, null, 2) + "\n" },
  ];
  if (input.notes) files.push({ path: "notebook.md", mime: "text/markdown", text: input.notes });
  if (input.study) files.push({ path: "study.md", mime: "text/markdown", text: input.study });
  return files;
}

function cardMarkdown(c: CardEntity) {
  const lines = [`### Card \`${c.id}\` (${c.data.type})`, "**Front**", c.data.front || "_(empty)_"];
  if (c.data.back || c.data.type === "basic") lines.push(c.data.type === "cloze" ? "**Extra**" : "**Back**", c.data.back || "_(empty)_");
  if (c.data.source?.quote) lines.push(`> ${c.data.source.quote.replace(/\n/g, "\n> ")}${c.data.source.cite ? `\n> — ${c.data.source.cite}` : ""}`);
  if (c.data.concept) lines.push(`Concept: ${c.data.concept}`);
  if (c.data.suspended) lines.push("_Suspended: not reviewed._");
  return lines.join("\n\n");
}

function cardReadme(allowEdits: boolean, notes: boolean) {
  const lines = [
    "# padSync cards",
    "",
    "Flashcards I review with spaced repetition. Files in this folder:",
    "- `cards.md`: the cards, the one on my screen first.",
    "- `cards.json`: the same cards as data, each with its `id`.",
    notes ? "- `notebook.md`: the notebook these cards are for (its page text and my typed notes; handwriting is not included)." : null,
    "",
    "Card format: `type` is `basic` (front asks, back answers) or `cloze` (front is the text with Anki deletions `{{c1::answer}}` or `{{c1::answer::hint}}`; each number is asked separately; back is optional extra). Text is Markdown with LaTeX (`$…$`, `$$…$$`); inline SVG is allowed. `source` is `{ quote, cite }`: the passage the card is based on, quoted exactly.",
    "Good cards ask one thing, need recall rather than recognition, and keep the quote they came from.",
  ].filter((l): l is string => l !== null);
  if (allowEdits) {
    lines.push(
      "",
      "Changing cards:",
      "- Do not edit these files in place. To change, add or delete cards, write `out/cards.json` as `{ \"cards\": [...] }` with only the cards that change: keep `id` for a changed card and include only the fields that change; leave `id` out for a new card; `{ \"id\": \"…\", \"delete\": true }` removes one. Merging two cards is one changed card and one deleted.",
      "- I review the changes before anything is saved. Say in your answer what you changed.",
    );
  }
  return lines.join("\n") + "\n";
}

export interface CardChange {
  kind: "add" | "update" | "delete";
  id?: string;
  before?: CardData;
  data: Partial<CardData>;
}

/** Reads out/cards.json against the cards as stored now. Unknown ids and bad entries are problems, not changes. */
export function parseCardChanges(text: string, cards: Map<string, CardEntity>): { changes: CardChange[]; problems: string[] } {
  const problems: string[] = [];
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { changes: [], problems: ["cards.json is not valid JSON."] };
  }
  const list = Array.isArray(raw) ? raw : (raw as { cards?: unknown })?.cards;
  if (!Array.isArray(list)) return { changes: [], problems: ["cards.json has no cards list."] };
  const changes: CardChange[] = [];
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  list.forEach((item, i) => {
    if (!item || typeof item !== "object") return void problems.push(`Entry ${i + 1} is not an object.`);
    const o = item as Record<string, unknown>;
    const data: Partial<CardData> = {};
    if (o.type === "basic" || o.type === "cloze") data.type = o.type;
    for (const k of ["front", "back", "concept", "why"] as const) if (str(o[k]) !== undefined) data[k] = str(o[k]);
    const src = o.source as Record<string, unknown> | undefined;
    if (src && typeof src === "object" && str(src.quote)) data.source = { quote: str(src.quote)!, ...(str(src.cite) ? { cite: str(src.cite) } : {}) };
    if (Array.isArray(o.tags)) data.tags = o.tags.filter((t): t is string => typeof t === "string");
    const id = str(o.id);
    if (id) {
      const card = cards.get(id);
      if (!card) return void problems.push(`Entry ${i + 1}: no card with id ${id}.`);
      if (o.delete === true) changes.push({ kind: "delete", id, before: card.data, data: {} });
      else if (Object.keys(data).length) changes.push({ kind: "update", id, before: card.data, data });
      return;
    }
    if (!data.front?.trim()) return void problems.push(`Entry ${i + 1}: a new card needs a front.`);
    changes.push({ kind: "add", data });
  });
  return { changes, problems };
}

/** Saves picked changes. New cards go into `notebookId`; nothing is deleted outright (soft delete). */
/** `addIds`: the ids new cards get, by change (else random): the same proposal added twice is one card. */
export async function applyCardChanges(changes: CardChange[], notebookId: string, sectionId = "", addIds?: (string | undefined)[]) {
  const ids = changes.filter((c) => c.id).map((c) => c.id!);
  const rows = new Map(((await Promise.all(ids.map(cardRow))).filter(Boolean) as Entity[]).map((r) => [r.id, r as CardEntity]));
  const out: CardEntity[] = [];
  for (const [i, c] of changes.entries()) {
    if (c.kind === "add") out.push(newCard(notebookId, sectionId, c.data, addIds?.[i]));
    else {
      const row = rows.get(c.id!);
      if (!row) continue;
      if (c.kind === "delete") out.push({ ...row, deleted: 1 });
      else {
        const data = { ...row.data, ...c.data };
        if (!c.data.type && c.data.front !== undefined) data.type = clozeNumbers(data.front).length ? "cloze" : row.data.type;
        out.push({ ...row, data });
      }
    }
  }
  // A quote from the course's Reference opens at its source (FT-017).
  await anchorQuotes(out, notebookId).catch(() => {});
  await putCardRows(out);
  if (out.length) await logCardEvent(notebookId, null, "cards_apply", { added: changes.filter((c) => c.kind === "add").length, updated: changes.filter((c) => c.kind === "update").length, deleted: changes.filter((c) => c.kind === "delete").length });
  return out.length;
}

/** The proposals of one returned out/cards.json already applied on this device, by index. */
export type ProposalReceipt = Record<number, { kind: CardChange["kind"]; cardId?: string; at: number }>;
const receiptKey = (jobId: string) => `cards.proposal.${jobId}`;

export const readProposalReceipt = async (jobId: string): Promise<ProposalReceipt> => (await getMeta<ProposalReceipt>(receiptKey(jobId))) ?? {};

/** The id a card added by proposal `index` of job `jobId` gets: applying it again writes the same card. */
export const proposalCardId = (jobId: string, index: number) => `card-${jobId}-${index}`;

/**
 * Applies proposals of one returned cards.json (`index`: its place in the file) once each: those
 * already applied on this device (the receipt) are skipped, and an added card's id comes from the
 * job and index, so even a retry after a crash between the cards and the receipt adds nothing
 * twice. Returns the rows written.
 */
export async function applyCardProposals(jobId: string, proposals: { index: number; change: CardChange }[], notebookId: string, sectionId = "") {
  const receipt = await readProposalReceipt(jobId);
  const todo = proposals.filter((p) => !receipt[p.index]);
  if (!todo.length) return 0;
  const addIds = todo.map((p) => (p.change.kind === "add" ? proposalCardId(jobId, p.index) : undefined));
  const n = await applyCardChanges(todo.map((p) => p.change), notebookId, sectionId, addIds);
  const at = Date.now();
  const next: ProposalReceipt = { ...(await readProposalReceipt(jobId)) };
  for (const [k, p] of todo.entries()) next[p.index] = { kind: p.change.kind, ...(addIds[k] ? { cardId: addIds[k] } : p.change.id ? { cardId: p.change.id } : {}), at };
  await setMeta(receiptKey(jobId), next);
  return n;
}

// Where cards the AI adds go: the card view says which notebook (and section) it is showing, so a
// reviewed out/cards.json lands there, even when the chat's reply is applied later.
let target = { notebookId: "", sectionId: "" };
export const setCardTarget = (t: { notebookId: string; sectionId: string }) => void (target = t);
export const cardTarget = () => target;

/** Gives each card quoting the course's Reference an anchor to that passage's source (FT-017). */
async function anchorQuotes(cards: CardEntity[], notebookId: string) {
  const todo = cards.filter((c) => !c.deleted && c.data.source?.quote && !c.data.source.anchor);
  if (!todo.length) return;
  const { courseOf } = await import("./study");
  const { courseSources } = await import("./sources");
  const { anchorForQuote } = await import("./citations");
  const course = await courseOf(notebookId);
  const sections = (await db.entities.where("[notebookId+kind]").equals([notebookId, "section"]).toArray()) as SectionEntity[];
  const bodies = sections.filter((s) => !s.deleted && s.data.html?.body).map((s) => s.data.html!.body);
  if (!bodies.length) return;
  const sources = course ? (await courseSources(course.id)).map((s) => ({ id: s.id, path: s.data.path })) : [];
  for (const c of todo) {
    const anchor = anchorForQuote(c.data.source!.quote, c.data.source!.cite, bodies, { course: course?.data.course?.code, sources });
    if (anchor) c.data = { ...c.data, source: { ...c.data.source!, anchor } };
  }
}
