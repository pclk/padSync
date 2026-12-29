import { createHash } from "node:crypto";
import type { Unit } from "./pipeline.ts";

export type PageLayout = { digest: string; cut?: number; prefix?: string };
export type PageEntry = { key: string; units: Unit[]; transcript?: string; neighbours?: string };
const flat = (s: string) => s.trim().replace(/\s+/g, " ");
export const pageHash = (objects: unknown[]) => createHash("sha256").update(JSON.stringify(objects)).digest("hex");

// The visible page, text layer and reading context must agree. Don't trust just a
// text match for slides, where an equation or an annotation may be an image.
export function pageKeys(layouts: Record<number, PageLayout>, pages: string[], input: string, week: number, scanned: Set<number>, figures?: number[]) {
  const keys = new Map<number, string>();
  for (const [index, layout] of Object.entries(layouts)) {
    const n = Number(index);
    if (layout.digest && pages[n-1]?.trim()) keys.set(n, pageHash([
      "page-v1", input, week, layout.digest, pages[n-1], scanned.has(n), figures?.[n-1],
    ]));
  }
  return keys;
}

export function neighbours(keys: Map<number, string>, n: number) {
  return pageHash([keys.get(n-1), keys.get(n+1)]);
}

// A solution that continues onto another page or a passage spanning a page break
// must be read together next time. Never reuse an uncertain image as text.
export function pageEntry(keys: Map<number, string>, n: number, units: Unit[], text: string, transcript: boolean) {
  const key = keys.get(n);
  const local = units.filter(u => u.page === n);
  if (!key || !local.length || !text.trim() || local.some(u => u.originalPage || u.solutionPage || u.kind === "figure" ||
      !flat(text).includes(flat(u.quote)) || u.solution && !flat(text).includes(flat(u.solution)))) return;
  // A sheet of complete, unanswered prompts can stand alone. Keep context
  // for working, continuations, and any unaccounted text after a question.
  const selfContained = local.every(u => u.kind === "problem" && !u.solution && /[.?!]$/.test(u.quote.trim())) &&
    local.some(u => flat(text).endsWith(flat(u.quote)));
  return { key, units: local, transcript: transcript ? text : undefined,
    neighbours: !selfContained && local.some(u => u.kind !== "passage") ? neighbours(keys, n) : undefined };
}

// Only strip a prefix agreed on by both PDF extractors and separated by white
// space. The model still has to read the complete remaining maths independently.
export function prosePrefix(layout: PageLayout | undefined, text: string) {
  if (!layout?.cut || !layout.prefix || layout.cut > .78 || layout.cut < .2) return "";
  const prefix = flat(layout.prefix);
  if (prefix.length < 65 || !/^[A-Za-z\s,.:;?!’'“”()-]+$/.test(prefix)) return "";
  let body = "";
  for (const line of text.split("\n")) {
    body += line + "\n";
    if (flat(body) === prefix && text.slice(body.length).trim().length >= 12) return body;
    if (flat(body).length >= prefix.length) break;
  }
  return "";
}
