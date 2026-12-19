import type { CardData, CardEntity } from "./types";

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
  proposalIndex?: number;
  kind: "add" | "update" | "delete";
  id?: string;
  before?: CardData;
  data: Partial<CardData>;
}

/** Reads out/cards.json against the cards as stored now. Unknown ids and bad entries are problems, not changes. */
export function parseCardChanges(text: string, cards: Map<string, CardEntity>, preserveIndex = false): { changes: CardChange[]; problems: string[] } {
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
    const source = preserveIndex ? { proposalIndex: i } : {};
    if (o.type === "basic" || o.type === "cloze") data.type = o.type;
    for (const k of ["front", "back", "concept", "why"] as const) if (str(o[k]) !== undefined) data[k] = str(o[k]);
    const src = o.source as Record<string, unknown> | undefined;
    if (src && typeof src === "object" && str(src.quote)) data.source = { quote: str(src.quote)!, ...(str(src.cite) ? { cite: str(src.cite) } : {}) };
    if (Array.isArray(o.tags)) data.tags = o.tags.filter((t): t is string => typeof t === "string");
    const id = str(o.id);
    if (id) {
      const card = cards.get(id);
      if (!card) return void problems.push(`Entry ${i + 1}: no card with id ${id}.`);
      if (o.delete === true) changes.push({ ...source, kind: "delete", id, before: card.data, data: {} });
      else if (Object.keys(data).length) changes.push({ ...source, kind: "update", id, before: card.data, data });
      return;
    }
    if (!data.front?.trim()) return void problems.push(`Entry ${i + 1}: a new card needs a front.`);
    changes.push({ ...source, kind: "add", data });
  });
  return { changes, problems };
}
