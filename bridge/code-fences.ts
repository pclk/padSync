// One reading of fenced Markdown for the page, the prose checks and the length limits.
// Keep the raw text for the writer's citations and the literal contents for <pre><code>.
type Part = { raw: string; code?: string };

export function fenceParts(text: string): Part[] {
  const parts: Part[] = [];
  let start = 0, content = 0, marker = "";
  const close = (end: number, next: number) => {
    parts.push({ raw: text.slice(start, next), code: text.slice(content, end).replace(/\r?\n$/, "") });
    start = next;
    marker = "";
  };
  for (const m of text.matchAll(/^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [line, run, info] = m;
    const end = m.index + line.length;
    if (marker) {
      // Shorter runs and the other kind of fence are literal code.
      if (run.startsWith(marker) && !info.trim()) close(m.index, end);
    } else if (!(run[0] === "`" && info.includes("`")) && end < text.length) {
      if (m.index > start) parts.push({ raw: text.slice(start, m.index) });
      start = m.index;
      content = end + (text.startsWith("\r\n", end) ? 2 : 1);
      marker = run;
    }
  }
  if (marker) close(text.length, text.length);
  if (start < text.length) parts.push({ raw: text.slice(start) });
  return parts;
}

/** Keep offsets for cuts. For prose checks leave each passage on its own. */
export const proseOnly = (text: string, keepOffsets = false) =>
  fenceParts(text).map(({ raw, code }) => code === undefined ? raw : keepOffsets ? "\uFFFC".repeat(raw.length) : "\n").join("");

/** A text's length with each run of white space counted once: a program's indents don't use up a limit meant for words. */
export const flatLength = (text: string) => text.replace(/\s+/g, " ").length;

/** How a sentence starts when it leans on the one before it. */
const LEANS = /^[*_]{0,3}(?:this|that|these|those|it|its|they|their|both|so|thus|therefore|hence|then|such|otherwise|similarly|likewise|instead|also|but|however|and|or|as a result|in contrast|for (?:example|instance))\b/i;
const BULLET = /^\s*[-*+]\s+/;
const HEADING = /^\s*#{1,6}\s/;

/**
 * A text without the one sentence in it that is wrong, or nothing when the rest may not stand without it. The
 * sentence has to be whole, there once, and in prose: code, a table, a heading, a formula or a numbered step
 * isn't cut into. Neither is a sentence that others point at: one after a colon, or before "This …".
 */
export function withoutSentence(text: string, sentence: string): string | undefined {
  const words = sentence.trim().split(/\s+/);
  if (words.length < 3 || !/[.!?][)"'”’*_`]*$/.test(words.at(-1)!)) return undefined;
  const prose = proseOnly(text, true);
  const found = [...prose.matchAll(new RegExp(words.map((w) => w.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("\\s+"), "g"))];
  if (found.length !== 1) return undefined;
  const from = found[0].index, to = from + found[0][0].length;
  /** What stands before it on its line. */
  const lineStart = prose.lastIndexOf("\n", from - 1) + 1;
  const lead = prose.slice(lineStart, from);
  const linesTouched = prose.slice(lineStart, to);
  if (/^\s*(?:[|>]|#{1,6}\s|\d+[.)]\s)/m.test(linesTouched) || linesTouched.includes("|")) return undefined;
  if (/\\[()[\]]|[$]/.test(found[0][0])) return undefined;
  const alone = !lead.replace(BULLET, "").trim() && !/^[^\S\n]*\S/.test(prose.slice(to));
  const bullet = alone && BULLET.test(lead);
  // A bullet with nothing else in it goes with its sentence.
  const start = bullet ? from - lead.length : from;
  const before = prose.slice(0, start).trimEnd(), next = prose.slice(to).trimStart();
  const last = before.slice(before.lastIndexOf("\n") + 1);
  const closed = (s: string) => s.split(/\\[([]/).length === s.split(/\\[)\]]/).length && s.split("`").length % 2 === 1;

  if (lead.replace(BULLET, "").trim() && !/[.!?][)"'”’*_`]*\s+$/.test(lead)) return undefined;
  if (!/^(?:\s|$)/.test(prose.slice(to)) || !closed(prose.slice(0, from)) || !closed(found[0][0])) return undefined;
  if (/^[*_]{0,3}[a-z]/.test(next) || LEANS.test(next.replace(BULLET, ""))) return undefined;
  if (before.endsWith(":") && !(bullet && BULLET.test(next))) return undefined;
  if (HEADING.test(last) && (!next || HEADING.test(next))) return undefined;

  const above = /\s*$/.exec(text.slice(0, start))![0], below = /^\s*/.exec(text.slice(to))![0];
  const lines = (s: string) => s.split("\n").length;
  const gap = lines(above) > lines(below) ? above : lines(below) > 1 ? below : " ";
  const rest = (text.slice(0, start).trimEnd() + gap + text.slice(to).trimStart()).trim();
  const left = proseOnly(rest, true);
  return left.includes("\uFFFC") || left.split("\n").some((l) => !HEADING.test(l) && l.trim().split(/\s+/).length > 3) ? rest : undefined;
}

const FENCE_LINE = /^[ \t]*(?:`{3,}|~{3,})/m;

/** Lines of code out of a text, in a fence, without the indent they all share. */
function fenced(text: string, from: number, to: number) {
  // A passage starts at its first word: that line's indent is part of the code too.
  const line = text.lastIndexOf("\n", from - 1) + 1;
  const whole = !text.slice(line, from).trim();
  const lines = text.slice(whole ? line : from, to).split("\n").map((l) => l.trimEnd());
  // A first line cut part-way has no indent to go by.
  const indents = lines.slice(whole ? 0 : 1).filter(Boolean).map((l) => l.search(/\S/));
  const left = indents.length ? Math.min(...indents) : 0;
  const code = lines.map((l, i) => (i || whole ? l.slice(left) : l)).join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+|\n+$/g, "");
  const marker = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${marker}\n${code}\n${marker}`;
}

/**
 * Cuts passages out of a file's text with its program code in fences. `pieces` are where each piece of code
 * starts and ends in the text, in order. A passage without code gives nothing, and neither does one whose own
 * words would read as a fence.
 */
export function codeFencer(text: string, pieces: [number, number][]) {
  return (start: number, end: number): string | undefined => {
    const code = pieces.map(([from, to]) => [Math.max(from, start), Math.min(to, end)]).filter(([from, to]) => text.slice(from, to).trim());
    const parts: string[] = [];
    let at = start;
    for (const [from, to] of [...code, [end, end]]) {
      const words = text.slice(at, from).trim();
      if (FENCE_LINE.test(words)) return undefined;
      if (words) parts.push(words);
      if (from < to) parts.push(fenced(text, from, to));
      at = to;
    }
    return code.length ? parts.join("\n\n") : undefined;
  };
}
