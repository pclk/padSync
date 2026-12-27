// The pages' semantic tree (plan 4.7, native app plan §6.4). The pipeline's pages
// (bridge/pages.ts) are built as this tree in one deterministic traversal, and everything else is
// derived from it: the HTML (toHtml, byte for byte what the pages were before), the text the AI
// reads (semanticText) and the semantics a native client keeps (semanticOf): which words are a
// source's and which the AI wrote, every source a claim rests on, where a problem and its solution
// come from, what is folded away, a clip's time and Lectern link. The HTML only carries these as
// data-* hooks; a reader of the HTML would have to guess them back. Erasable TypeScript only (see
// lib.ts).

/** What a piece of the page is. Text is the piece's own words in Markdown + LaTeX, not HTML. */
export type Sem =
  | { k: "section"; concept: string; title: string }
  | { k: "heading"; level: 2 | 3; text: string }
  /** Scaffolding: crumbs, labels, the key, prompts to write on the pad, cross-links. */
  | { k: "frame"; text: string; missing?: string[] }
  /** The AI's words, and every source they rest on (removing any one of them removes the claim). */
  | { k: "claim"; role: ClaimRole; text: string; sources: string[]; units: string[]; refs: string[] }
  /** A source's words, as they are. */
  | { k: "quote"; unit: string; source: string; cite: string; text: string; title?: string; why?: string; alsoIn?: string[] }
  /** A lecture recording's words (tidied; the verbatim transcript is folded under it). */
  | { k: "clip"; unit: string; source: string; cite: string; text: string; t: number; tEnd?: number; watch?: string; title?: string; why?: string; alsoIn?: string[] }
  | { k: "figure"; unit: string; source: string; cite: string; caption: string }
  | { k: "problem"; unit: string; source: string; cite: string; title: string; text: string; marks?: number; pastYear?: boolean; practice?: { via: string; kind: string; week?: number } }
  /** A problem's solution, folded; `source` when it came from a paired answer file. */
  | { k: "solution"; cite: string; text: string; open: boolean; source?: string }
  /** Something folded away: a hint, an answer, a sentence's source, more sources, how the section was made, a clip as said. */
  | { k: "disclosure"; role: "hint" | "answer" | "more" | "made" | "verbatim" | "source"; summary: string; open: boolean; text?: string }
  /** Pieces side by side (a comparison). */
  | { k: "columns" }
  | { k: "question"; role: "recall" | "predict" | "refresh"; text: string }
  | { k: "conceptMap"; here: string[]; before: string[] }
  /** Room the app fills from the student's own record (their questions). */
  | { k: "slot"; concept: string; text: string }
  /** The student's own block (For you): a refresh that changes only this applies without a preview. */
  | { k: "personal"; basis: { kind: string; text: string }[] };

export type ClaimRole = "say" | "pitfall" | "lead" | "watchfor" | "answer" | "summary";

export type Attrs = Record<string, string | number | boolean | undefined>;

/** An element of the page; a string child is HTML already escaped. */
export interface PageEl {
  tag: string;
  attrs: Attrs;
  children: PageNode[];
  sem?: Sem;
}

export type PageNode = PageEl | string;

export type Child = PageNode | Child[] | false | null | undefined;

const VOID = new Set(["img", "br", "hr", "meta"]);

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function flat(children: Child[], out: PageNode[] = []): PageNode[] {
  for (const c of children) {
    if (c === false || c === null || c === undefined || c === "") continue;
    if (Array.isArray(c)) flat(c, out);
    else out.push(c);
  }
  return out;
}

/** An element; attributes keep their order, `false`/`undefined` ones are left out, `true` is bare. */
export function h(tag: string, attrs: Attrs | null, ...children: Child[]): PageEl {
  return { tag, attrs: attrs ?? {}, children: flat(children) };
}

/** The same element, marked with what it is. */
export const mark = (el: PageEl, sem: Sem): PageEl => ({ ...el, sem });

/** `items` with `sep` between them (as `join` does for strings). */
export function joined(items: Child[], sep: string): PageNode[] {
  const out: Child[] = [];
  items.forEach((x, i) => {
    if (i) out.push(sep);
    out.push(x);
  });
  return flat(out);
}

export function toHtml(n: PageNode | PageNode[]): string {
  if (Array.isArray(n)) return n.map(toHtml).join("");
  if (typeof n === "string") return n;
  let attrs = "";
  for (const [k, v] of Object.entries(n.attrs)) {
    if (v === undefined || v === false) continue;
    attrs += v === true ? ` ${k}` : ` ${k}="${esc(String(v))}"`;
  }
  return VOID.has(n.tag) ? `<${n.tag}${attrs}>` : `<${n.tag}${attrs}>${n.children.map(toHtml).join("")}</${n.tag}>`;
}

// ---------------------------------------------------------------------------------------------
// The semantics a client keeps: the marked pieces only, nested as on the page.

