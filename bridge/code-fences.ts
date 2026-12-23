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
