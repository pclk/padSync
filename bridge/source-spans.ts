import { flatLength } from "./code-fences.ts";

// Give long sources local addresses. The model can select a whole passage without
// retyping it. Addresses come from the source buffer, never by parsing its text.
export interface Span {
  page: number;
  text: string;
}
export interface SourcePart {
  from: number;
  text: string;
  spans: Span[];
}

// Split at paragraph or sentence boundaries. Keep whitespace on the left so
// consecutive references concatenate back into the exact original text.
function* blocks(text: string, video: boolean, questions: boolean) {
  // Keep short exercises independently addressable, including the first
  // derivative and second derivative of the same expression.
  if (questions && !video) {
    yield* text.match(/[\s\S]+?(?:\n[ \t]*\n+|$)/g) ?? [];
    return;
  }
  if (video || text.length <= 180) { yield text; return; }
  let start = 0;
  for (const m of text.matchAll(/\n[ \t]*\n+|[.!?][”’"')\]]?\s+|\n/g)) {
    const end = m.index + m[0].length;
    if (end - start < 70 || (m[0] === "\n" && end - start < 160)) continue;
    yield text.slice(start, end);
    start = end;
  }
  if (start < text.length) yield text.slice(start);
}

export function addressedParts(pages: string[], included: number[], video: boolean, size: number, questions = false): SourcePart[] {
  if (!Number.isSafeInteger(size) || size < 128) throw new RangeError("Source part is too small");
  const parts: SourcePart[] = [];
  let part: SourcePart | undefined;
  for (const [index, page] of included.entries()) {
    for (const block of blocks(pages[page], video, questions)) {
      let rest = block;
      do {
        // Long unbroken text is still bounded. Break before a word if possible.
        let end = Math.min(rest.length, size - 64);
        if (end < rest.length) {
          const space = rest.lastIndexOf(" ", end - 1);
          if (space > end / 2) end = space + 1;
          if (/[\uD800-\uDBFF]/.test(rest[end - 1])) end--;
        }
        const text = rest.slice(0, end);
        rest = rest.slice(end);
        if (!part || part.text.length + text.length + 48 > size) {
          part = { from: index + 1, text: "", spans: [] };
          parts.push(part);
        }
        if (!video && part.spans.at(-1)?.page !== page) part.text += "--- page " + (page + 1) + " ---\n";
        part.spans.push({ page, text });
        part.text += "[" + part.spans.length + "] " + text.trim() + "\n";
      } while (rest);
    }
  }
  return parts;
}

// Permit whitespace differences in a boundary, never guess which occurrence
// was meant. Map offsets back into the unmodified original, including newlines.
function boundary(text: string, value: unknown) {
  if (typeof value !== "string" || value.length > 96) return;
  const phrase = value.trim().replace(/\s+/g, " ");
  if (phrase.length < 6) return;
  const flat = text.replace(/\s+/g, " ");
  const start = flat.indexOf(phrase);
  if (start < 0 || start !== flat.lastIndexOf(phrase)) return;
  const end = start + phrase.length;
  if (flat.length === text.length) return { start, end };
  let before = 0, inside = 0;
  for (const run of text.matchAll(/\s{2,}/g)) {
    const index = run.index - before - inside;
    if (index >= end) break;
    if (index < start) before += run[0].length - 1;
    else inside += run[0].length - 1;
  }
  return { start: start + before, end: end + before + inside };
}

/** `words`, taken from `start` on, with the bold mark right before them when its other half is among them: "**Solution:** …". */
const withBold = (text: string, start: number, words: string) =>
  text.endsWith("**", start) && words.split("**").length % 2 === 0 ? `**${words}` : words;

/** The first and last block a reference names, when both are there. */
function blocksOf(ref: unknown, spans: Span[]) {
  if (!Array.isArray(ref) || (ref.length !== 2 && ref.length !== 4)) return;
  const [a, b] = ref;
  if (Number.isSafeInteger(a) && Number.isSafeInteger(b) && a >= 1 && b >= a && b <= spans.length) return { ref, a: a as number, b: b as number };
}

export function resolveSpan(range: unknown, spans: Span[], max: number) {
  const named = blocksOf(range, spans);
  if (!named) return;
  const { ref, a, b } = named;
  let start = 0, end = spans[b - 1].text.length;
  if (ref.length === 4) {
    const opening = boundary(spans[a - 1].text, ref[2]);
    const closing = boundary(spans[b - 1].text, ref[3]);
    if (!opening || !closing || (a === b && opening.end > closing.start)) return;
    start = opening.start;
    end = closing.end;
  }
  let text = "";
  for (let i = a - 1; i < b; i++) {
    const s = spans[i];
    if (i > a - 1 && s.page !== spans[i - 1].page) {
      if (s.page !== spans[i - 1].page + 1) return;
      text += " ";
    }
    text += s.text.slice(i === a - 1 ? start : 0, i === b - 1 ? end : undefined);
    if (flatLength(text) > max + 128) return;
  }
  const quote = withBold(spans[a - 1].text, start, text.trim());
  if (quote && flatLength(quote) <= max) return { quote, page: spans[a - 1].page };
}

/**
 * Where a range starts when the rest of it can't be used: its closing words aren't there, it is too long, or
 * it skips a page. `words` run from its opening words to the end of its first block (none when those can't be
 * found either), and `sure` are the ones that are certainly in the range.
 */
export function spanStart(range: unknown, spans: Span[]) {
  const named = blocksOf(range, spans);
  if (!named) return;
  const { ref, a, b } = named;
  const { page, text } = spans[a - 1];
  const opening = ref.length === 2 ? { start: 0, end: text.length } : boundary(text, ref[2]);
  if (!opening) return { page, block: text };
  const words = withBold(text, opening.start, text.slice(opening.start));
  return { page, block: text, words, sure: b > a ? words : text.slice(opening.start, opening.end) };
}

// The checked output and cache contract are unchanged. Small inputs can keep
// the literal quote protocol without paying for extra instructions or indices.
export function spanPrompt(p: {
  tree: string; text: string; meta: string; part: number; parts: number; video: boolean; figurePages?: number[];
}) {
  return [
    "Index the teaching material in " + p.text + " for study pages. File details in " + p.meta +
      (p.parts > 1 ? " (part " + p.part + "/" + p.parts + ")" : "") + ". Use only concept IDs from " + p.tree + ", main one first.",
    "Write `out/units.json`:",
    '{"units":[{"kind":"passage","concepts":["C5.1"],"role":"definition","level":"core","title":"Definition 8.3.1","quote":[2,4]},' +
      '{"kind":"problem","concepts":["C5.1","C3.2"],"title":"Tutorial 5 Q2(b)","marks":4,"quote":[5,5],"solution":[6,8]}]}',
    "Use inclusive [first,last] block IDs for quote and solution. [3,3] selects block [3]. One contiguous range per field, max 2400 characters. Never paraphrase, fix errors, join separate excerpts or invent missing text.",
    'To trim a long excerpt, use [first,last,"exact opening words","exact closing words"]. Each phrase must be unique in its boundary block (6–96 characters). For short or ambiguous excerpts, use the full verbatim string without markers.',
    p.video
      ? "Each numbered block is a speech recognition segment. Select self-contained clips of 2–15 sentences explaining a single idea, with a short descriptive title. Skip chatter."
      : "Passage: 1–10 self-contained sentences teaching one idea. Retain each useful explanation, proof, example or alternative perspective.",
    "Passage role: definition, intuition, theorem, proof, worked-example, application, pitfall, notation, motivation, summary or other. Level: first-look, core or deeper.",
    "Problem: one question, splitting subparts testing different concepts. Give its course title, marks if given and pastYear:true for past exams. Keep answers separate, include solution only if provided here. Exercise: code or activity to run or modify.",
    p.figurePages?.length
      ? "Figure: use kind figure, page, short descriptive title, concepts and exact literal caption as quote if present. At most one instructive figure per eligible page: " + p.figurePages.join(",") + "."
      : "",
    'Skip administrative text, headers, contents and boilerplate. Return {"units":[]} if nothing fits.',
  ].filter(Boolean).join("\n");
}
