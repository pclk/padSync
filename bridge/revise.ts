// Revising a saved lesson (docs/developer/10-courses-and-pipeline.md, "Revise, or rewrite from scratch"): the
// writer sees the lesson with its blocks numbered, its slides and what you asked for, and sends back
// only the blocks that change. Everything else stays word for word. A new block that cites nothing
// or fails its check never takes the place of an old one. Erasable TypeScript only (see lib.ts).

import type { Block, Composed, Said } from "./compose.ts";

export interface Revision {
  /** What to change, in the student's words. */
  instruction: string;
  /** Only these topics' sections; absent: the whole week's lesson. */
  concepts?: string[];
}

type Entry = Record<string, unknown>;
type Recall = Composed["recall"][number];
const list = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
const row = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Entry;

/** A saved section as its writer wrote it: short ids instead of unit ids, blocks and questions numbered. */
export function sectionDraft(c: Composed & { title?: string; topics?: string[] }, short: Map<string, string>): Entry {
  const cite = (ids: string[]) => ids.flatMap((id) => short.get(id) ?? []);
  const said = (s: Said) => ({ ...s, cite: cite(s.cite) });
  const asked = ({ q, text, ...s }: Recall) => ({ q, a: text, ...s, cite: cite(s.cite) });
  return {
    ...(c.title ? { title: c.title } : {}), ...(c.topics ? { concepts: c.topics } : {}),
    body: c.body.map((b, n) => ({
      n, ...("cite" in b ? said(b) : b), t: b.t,
      ...(b.t === "show" || b.t === "example" ? { id: short.get(b.id) ?? "not attached" } : {}),
      ...(b.t === "compare" ? { ids: cite(b.ids) } : {}),
    })),
    recall: c.recall.map((r, n) => ({ n, ...asked(r) })),
    ...(c.preview ? { preview: said(c.preview) } : {}),
    ...(c.prequestion ? { prequestion: asked(c.prequestion) } : {}),
    ...(c.watch ? { watch: said(c.watch) } : {}),
  };
}

export function revisePrompt(file: string, draft: string, name: string) {
  return [
    "",
    `This is a revision of a lesson you already wrote. In \`${draft}\`, \`asked\` is what the student wants changed, and \`sections\` is the saved lesson with its blocks and recall questions numbered by \`n\`. \`others\` names sections that stay as they are. \`${file}\` has the topics.`,
    "Make the change the student asked for, wherever it applies, following every rule above. Change nothing else. Everything you don't send stays word for word, so never send a block back unchanged.",
    "For each section that changes:",
    "- `body`: the new blocks. Each has `at`, the `n` of the block it goes before (leave `at` out for the end), and `instead: true` when it takes that block's place. Several blocks can take one block's place.",
    "- `recall`: new questions, with `at` and `instead` in the same way.",
    "- `remove` and `removeRecall`: the `n` of blocks or questions to take out with nothing in their place.",
    "- `preview`, `prequestion`, `watch`, `title`: only to replace them. The first three are what the Overview shows before class.",
    "Leave out a section that needs no change. If the sources can't support part of what was asked, do the rest and say what is missing, in a sentence, in a top-level `note`.",
    `Write \`out/composed.json\`: \`{ "${name}": { "body": [ {"at":3,"instead":true,"t":"say","text":"…","cite":["s1"]} ], "remove": [5] }, "note": "…" }\`.`,
  ].join("\n");
}

/** A new block or question and its place; `made` is what the checks left of it. */
export interface Piece<T> { at: number; instead: boolean; raw: Entry; made?: T }

export interface SectionEdits {
  body: Piece<Block>[];
  recall: Piece<Recall>[];
  remove: number[];
  removeRecall: number[];
  /** preview, prequestion and watch, as sent. */
  fields: Entry;
  title?: string;
}