export type SemNode = Sem & { children?: SemNode[] };

export interface PageSemantic {
  version: 1;
  concept: string;
  title: string;
  nodes: SemNode[];
  /** The section as the AI reads it (semanticText), kept so every client uses the same words. */
  text: string;
}

function collect(n: PageNode, out: SemNode[]) {
  if (typeof n === "string") return;
  if (!n.sem) {
    for (const c of n.children) collect(c, out);
    return;
  }
  const kids: SemNode[] = [];
  for (const c of n.children) collect(c, kids);
  out.push(kids.length ? { ...n.sem, children: kids } : { ...n.sem });
}

/** A section's semantics, from its tree (the section element). */
export function semanticOf(section: PageEl): PageSemantic {
  const nodes: SemNode[] = [];
  for (const c of section.children) collect(c, nodes);
  const head = section.sem?.k === "section" ? section.sem : { concept: "", title: "" };
  const sem: PageSemantic = { version: 1, concept: head.concept, title: head.title, nodes, text: "" };
  sem.text = semanticText(sem);
  return sem;
}

export const quoted = (text: string) => text.trim().split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n");

function textOf(n: SemNode, out: string[]) {
  const kids = () => n.children?.forEach((c) => textOf(c, out));
  switch (n.k) {
    case "section":
      out.push(`## ${n.title}`);
      return kids();
    case "heading":
      out.push(`${n.level === 2 ? "##" : "###"} ${n.text}`);
      return;
    case "frame":
      out.push(n.text);
      return kids();
    case "claim":
      out.push(`[Written by AI${n.refs.length ? ` from ${n.refs.join("; ")}` : ""}] ${n.role === "pitfall" ? "Watch out: " : ""}${n.text}`);
      return;
    case "quote":
    case "clip": {
      const head = [n.title ? `**${n.title}**` : "", n.why ? `(${n.why})` : ""].filter(Boolean).join(" ");
      if (head) out.push(head);
      const where = n.k === "clip" ? `${n.cite} (lecture transcript)` : n.cite;
      out.push(`${quoted(n.text)}\n> — ${where}${n.alsoIn?.length ? `; also in ${n.alsoIn.join("; ")}` : ""}`);
      return kids();
    }
    case "figure":
      out.push(`[Figure${n.caption ? `: ${n.caption}` : ""} — ${n.cite}]`);
      return kids();
    case "problem": {
      // The title already says marks and "past year".
      const tag = n.practice ? `practice, ${n.practice.kind}${n.practice.week !== undefined ? `, week ${n.practice.week}` : ""}` : "";
      out.push(`**Problem: ${n.title}**${tag ? ` (${tag})` : ""}\n${quoted(n.text)}\n> — ${n.cite}`);
      return kids();
    }
    case "solution":
      out.push(`[Folded: ${n.open ? "Worked solution" : "Solution"}]\n${quoted(n.text)}\n> — ${n.cite}`);
      return;
    case "disclosure":
      out.push(`[Folded: ${n.summary}]${n.text ? `\n${quoted(n.text)}` : ""}`);
      kids();
      out.push(`[End of folded: ${n.summary}]`);
      return;
    case "columns":
      return kids();
    case "question":
      out.push(`${n.role === "predict" ? "Guess before the lecture" : "Question"}: ${n.text}`);
      return kids();
    case "conceptMap":
      out.push(`[Concept map. This week: ${n.here.join("; ")}${n.before.length ? `. Builds on: ${n.before.join("; ")}` : ""}]`);
      return;
    case "slot":
      out.push(n.text);
      return;
    case "personal":
      out.push(`[For you, from my dialogues${n.basis.length ? `: ${n.basis.map((b) => `${b.kind}: ${b.text}`).join("; ")}` : ""}]`);
      kids();
      out.push("[End of For you]");
      return;
  }
}

const rests = (n: Sem, source: string) =>
  ("source" in n && n.source === source) || (n.k === "claim" && n.sources.includes(source));

/** The semantics without what rests on `source` (it was removed: src/lib/sources.ts removeSource). */
export function withoutSourceSemantic(sem: PageSemantic, source: string): PageSemantic {
  const keep = (ns: SemNode[]): SemNode[] =>
    ns.filter((n) => !rests(n, source)).map((n) => (n.children ? { ...n, children: keep(n.children) } : n));
  const next = { ...sem, nodes: keep(sem.nodes) };
  return { ...next, text: semanticText(next) };
}

/** The section as the AI reads it: Markdown + LaTeX, sources quoted and named, the AI's words marked. */
export function semanticText(sem: Pick<PageSemantic, "title" | "nodes">): string {
  const out: string[] = [];
  for (const n of sem.nodes) textOf(n, out);
  if (!out.length && sem.title) out.push(`## ${sem.title}`);
  return out.join("\n\n");
}