/** What the writer sent for one section, or nothing if it leaves the section alone. */
export function readEdits(raw: unknown, old: Composed): SectionEdits | undefined {
  const r = row(raw);
  const places = <T,>(v: unknown, size: number) => list(v).map((x): Piece<T> => {
    const { at, instead, n: _, ...block } = row(x);
    void _;
    const place = Number.isInteger(at) && (at as number) >= 0 && (at as number) < size ? (at as number) : size;
    return { at: place, instead: instead === true && place < size, raw: block };
  });
  const numbers = (v: unknown, size: number) => [...new Set(list(v).filter((n): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) < size))];
  const body = places<Block>(r.body, old.body.length);
  // A heading claims nothing: it goes with what it introduces.
  for (const [i, p] of body.entries()) if (!list(p.raw.cite).length && isHeading(p.raw)) {
    const under = body.slice(i + 1).find((x) => x.at === p.at && list(x.raw.cite).length);
    if (under) p.raw.cite = list(under.raw.cite).slice(0, 1);
  }
  const edits: SectionEdits = {
    body, recall: places<Recall>(r.recall, old.recall.length),
    remove: numbers(r.remove, old.body.length), removeRecall: numbers(r.removeRecall, old.recall.length),
    fields: Object.fromEntries((["preview", "prequestion", "watch"] as const).flatMap((k) => (r[k] ? [[k, r[k]]] : []))),
    ...(typeof r.title === "string" && r.title.trim() ? { title: r.title.replace(/\s+/g, " ").trim().slice(0, 200) } : {}),
  };
  return edits.body.length || edits.recall.length || edits.remove.length || edits.removeRecall.length || Object.keys(edits.fields).length || edits.title ? edits : undefined;
}

const isHeading = (b: Entry | Block) => b.t === "say" && typeof b.text === "string" && /^#{1,6} [^\n]+$/.test(b.text.trim());

/**
 * The saved list with the checked pieces in their places. A block is replaced by all of what was
 * written for it or not at all, and nothing is taken out while something new failed its check: what
 * was removed may have been moved into it.
 */
function placed<T>(old: T[], pieces: Piece<T>[], remove: number[]): T[] {
  const swaps = new Set(pieces.filter((p) => p.instead).map((p) => p.at));
  const failed = new Set(pieces.filter((p) => !p.made).map((p) => p.at));
  const gone = new Set([...(failed.size ? [] : remove), ...[...swaps].filter((at) => !failed.has(at))]);
  const at = (i: number) => {
    const made = swaps.has(i) && failed.has(i) ? [] : pieces.filter((p) => p.at === i && p.made).map((p) => p.made!);
    // A heading whose explanation failed has nothing under it.
    return failed.has(i) ? made.filter((b, k) => !isHeading(b as Entry) || made.slice(k + 1).some((x) => !isHeading(x as Entry))) : made;
  };
  return [...old.flatMap((b, i) => [...at(i), ...(gone.has(i) ? [] : [b])]), ...at(old.length)];
}

/** A section with its checked changes. `fields` holds only what passed; `problems` are its unit ids in the evidence. */
export function applyEdits<T extends Composed & { title?: string }>(old: T, edits: SectionEdits, fields: Pick<Composed, "preview" | "prequestion" | "watch">, problems: string[]): T {
  const seen = new Set<string>();
  const body = placed(old.body, edits.body, edits.remove).filter((b) => {
    if (b.t !== "show" && b.t !== "example") return true;
    const what = JSON.stringify([b.t, b.id, b.t === "show" ? b.crop : undefined]);
    return !seen.has(what) && !!seen.add(what);
  });
  // A worked example leaves the practice list, and goes back to it when it's taken out.
  const worked = new Set(body.flatMap((b) => (b.t === "example" ? [b.id] : [])));
  return {
    ...old, ...(edits.title && old.title ? { title: edits.title } : {}), body,
    recall: placed(old.recall, edits.recall, edits.removeRecall),
    problems: [...old.problems.filter((id) => !worked.has(id)), ...problems.filter((id) => !worked.has(id) && !old.problems.includes(id))],
    ...fields,
  };
}
