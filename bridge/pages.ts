// The weekly Overview and Lesson pages (the Lesson's kind is still "reference" in ids and code; plan §6, docs/developer/10-courses-and-pipeline.md), laid out by code from the
// pipeline's units and the model's writing (bridge/compose.ts). The sources are shown as they are;
// the model's words join them, each citing what it rests on, and look different from the sources.
// Without writing (none asked for, or it failed its check) a page shows its sources as they are.
// Every piece carries data-source="<source id>" (a written sentence, every source it cites), so
// removing a source finds it; headings and other scaffolding carry data-frame, so a section with
// only scaffolding left counts as empty (src/lib/sources.ts). Erasable TypeScript only (see lib.ts).

import type { PracticeItem } from "./practice.ts";
import type { Block, Composed, ForYou, Said, WeekComposed } from "./compose.ts";
import type { SourceClass } from "./sources.ts";
import { ROLE_LABELS, type ConceptReport, type WeekReport } from "./report.ts";
import { esc, h, joined, mark, semanticOf, toHtml, type Attrs, type ClaimRole, type Child, type PageEl, type PageNode, type PageSemantic } from "./page-tree.ts";

/** A unit (bridge/pipeline.ts) with the source it came from. */
export interface PageUnit {
  id: string;
  kind: "passage" | "problem" | "exercise" | "figure";
  concepts: string[];
  sourceWeek?: number;
  page?: number;
  quote: string;
  title?: string;
  marks?: number;
  solution?: string;
  /** The solution came from the paired answer file (bridge/pairs.ts). */
  solutionFrom?: { sourceId: string; sourceName: string; page?: number };
  pastYear?: boolean;
  /** What the passage does: definition, intuition, theorem, proof, example, … (the breakdown's call). */
  role?: string;
  level?: string;
  /** The quote is Markdown with LaTeX (a transcribed page), not plain extracted text. */
  md?: boolean;
  /** A recording's clip, in seconds. */
  t?: number;
  /** A clip tidied for reading by the model, checked to only delete words (bridge/clips.ts). */
  readable?: string;
  tEnd?: number;
  /** A figure's picture, or a clip's key frame, as a data:image/jpeg URL. */
  image?: string;
  /** Whole page offered to the study writer. Never an extracted answer. */
  visual?: "question" | "answer" | "page";
  /** The page couldn't be read reliably: its picture is shown instead of the text. */
  originalPage?: boolean;
  /** Where the clip plays in Lectern: /watch/<module>/<id>?t=…, as data-watch (pages can't link out;
   *  padSync's Lecture tab reads it and plays the clip from the Mac). */
  watch?: string;
  /** Near-duplicates folded into this one (bridge/compose.ts clusterUnits). */
  alsoIn?: { id: string; sourceId: string; sourceName: string; page?: number; t?: number }[];
  sourceId: string;
  sourceName: string;
  sourcePath: string;
  sourceClass: SourceClass;
}

interface ConceptNode {
  id: string;
  label: string;
  parent?: string;
  /** Links you approved (src/lib/pipeline.ts suggestedLinks), either way round. */
  related?: string[];
}

/** The concepts linked to this one, whichever side the link was approved on. */
function relatedTo(id: string, tree: Map<string, ConceptNode>) {
  const out = new Set(tree.get(id)?.related ?? []);
  for (const c of tree.values()) if (c.related?.includes(id)) out.add(c.id);
  out.delete(id);
  return [...out].filter((x) => tree.has(x));
}

/** What the week's pages say beyond each concept: what it builds on, and questions from before. */
export interface WeekExtras {
  /** Earlier concepts this week leans on, each with a question to refresh it (from its own writing). */
  buildsOn: { id: string; week: number; q?: string; a?: string; cite?: string[] }[];
  /** A past-year problem of this week, to show where it is heading. */
  heading?: PageUnit;
  /** Problems on earlier concepts, mixed into the review. */
  interleave: PageUnit[];
  /** Per concept of the week: the past papers that ask about it. */
  pastPapers: { id: string; papers: string[] }[];
  /** Per concept of the week: practice from across the course (bridge/practice.ts), in order. */
  practice?: Record<string, PracticeItem[]>;
}

export interface PageContext {
  course: string;
  week: number;
  weekInfo?: { n: number; from?: string; label?: string };
  /** The week's concepts that have units, in tree order. */
  concepts: ConceptNode[];
  tree: Map<string, ConceptNode>;
  /** Units by concept: those mainly about it, then those that also need it. */
  units: Map<string, PageUnit[]>;
  /** The page's meta padsync-doc. */
  doc?: string;
  /** Put pictures on the page (default yes): figures and key frames. */
  pictures?: boolean;
  /** At most this many drawings per section when the week is too big for all of them; the rest are named. */
  drawings?: number;
  /** Drawings the writing cut out of a page (cutKey), as data:image/jpeg URLs. */
  cutouts?: Map<string, string>;
  /** The model's writing for the week (bridge/compose.ts); absent: the sources as they are. */
  writing?: { composed: Map<string, Composed>; week: WeekComposed; rest: Map<string, PageUnit[]>; alsoIn: Map<string, NonNullable<PageUnit["alsoIn"]>> };
  extras?: WeekExtras;
  /** Every unit by id, to find what the writing cites. */
  byId?: Map<string, PageUnit>;
  /** Each concept's place in padSync's priority order (src/lib/priority.ts): the Overview reads in it. */
  priority?: Map<string, { rank: number; level: "high" | "medium" | "low" }>;
  /** What the run made of this week and took out (bridge/report.ts): "How this page was made", "Not in your sources". */
  report?: WeekReport;
  /** Each studied concept's For-you block (bridge/compose.ts writeForYou, plan 2.3). */
  forYou?: Map<string, ForYou>;
}

export { esc };

/** A quote's text as paragraphs: blank lines split them; single line breaks (PDF lines) are spaces. */
export function paragraphs(text: string) {
  return text
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p)}</p>`)
    .join("");
}

/** Code spans, then maths (\[ \], \( \), $$ $$, and $ $ that hugs its content and isn't a price). */
const PROTECTED = /`([^`\n]+)`|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$\$[\s\S]+?\$\$|(?<![\\$])\$(?![\s$])(?:\\\$|[^$\n])+?(?<![\s\\])\$(?!\d)/g;

/** Stands in for a code span or formula while emphasis is read, so bold can run across one. */
const [HELD, HELD_END] = ["\uE000", "\uE001"];

const emphasis = (prose: string) =>
  esc(prose)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(\uE001])\*([^*\n]+)\*(?=[\s).,;:!?\uE000]|$)/g, "$1<em>$2</em>");

/**
 * Inline Markdown: **bold**, *italic*, `code`. Code spans and LaTeX (left for the page's KaTeX)
 * are kept exactly as written, only escaped; emphasis applies to the prose between them.
 */
export function inline(s: string) {
  const held: string[] = [];
  const prose = s.replace(PROTECTED, (m: string, code?: string) => {
    held.push(code !== undefined ? `<code>${esc(code)}</code>` : esc(m));
    return `${HELD}${held.length - 1}${HELD_END}`;
  });
  return emphasis(prose).replace(/\uE000(\d+)\uE001/g, (_, i: string) => held[Number(i)] ?? "");
}

const ORDERED = /^\s*\d+[.)]\s+/;
const UNORDERED = /^\s*[-*•]\s+/;

/** A fenced code block on lines of its own. */
const FENCE = /^[ \t]*```[^\n`]*\n([\s\S]*?)\n?^[ \t]*```[ \t]*$/gm;

const quotedHeading = (html: string) => `<p class="mdh"><strong>${html}</strong></p>`;

/** Markdown as HTML: headings, lists, tables, code blocks, display maths and paragraphs. */
export function markdown(text: string, heading = quotedHeading) {
  const src = text.replace(/\r/g, "");
  let out = "";
  let last = 0;
  for (const m of src.matchAll(FENCE)) {
    out += `${blocks(src.slice(last, m.index), heading)}<pre><code>${esc(m[1])}</code></pre>`;
    last = m.index + m[0].length;
  }
  return out + blocks(src.slice(last), heading);
}

function blocks(text: string, heading: (html: string) => string) {
  const out: string[] = [];
  // A formula set over several lines stays one formula: its lines aren't list items or paragraphs.
  const lines = text.replace(PROTECTED, (m) => m.replace(/\s*\n\s*/g, " ")).split("\n");
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      out.push(heading(inline(h[1])));
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) continue;
        rows.push(lines[i].trim().slice(1, -1).split("|").map((c) => c.trim()));
      }
      out.push(`<table>${rows.map((r, k) => `<tr>${r.map((c) => (k ? `<td>${inline(c)}</td>` : `<th>${inline(c)}</th>`)).join("")}</tr>`).join("")}</table>`);
      continue;
    }
    const item = /^\s*(?:[-*•]|\d+[.)])\s+/;
    if (item.test(line)) {
      // A list keeps its own kind of marker: the other kind starts the next list.
      const ordered = ORDERED.test(line);
      const same = ordered ? ORDERED : UNORDERED;
      const other = ordered ? UNORDERED : ORDERED;
      const items: string[] = [];
      for (; i < lines.length && (same.test(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i]) && !other.test(lines[i]))); i++) {
        if (same.test(lines[i])) items.push(lines[i].replace(same, ""));
        else items[items.length - 1] += ` ${lines[i].trim()}`;
      }
      out.push(`<${ordered ? "ol" : "ul"}>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</${ordered ? "ol" : "ul"}>`);
      continue;
    }
    const para: string[] = [];
    for (; i < lines.length && lines[i].trim() && !/^#{1,6}\s/.test(lines[i]) && !item.test(lines[i]) && !/^\s*\|.*\|\s*$/.test(lines[i]); i++) para.push(lines[i].trim());
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }
  return out.join("");
}

/** 754 → "12:34", 3754 → "1:02:34". */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
}

const pageRef = (name: string, path: string, page?: number) => (page && /\.(pdf|pptx)$/i.test(path || name) ? `, ${/\.pptx$/i.test(path || name) ? "slide" : "p."} ${page}` : "");

/** "Epp ch8.pdf, p. 513", "L09.pptx, slide 12", "L09.mp4, 23:14–25:02"; files without pages are just named. */
const plainCite = (u: PageUnit) =>
  u.t !== undefined ? `${u.sourceName}, ${clock(u.t)}${u.tEnd ? `–${clock(u.tEnd)}` : ""}` : `${u.sourceName}${pageRef(u.sourceName, u.sourcePath, u.page)}`;
const cite = (u: PageUnit) => esc(plainCite(u));

/** The sources named after a claim: a file once, with every page cited, rather than once per page. */
function citeList(units: PageUnit[]) {
  const out = new Map<string, { first: PageUnit; pages: Set<number> }>();
  for (const u of units) {
    const paged = u.t === undefined && !!u.page && !!pageRef(u.sourceName, u.sourcePath, u.page);
    const key = paged ? `${u.sourceId} pages` : plainCite(u);
    const entry = out.get(key) ?? { first: u, pages: new Set<number>() };
    if (paged) entry.pages.add(u.page!);
    out.set(key, entry);
  }
  return [...out.values()].map(({ first, pages }) => {
    const [page, ...more] = [...pages].sort((a, b) => a - b);
    return page ? [plainCite({ ...first, page }), ...more].join(", ") : plainCite(first);
  });
}

/** Course material first (the professor's own notes, slides, problems), textbooks and readings after. */
const OUTSIDE = /(^|\/)(text ?books?|books?|readings?|references?)(\/|$)/i;
const rank = (u: PageUnit) => (OUTSIDE.test(u.sourcePath) ? 2 : u.t !== undefined ? 1 : 0);
/** Written course material, then the lecturer's words, then textbooks and readings. */
export function byPriority(a: PageUnit, b: PageUnit) {
  return rank(a) - rank(b) || a.sourcePath.localeCompare(b.sourcePath) || (a.page ?? a.t ?? 0) - (b.page ?? b.t ?? 0);
}

const head = (title: string, doc: string, width: number) => `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${esc(title)}</title>
<meta name="padsync-doc" content="${esc(doc)}">
<meta name="padsync-width" content="${width}">
<style>${CSS}</style>
</head>
<body>
`;

// ---------------------------------------------------------------------------------------------
// The page as a tree (bridge/page-tree.ts): each piece built once, marked with what it is; the
// HTML, the AI's text and the native semantics all come from it.

/** Scaffolding with its words: `<tag data-frame>`, marked as a frame. */
const frame = (tag: string, attrs: Attrs, text: string, ...children: Child[]) =>
  mark(h(tag, attrs, ...children), { k: "frame", text });

const h3 = (text: string) => mark(h("h3", { "data-frame": true }, esc(text)), { k: "heading", level: 3, text });

const crumbs = (c: ConceptNode, tree: Map<string, ConceptNode>) => {
  const path: string[] = [];
  for (let p = c.parent ? tree.get(c.parent) : undefined, seen = new Set<string>(); p && !seen.has(p.id); p = p.parent ? tree.get(p.parent) : undefined) {
    seen.add(p.id);
    path.unshift(`${p.id} ${p.label}`);
  }
  return path.length ? frame("p", { class: "crumbs", "data-frame": true }, path.join(" › "), esc(path.join(" › "))) : "";
};

const heading = (c: ConceptNode) =>
  mark(h("h2", { "data-frame": true }, `${esc(c.label)} `, h("span", { class: "cid" }, esc(c.id))), { k: "heading", level: 2, text: `${c.label} (${c.id})` });

const problemTitle = (u: PageUnit) => [u.title, u.marks ? `${u.marks} mark${u.marks === 1 ? "" : "s"}` : "", u.pastYear ? "past year" : ""].filter(Boolean).join(" · ");
const problemLine = (u: PageUnit) => esc(problemTitle(u));

const img = (u: PageUnit, alt: string) => (u.image && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(u.image) ? h("img", { src: u.image, alt }) : "");

/** A quote's words: Markdown for a transcribed page, plain paragraphs for extracted text, or the page's picture. */
/** Fillers that carry no meaning in a lecture transcript, as standalone words. */
const FILLERS = /,?\s*\b(?:u+m+|u+h+|e+r+m+|e+r+|a+h+|h+m+|m+h*m+)\b,?/gi;

/**
 * A lecture clip made easier to read: fillers ("um", "uh") and stutters ("the the", "I I") go;
 * nothing with meaning is touched. The quote check and playback keep the words as heard.
 */
export function readable(text: string): string {
  let t = text.replace(FILLERS, " ");
  // A word said twice or three times in a row ("we we", "the the the"), case aside; "that that"
  // and "had had" can be meant.
  t = t.replace(/\b([A-Za-z']+)(?:[\s,]+\1\b)+/gi, (m, w: string) => (/^(that|had)$/i.test(w) ? m : w));
  t = t.replace(/[ \t]{2,}/g, " ").replace(/\s+([,.;:!?])/g, "$1").replace(/,\s*([.;:!?])/g, "$1").replace(/(^|[.!?]\s+),\s*/g, "$1");
  // A sentence that now starts lower-case after a removed filler.
  return t.replace(/(^\s*|[.!?]\s+)([a-z])/g, (_, a: string, b: string) => a + b.toUpperCase()).trim();
}

/** Plain text as `paragraphs` shows it: blank lines split paragraphs, single line breaks are spaces. */
const asShown = (text: string) => text.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n\n");

/** The words a quote shows (the tidied ones, for a clip that has them), for the AI's text. */
function shownText(u: PageUnit) {
  if (u.originalPage) return `(A picture of the page: its maths couldn't be read reliably. See the original on ${plainCite(u)}.)`;
  if (isClip(u)) return asShown(u.readable ?? readable(u.quote));
  return u.md ? u.quote.trim() : asShown(u.quote);
}

function sourceContent(u: PageUnit, pictures: boolean): PageNode[] {
  if (u.originalPage) return [(pictures && img(u, plainCite(u))) || h("p", null, `See the original on ${esc(plainCite(u))}: its maths couldn't be read reliably.`)];
  if (isClip(u)) {
    const easy = u.readable ?? readable(u.quote);
    if (easy !== u.quote.trim()) {
      return [
        h("blockquote", null, paragraphs(easy)),
        "\n",
        mark(h("details", { class: "verbatim" }, h("summary", null, "As said"), h("blockquote", null, paragraphs(u.quote))), { k: "disclosure", role: "verbatim", summary: "As said", open: false, text: asShown(u.quote) }),
      ];
    }
  }
  return [h("blockquote", null, u.md ? markdown(u.quote) : paragraphs(u.quote))];
}

const alsoInList = (u: PageUnit) => (u.alsoIn ?? []).map((a) => `${a.sourceName}${a.t !== undefined ? ` ${clock(a.t)}` : pageRef(a.sourceName, a.sourceName, a.page)}`);
const alsoIn = (u: PageUnit) => (u.alsoIn?.length ? ` · also in ${alsoInList(u).map(esc).join("; ")}` : "");

/** A problem, with its solution folded under it when the files have one. */
function problem(u: PageUnit, pictures = true, open = false, practice?: { via: string; kind: string; week?: number }, hint?: string) {
  const fromPlain = u.solutionFrom ? `${u.solutionFrom.sourceName}${pageRef(u.solutionFrom.sourceName, u.solutionFrom.sourceName, u.solutionFrom.page)}` : plainCite(u);
  const sol = u.solution && !u.originalPage
    ? mark(
      h("details", { class: "solution", open: open || undefined, "data-source": u.solutionFrom?.sourceId },
        h("summary", null, open ? "Worked solution" : "Solution"),
        h("blockquote", null, u.md ? markdown(u.solution) : paragraphs(u.solution)),
        h("p", { class: "cite" }, esc(fromPlain))),
      { k: "solution", cite: fromPlain, text: u.md ? u.solution.trim() : asShown(u.solution), open, ...(u.solutionFrom ? { source: u.solutionFrom.sourceId } : {}) })
    : "";
  const attrs: Attrs = { class: "problem", "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page };
  if (practice) Object.assign(attrs, { "data-practice": practice.via, "data-kind": practice.kind, "data-week": practice.week });
  return mark(
    h("div", attrs, "\n", h("p", { class: "qtitle" }, problemLine(u) || "Problem"), "\n", sourceContent(u, pictures), "\n", h("p", { class: "cite" }, `${cite(u)}${alsoIn(u)}`), "\n", sol && hint ? [hintFold(hint, [u.sourceId]), "\n"] : "", sol),
    { k: "problem", unit: u.id, source: u.sourceId, cite: plainCite(u), title: problemTitle(u) || "Problem", text: shownText(u),
      ...(u.marks ? { marks: u.marks } : {}), ...(u.pastYear ? { pastYear: true } : {}), ...(practice ? { practice } : {}) },
  );
}

/** A recording's clip says so: the words are the lecturer's, as speech recognition heard them. */
const isClip = (u: PageUnit) => u.t !== undefined;

/** A cut-out drawing's place in PageContext.cutouts. */
export const cutKey = (unit: string, crop: number[]) => `${unit}@${crop.join(",")}`;

/** Where a figure is, when its picture isn't on the page. */
const original = (u: PageUnit) => mark(
  h("p", { class: "cite original", "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page }, `See the original: ${cite(u)}`),
  { k: "figure", unit: u.id, source: u.sourceId, cite: plainCite(u), caption: u.title ?? "" },
);

/** A figure from a source: its picture, then its caption (quoted) and where it is. */
function picture(u: PageUnit, cls = "fig") {
  const caption = [u.title ?? "", u.quote ? `“${u.quote.replace(/\s+/g, " ")}”` : ""].filter(Boolean).join(" · ");
  return mark(
    h("figure", { class: cls, "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page },
      "\n", img(u, u.title || u.quote || `From ${plainCite(u)}`), "\n",
      h("figcaption", null, u.title ? [h("b", null, esc(u.title)), " · "] : "", u.quote ? `“${esc(u.quote.replace(/\s+/g, " "))}” · ` : "", cite(u)),
      "\n"),
    { k: "figure", unit: u.id, source: u.sourceId, cite: plainCite(u), caption },
  );
}

function quote(u: PageUnit, pictures = true, why?: string) {
  const clip = isClip(u);
  const el = h("figure", { class: `quote${clip ? " lecture" : ""}`, "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page, "data-t": clip ? Math.floor(u.t!) : undefined },
    "\n",
    u.title || clip ? [h("p", { class: "qtitle" }, clip ? h("span", { class: "tag" }, "Lecture") : "", clip ? " " : "", esc(u.title ?? "")), "\n"] : "",
    // The quote's own `why` carries these words in the semantics; the line is scaffolding.
    why ? h("p", { class: "why", "data-frame": true }, inline(why)) : "",
    clip && pictures ? img(u, `The lecture at ${clock(u.t!)}`) : "",
    sourceContent(u, pictures),
    "\n",
    h("figcaption", null, `${cite(u)}${clip ? " (transcript)" : ""}${alsoIn(u)}`,
      u.watch ? [" · ", h("span", { class: "watch", "data-watch": u.watch }, `▶ ${esc(u.title ?? "Watch")} · ${clock(u.t!)}`)] : ""),
    "\n");
  const common = { unit: u.id, source: u.sourceId, cite: plainCite(u), text: shownText(u), ...(u.title ? { title: u.title } : {}), ...(why ? { why } : {}), ...(u.alsoIn?.length ? { alsoIn: alsoInList(u) } : {}) };
  return mark(el, clip ? { k: "clip", ...common, t: u.t!, ...(u.tEnd ? { tEnd: u.tEnd } : {}), ...(u.watch ? { watch: u.watch } : {}) } : { k: "quote", ...common });
}

const show = (u: PageUnit, pictures: boolean, why?: string) => (u.kind === "figure" ? (pictures && u.image ? picture(u) : original(u)) : u.kind === "passage" ? quote(u, pictures, why) : problem(u, pictures, true));

/**
 * The model's words, wrapped in the data-source of every source they cite (removing any of those
 * sources removes the sentence), with the sources named after them.
 */
function written(s: Said, units: Map<string, PageUnit> | undefined, cls: string, role: ClaimRole, label?: PageNode) {
  const cited = s.cite.map((id) => units?.get(id)).filter((u): u is PageUnit => !!u);
  const refs = [...new Set(cited.map(plainCite))];
  // The sources end the last paragraph, or stand on their own after a list, a table or code.
  const body = markdown(s.text, (html) => `<h4>${html}</h4>`);
  const named = refs.length ? `<span class="refs">${citeList(cited).map(esc).join("; ")}</span>` : "";
  const html = !named ? body : body.endsWith("</p>") ? `${body.slice(0, -4)} ${named}</p>` : `${body}<p>${named}</p>`;
  const sources = [...new Set(cited.map((u) => u.sourceId))];
  const inner = mark(
    h("div", { class: cls }, label, html),
    { k: "claim", role, text: s.text, sources, units: cited.map((u) => u.id), refs },
  );
  return sources.reduce<PageEl>((el, id) => h("div", { "data-source": id }, el), inner);
}

const label = (text: string) => h("p", { class: "label" }, text);

/** The AI's own working says so, after any heading it starts with and before what it says. */
function labelled(name: string, text: string) {
  const heading = /^\s*(?:#{1,6}[ \t][^\n]*(?:\n\s*|$))+/.exec(text)?.[0] ?? "";
  const rest = text.slice(heading.length);
  return `${heading}${name}${/^\s*(?:[-*•][ \t]|\d+[.)][ \t]|```|\|)/.test(rest) ? "\n\n" : " · "}${rest}`;
}

/** A drawing the writing shows: the part of the page it cut out, else the page. */
const drawing = (u: PageUnit, crop: number[] | undefined, ctx: PageContext) => {
  const cut = crop && ctx.cutouts?.get(cutKey(u.id, crop));
  return cut ? picture({ ...u, image: cut }, "fig drawing") : picture(u);
};

function block(b: Block, ctx: PageContext, named?: Set<Block>): PageNode {
  const pictures = ctx.pictures !== false;
  const u = (id: string) => ctx.byId?.get(id);
  switch (b.t) {
    case "say":
      if (b.question && b.origin==="derived") {
        const from = b.cite.flatMap((id) => ctx.byId?.get(id)?.sourceId ?? []);
        return recall("AI practice · "+b.question, written({...b,text:labelled("AI derivation",b.text)},ctx.byId,"ai","say"),
          "", "recall", undefined, b.hint ? hintFold(b.hint, from) : "");
      }
      return written(b.origin ? {...b, text:labelled(b.origin==="derived" ? "AI derivation" : "AI example",b.text)} : b, ctx.byId, "ai", "say");
    case "pitfall":
      return written(b, ctx.byId, "ai pitfall", "pitfall", label("Watch out"));
    case "show": {
      const unit = u(b.id);
      if (!unit) return "";
      if (unit.visual) return pictures && unit.image && !named?.has(b) ? drawing(unit, b.crop, ctx) : original(unit);
      return show(unit, pictures, b.why);
    }
    case "example": {
      const unit = u(b.id);
      return unit ? h("div", { class: "example" }, frame("p", { class: "label", "data-frame": true }, "Worked example", "Worked example"), problem(unit, pictures, true)) : "";
    }
    case "compare": {
      const units = b.ids.map(u).filter((x): x is PageUnit => !!x);
      return h("div", { class: "compare" }, written(b, ctx.byId, "ai", "say"), mark(h("div", { class: "cols" }, units.map((x) => show(x, pictures))), { k: "columns" }));
    }
  }
}

/** Other concepts this section's pieces also need: the cross-links. */
function alsoNeeds(units: PageUnit[], self: string, tree: Map<string, ConceptNode>): Child[] {
  const ids = [...new Set(units.filter((u) => u.concepts[0] === self).flatMap((u) => u.concepts.slice(1)))].filter((id) => id !== self && tree.has(id));
  const related = relatedTo(self, tree).filter((id) => !ids.includes(id));
  const line = (name: string, xs: string[]) => {
    const text = `${name}: ${xs.map((id) => `${id} ${tree.get(id)!.label}`).join("; ")}`;
    return frame("p", { class: "also", "data-frame": true }, text, `${name}: ${xs.map((id) => `${esc(id)} ${esc(tree.get(id)!.label)}`).join("; ")}`);
  };
  return [ids.length ? line("Also uses", ids) : "", related.length ? line("Related", related) : ""];
}

const weekTitle = (ctx: PageContext) => (ctx.week ? `Week ${ctx.week}` : "Unscheduled") + (ctx.weekInfo?.label ? ` · ${ctx.weekInfo.label}` : "");

const byPastYear = (a: PageUnit, b: PageUnit) => Number(!!b.pastYear) - Number(!!a.pastYear) || byPriority(a, b);

/** A nudge to open when stuck, above the working and folded on its own: seeing it never shows the answer. */
function hintFold(text: string, sources: string[]) {
  const words = [...new Set(sources)].reduce<PageEl>((el, id) => h("div", { "data-source": id }, el), h("div", { class: "ai" }, markdown(text)));
  return mark(h("details", { class: "hint" }, h("summary", null, "Hint"), words), { k: "disclosure", role: "hint", summary: "Hint", open: false, text });
}

/** A question to check yourself, its hint (if it has one) and then its answer folded under it. */
function recall(q: string, answer: PageNode, tagText = "", role: "recall" | "refresh" = "recall", qHtml?: Child[], hint: PageNode = "") {
  return mark(
    h("div", { class: "recall" },
      h("p", { class: "q" }, qHtml ?? [tagText ? [h("span", { class: "tag" }, tagText), " "] : "", inline(q)]),
      hint,
      answer ? mark(h("details", null, h("summary", null, "Answer"), answer), { k: "disclosure", role: "answer", summary: "Answer", open: false }) : ""),
    { k: "question", role, text: q },
  );
}

/** The questions to guess before class: one, or one for each part of a long section. */
const guessesOf = (w: Composed) => [...(w.prequestion ? [w.prequestion] : []), ...(w.guesses ?? [])];

/** A concept's section as the model wrote it: the explanation, the questions to check yourself, the problems, and what's left. */
function writtenSection(c: ConceptNode, w: Composed, ctx: PageContext): Child[] {
  const pictures = ctx.pictures !== false;
  const units = ctx.units.get(c.id) ?? [];
  const used = new Set<string>();
  for (const b of w.body) {
    if (b.t === "show" || b.t === "example") used.add(b.id);
    if (b.t === "compare") b.ids.forEach((id) => used.add(id));
    // A page the explanation cites is taught there already. Only pages it left out are "more".
    if ("cite" in b) for (const id of b.cite) if (ctx.byId?.get(id)?.visual) used.add(id);
  }
  // Too big for every drawing: the first few keep their pictures and the others are named.
  const drawn = w.body.filter((b) => b.t === "show" && !!ctx.byId?.get(b.id)?.visual);
  const named = new Set(drawn.slice(ctx.drawings ?? drawn.length));
  const problems = w.problems.map((id) => ctx.byId?.get(id)).filter((x): x is PageUnit => !!x && x.concepts[0] === c.id);
  for (const p of problems) used.add(p.id);
  // What the model wasn't shown, and what it chose not to show: nothing is lost, it's folded away.
  const folded = new Set([...(ctx.writing?.alsoIn.values() ?? [])].flat().map((a) => a.id));
  const more = (ctx.writing?.rest.get(c.id) ?? []).concat(units.filter((u) => (u.kind === "passage" || u.kind === "figure") && u.concepts[0] === c.id && !used.has(u.id) && !folded.has(u.id)))
    .filter((u, i, all) => (!u.visual || u.concepts[0]===c.id) && all.findIndex((x) => x.id === u.id) === i && !used.has(u.id))
    .sort(byPriority);
  // The same answer asked for twice is one question.
  const answers = new Set<string>();
  const checks = [
    ...guessesOf(w).map((g) => ({ q: g.q, a: g as Said, label: "From the Overview" })),
    ...w.recall.map((r) => ({ q: r.q, a: r as Said, label: "" })),
  ].filter(({ a }) => {
    const answer = a.text.toLowerCase().replace(/[\s.]+/g, " ").trim();
    return !answers.has(answer) && !!answers.add(answer);
  });
  const moreSummary = `More from your sources (${more.length})`;
  return [
    joined(w.body.map((b) => block(b, ctx, named)), "\n"),
    "\n",
    checks.length ? [h3("Check yourself"), "\n", joined(checks.map((r) => recall(r.q, written(r.a, ctx.byId, "ai", "answer"), r.label)), "\n")] : "",
    "\n",
    problems.length ? [h3("Problems"), "\n", joined(problems.map((u) => problem(u, pictures, false, undefined, w.hints?.[u.id])), "\n")] : "",
    "\n",
    more.length ? mark(h("details", { class: "more" }, h("summary", null, moreSummary), "\n", joined(more.map((u) => (u.visual ? original(u) : show(u, pictures))), "\n")), { k: "disclosure", role: "more", summary: moreSummary, open: false }) : "",
  ];
}

/** A concept's section without writing: its figures and passages, then its problems. */
function plainSection(c: ConceptNode, ctx: PageContext): Child[] {
  const units = [...(ctx.units.get(c.id) ?? [])].filter((u) => u.concepts[0] === c.id).sort(byPriority);
  const passages = units.filter((u) => u.kind === "passage");
  const figures = ctx.pictures === false ? [] : units.filter((u) => u.kind === "figure" && u.image).slice(0, 4);
  const problems = units.filter((u) => u.kind === "problem").sort(byPastYear);
  const exercises = units.filter((u) => u.kind === "exercise");
  return [
    passages.length || figures.length ? [h3("How the sources put it"), "\n", joined([...figures.map((u) => picture(u)), ...passages.map((u) => quote(u, ctx.pictures !== false))], "\n")] : "",
    "\n",
    problems.length ? [h3("Problems"), "\n", joined(problems.map((u) => problem(u, ctx.pictures !== false)), "\n")] : "",
    "\n",
    exercises.length ? [h3("Exercises"), "\n", joined(exercises.map((u) => problem(u, ctx.pictures !== false)), "\n")] : "",
  ];
}

/** A concept's section element: `<section data-concept data-title>`, marked with both. */
const section = (concept: string, title: string, ...children: Child[]) =>
  mark(h("section", { "data-concept": concept, "data-title": title }, ...children), { k: "section", concept, title });

/** A page's sections: each one's tree and the semantics a client keeps of it. */
export interface PageSection {
  concept: string;
  tree: PageEl;
  semantic: PageSemantic;
}

const sectionsOf = (trees: PageEl[]): PageSection[] =>
  trees.map((tree) => ({ concept: tree.sem?.k === "section" ? tree.sem.concept : "", tree, semantic: semanticOf(tree) }));

/**
 * ② Lesson: per concept, one explanation that blends the sources (or, without writing, the
 * sources as they are), questions to check yourself, then its problems with their solutions folded.
 * The solutions also come back per concept for the section's hidden solution (the AI grades with it).
 */
export function referencePage(ctx: PageContext & { review?: boolean }) {
  const solutions: Record<string, string> = {};
  const trees = ctx.concepts.map((c) => {
    const units = ctx.units.get(c.id) ?? [];
    const problems = units.filter((u) => u.kind === "problem" && u.concepts[0] === c.id).sort(byPastYear);
    const sol = problems.filter((u) => u.solution && !u.originalPage).map((u) => `**${u.title ?? "Problem"}** (${plainCite(u)})\n\n${u.solution!.split(/\n\s*\n/).map((p) => `> ${p.replace(/\s+/g, " ").trim()}`).join("\n>\n")}`);
    for (const p of ctx.extras?.practice?.[c.id] ?? []) if (p.unit.solution && !p.unit.originalPage) sol.push(`**${p.unit.title ?? "Problem"}** (${plainCite(p.unit)}, practice)\n\n${p.unit.solution.split(/\n\s*\n/).map((x) => `> ${x.replace(/\s+/g, " ").trim()}`).join("\n>\n")}`);
    if (sol.length) solutions[c.id] = sol.join("\n\n");
    const w = ctx.writing?.composed.get(c.id);
    const report = ctx.report?.concepts.find((r) => r.concept === c.id);
    return section(c.id, `${c.id} ${c.label}`,
      "\n", crumbs(c, ctx.tree), heading(c),
      "\n", w ? writtenSection(c, w, ctx) : plainSection(c, ctx),
      "\n", practiceBlock(c, ctx),
      "\n", alsoNeeds(units, c.id, ctx.tree),
      "\n", missingNode(report),
      "\n", madeNode(report),
      "\n", forYouNode(ctx.forYou?.get(c.id), ctx),
      "\n");
  });
  if (ctx.concepts.length && ctx.review !== false) trees.push(reviewNode(ctx));
  const additions = [...ctx.writing?.composed.values() ?? []].some(c=>c.body.some(b=>"origin" in b && b.origin));
  const keyText = additions ? "Shaded blocks come from your sources. Labelled AI derivations and examples explain the material and are excluded from grading." :
    "Shaded blocks are your sources, word for word. AI explanations cite the material they use. Check important details against the originals.";
  const key = ctx.writing?.composed.size ? `${toHtml(frame("p", { class: "key", "data-frame": true }, keyText, keyText))}\n` : "";
  const title = `${ctx.course} · ${weekTitle(ctx)} Lesson`;
  return { html: `${head(title, ctx.doc ?? "", 0.55)}${key}${trees.map((t) => toHtml(t)).join("\n")}\n</body>\n</html>\n`, solutions, sections: sectionsOf(trees) };
}

/** The Reference's HTML and per-concept solutions (referencePage, without the trees). */
export function renderReference(ctx: PageContext & { review?: boolean }) {
  const { html, solutions } = referencePage(ctx);
  return { html, solutions };
}

/**
 * What a concept's sources don't have, said rather than left to wonder about (plan 2.1), with where
 * to look: one of its own sources the page folded away, a linked or earlier concept that has it, or
 * the Recite dialogue. Nothing here is written by the model.
 */
function missingNode(r: ConceptReport | undefined): PageNode {
  if (!r?.missing.length) return "";
  const where = r.leads.map((l) => {
    if (l.unit) return { html: `${ROLE_LABELS[l.role]}: ${esc(l.unit.sourceName)}${l.unit.page ? `, p. ${l.unit.page}` : ""}, under <i>More from your sources</i>`, text: `${ROLE_LABELS[l.role]}: ${l.unit.sourceName}${l.unit.page ? `, p. ${l.unit.page}` : ""}, under More from your sources` };
    if (l.concept) return { html: `${ROLE_LABELS[l.role]}: <span class="cid">${esc(l.concept.id)}</span> ${esc(l.concept.label)} has one`, text: `${ROLE_LABELS[l.role]}: ${l.concept.id} ${l.concept.label} has one` };
    return { html: "", text: "" };
  }).filter((x) => x.html);
  const missing = r.missing.map((m) => ROLE_LABELS[m]).join(", ");
  const html = `<b>Not in your sources:</b> ${missing}.${where.length ? ` Try ${where.map((x) => x.html).join("; ")}.` : ""} Or ask for one in the Recite dialogue.`;
  const text = `Not in your sources: ${missing}.${where.length ? ` Try ${where.map((x) => x.text).join("; ")}.` : ""} Or ask for one in the Recite dialogue.`;
  return mark(h("p", { class: "gap", "data-frame": true, "data-missing": r.missing.join(" ") }, html), { k: "frame", text, missing: [...r.missing] });
}

export const missingLine = (r: ConceptReport | undefined) => toHtml(missingNode(r));

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Folded scaffolding: how the section or page was made. It opens over the page, so it never moves ink. */
const madeDetails = (summary: string, notes: string[]) =>
  mark(h("details", { class: "made", "data-frame": true }, h("summary", null, summary), notes.map((n) => h("p", null, n))),
    { k: "disclosure", role: "made", summary, open: false, text: notes.map((n) => n.replace(/<\/?i>/g, "")).join("\n\n") });

/**
 * How a concept's section was made (plan 1.2), folded at its end: what the writing was given, what
 * code and the check took out of it and why, or why the sources are shown as they are.
 */
function madeNode(r: ConceptReport | undefined): PageNode {
  if (!r) return "";
  const notes: string[] = [];
  const summary: string[] = [];
  if (r.written) {
    summary.push(`from ${plural(r.sources, "source")}`);
    notes.push(`Written by AI from ${plural(r.sources, "of your sources", "of your sources")}${r.problems ? ` and ${plural(r.problems, "problem")}` : ""}. Citations were matched to the sources.${r.rewritten ? " Written again for what students who read it still found hard." : ""}`);
    if (r.rest) notes.push(`${plural(r.rest, "source")} more ${r.rest === 1 ? "was" : "were"} not given to the AI (it sees at most 36 per concept); ${r.rest === 1 ? "it is" : "they are"} under <i>More from your sources</i>.`);
    if (r.folded) notes.push(`${plural(r.folded, "near-identical copy", "near-identical copies")} (another lecture group's slide, a summary repeating the notes) ${r.folded === 1 ? "is" : "are"} folded into the copy shown, named as <i>also in</i>.`);
  } else {
    summary.push("sources as they are");
    notes.push(`Your sources are shown as they are: ${esc(r.reason ?? "there is no writing")}.`);
  }
  // What was taken out is counted here, not quoted: page text reaches the AI's context and search,
  // and a rejected claim is by definition one the sources don't support (principle 1 over 4). Its
  // words and the check's reasons are on the run's steps, on the Sources page.
  const out = r.rejected.length + r.uncited.length;
  if (r.rejected.length) summary.push(`${plural(r.rejected.length, "claim")} rejected`);
  if (r.uncited.length) summary.push(`${plural(r.uncited.length, "sentence")} uncited`);
  if (out) notes.push(`${r.rejected.length ? `The check rejected ${plural(r.rejected.length, "claim")} as not supported by ${r.rejected.length === 1 ? "its" : "their"} sources. ` : ""}${r.uncited.length ? `${plural(r.uncited.length, "sentence")} cited none of this concept's sources. ` : ""}${out === 1 ? "It is" : "They are"} left out of this page; ${out === 1 ? "its" : "their"} words and the reasons are in the run's steps on the course's Sources page.`);
  notes.push(`About ${r.readingMinutes < 1 ? "a minute" : `${Math.max(1, Math.round(r.readingMinutes))} minute${Math.round(r.readingMinutes) === 1 ? "" : "s"}`} to read.`);
  return madeDetails(`How this section was made · ${summary.join(" · ")}`, notes);
}

export const madeBlock = (r: ConceptReport | undefined) => toHtml(madeNode(r));

/** The week's top: written from the concepts' checked previews; what the check took out of it. */
function weekMadeNode(r: WeekReport | undefined): PageNode {
  if (!r) return "";
  const written = r.concepts.filter((c) => c.written).length;
  const notes = ["AI wrote this summary from the cited concept previews. Check important details against the original sources."];
  if (r.rejected.length) notes.push(`The check rejected ${plural(r.rejected.length, "sentence")} of this summary, left out here; ${r.rejected.length === 1 ? "its" : "their"} words and the reasons are in the run's steps on the course's Sources page.`);
  notes.push("Each concept's section on the Lesson says how it was made, at its end.");
  return madeDetails(`How this page was made · ${written} of ${plural(r.concepts.length, "concept")} written${r.rejected.length ? ` · ${plural(r.rejected.length, "sentence")} rejected` : ""}`, notes);
}

export const weekMadeBlock = (r: WeekReport | undefined) => toHtml(weekMadeNode(r));

/**
 * Where the questions you asked about a concept appear (plan 2.2): padSync fills the slot from your
 * study record when the page is shown (src/lib/your-questions.ts), in the hint's own room, so it
 * never moves ink. Elsewhere the hint stays.
 */
const questionSlotNode = (concept: string, hint: string) =>
  mark(h("div", { class: "your-questions-slot", style: "display:flow-root", "data-study-questions": concept, "data-frame": true }, h("p", { class: "slot", "data-frame": true }, esc(hint))), { k: "slot", concept, text: hint });

export const questionSlot = (concept: string, hint: string) => toHtml(questionSlotNode(concept, hint));

const BASIS: Record<ForYou["basis"][number]["kind"], string> = { gap: "You couldn't yet explain", misconception: "You thought", question: "You asked" };
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * The student's own block (plan 2.3), last in the section so it never moves what's above it: what
 * their dialogues left open, the sources to look at again, a pitfall for a misconception and
 * questions to check, all checked against the sources like the rest. `data-personal` marks it, so a
 * refresh that changes only this block applies without a preview.
 */
function forYouNode(f: ForYou | undefined, ctx: PageContext): PageNode {
  if (!f || (!f.body.length && !f.recall.length)) return "";
  const latest = Math.max(...f.basis.map((b) => b.at).filter((x) => x > 0), 0);
  return mark(
    h("aside", { class: "for-you", "data-personal": true, "data-frame": true },
      "\n", label(`For you${latest ? ` · from your dialogues, last on ${day(latest)}` : ""}`),
      "\n", h("ul", { class: "basis" }, f.basis.slice(0, 4).map((b) => h("li", null, h("b", null, `${BASIS[b.kind]}:`), " ", inline(b.text)))),
      "\n", joined(f.body.map((b) => block(b, ctx)), "\n"),
      "\n", f.recall.length ? h("div", { class: "recall-group" }, joined(f.recall.map((r) => recall(r.q, written(r, ctx.byId, "ai", "answer"))), "\n")) : "",
      "\n"),
    { k: "personal", basis: f.basis.slice(0, 4).map((b) => ({ kind: BASIS[b.kind], text: b.text })) },
  );
}

export const forYouBlock = (f: ForYou | undefined, ctx: PageContext) => toHtml(forYouNode(f, ctx));

const VIA: Record<PracticeItem["via"], string> = { concept: "uses this", related: "linked concept", earlier: "builds on" };

/**
 * A concept's practice from across the course (FT-036): tutorial problems, then past-paper ones,
 * each with where it's from (its week, and why it's here) and its solution folded under it.
 */
function practiceBlock(c: ConceptNode, ctx: PageContext): Child[] {
  const items = ctx.extras?.practice?.[c.id] ?? [];
  if (!items.length) return [];
  const one = (p: PracticeItem) => {
    const text = `${p.unit.pastYear ? "Past paper" : "Tutorial"}${p.week !== undefined ? ` · Week ${p.week}` : ""} · ${VIA[p.via]}`;
    return [frame("p", { class: "cite practice-from", "data-frame": true }, text, text), "\n",
      problem(p.unit, ctx.pictures !== false, false, { via: p.via, kind: p.unit.pastYear ? "past-paper" : "tutorial", ...(p.week !== undefined ? { week: p.week } : {}) })];
  };
  return [h3("Practice from across the course"), "\n", joined(items.map(one), "\n")];
}

/** A list of concepts, as scaffolding. */
const conceptList = (items: { id: string; label: string; extra?: string }[]) =>
  frame("ul", { class: "review", "data-frame": true }, items.map((i) => `${i.id} ${i.label}${i.extra ?? ""}`).join("; "),
    items.map((i) => h("li", null, h("span", { class: "cid" }, esc(i.id)), ` ${esc(i.label)}${i.extra ? esc(i.extra) : ""}`)));

/**
 * ③ The Reference's last section, Consolidation & Review (plan §7): the week's one idea, its
 * concepts and the earlier ones they lean on, questions mixed in from earlier weeks, and what the
 * past papers ask. Its id is review-wNN, so a regenerated Reference keeps its ink; the dialogue on
 * it is the week's review (src/lib/study.ts).
 */
function reviewNode(ctx: PageContext): PageEl {
  const week = String(ctx.week).padStart(2, "0");
  const here = new Set(ctx.concepts.map((c) => c.id));
  const earlier = ctx.extras?.buildsOn.map((b) => b.id) ?? [...new Set(ctx.concepts.flatMap((c) => [...(ctx.units.get(c.id) ?? []).flatMap((u) => u.concepts.slice(1)), ...relatedTo(c.id, ctx.tree)]))].filter((id) => !here.has(id) && ctx.tree.has(id));
  const asked = ctx.concepts.flatMap((c) => (ctx.units.get(c.id) ?? []).filter((u) => u.kind === "problem" && u.concepts[0] === c.id).sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2).map((u) => ({ c, u })));
  const one = ctx.writing?.week.oneIdea;
  const papers = ctx.extras?.pastPapers.filter((p) => p.papers.length) ?? [];
  const prompt = "What is the one idea of this week? How do these concepts connect, to each other and to earlier weeks? Talk it through, then write and draw it in your own words.";
  const title = `${weekTitle(ctx)}: Consolidation & Review`;
  return section(`review-w${week}`, title,
    "\n", mark(h("h2", { "data-frame": true }, "Consolidation &amp; Review ", h("span", { class: "cid" }, esc(weekTitle(ctx)))), { k: "heading", level: 2, text: `Consolidation & Review (${weekTitle(ctx)})` }),
    "\n", one ? [h3("The week in one idea"), "\n", written(one, undefined, "ai", "summary")] : "",
    "\n", frame("p", { class: "slot", "data-frame": true }, prompt, prompt),
    "\n", h3("This week"),
    "\n", conceptList(ctx.concepts),
    "\n", earlier.length ? [h3("It builds on"), "\n", conceptList(earlier.map((id) => ({ id, label: ctx.tree.get(id)?.label ?? "" })))] : "",
    "\n", papers.length ? [h3("What past papers ask"), "\n", conceptList(papers.map((p) => ({ id: p.id, label: ctx.tree.get(p.id)?.label ?? "", extra: `: ${p.papers.length} paper${p.papers.length === 1 ? "" : "s"} (${p.papers.join(", ")})` })))] : "",
    "\n", asked.length ? [h3("Can you do these now?"), "\n", frame("ul", { class: "review", "data-frame": true }, asked.map(({ c, u }) => `${problemTitle(u) || "Problem"} (${c.id})`).join("; "), asked.map(({ c, u }) => h("li", null, `${problemLine(u) || "Problem"} `, h("span", { class: "cid" }, esc(c.id)))))] : "",
    "\n", ctx.extras?.interleave.length ? [h3("From earlier weeks"), "\n", joined(ctx.extras.interleave.map((u) => problem(u, ctx.pictures !== false)), "\n")] : "",
    "\n");
}

export const reviewSection = (ctx: PageContext) => toHtml(reviewNode(ctx));

/** The shortest passage that is still a whole thought: the Overview's one-line gist without writing. */
function gist(passages: PageUnit[]) {
  return [...passages].sort((a, b) => Number(isClip(a)) - Number(isClip(b)) || Number(OUTSIDE.test(a.sourcePath)) - Number(OUTSIDE.test(b.sourcePath)) || a.quote.length - b.quote.length).find((u) => u.quote.length >= 40) ?? passages[0];
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The week's concepts as a map: what they build on (left) and the week's own (right), with a line
 * where a concept uses another. Inline SVG, so it scales and needs no picture.
 */
function conceptMapNode(ctx: PageContext): PageNode {
  const right = ctx.concepts;
  const left = (ctx.extras?.buildsOn ?? []).map((b) => ctx.tree.get(b.id)).filter((x): x is ConceptNode => !!x).slice(0, 10);
  if (right.length < 2 && !left.length) return "";
  const row = 30;
  const h0 = Math.max(right.length, left.length) * row + 20;
  const xl = 8, xr = left.length ? 330 : 8, w = left.length ? 640 : 330, bw = 300;
  const y = (i: number) => 14 + i * row;
  const depth = (c: ConceptNode) => c.id.split(".").length - Math.min(...right.map((r) => r.id.split(".").length));
  const edges: string[] = [];
  const at = new Map(right.map((c, i) => [c.id, i]));
  for (const [i, c] of right.entries()) {
    const uses = new Set((ctx.units.get(c.id) ?? []).filter((u) => u.concepts[0] === c.id).flatMap((u) => u.concepts.slice(1)));
    for (const [j, l] of left.entries()) if (uses.has(l.id) || relatedTo(c.id, ctx.tree).includes(l.id)) edges.push(`<path d="M${xl + bw} ${y(j) + 10} C${xl + bw + 20} ${y(j) + 10}, ${xr - 20} ${y(i) + 10}, ${xr + depth(c) * 12} ${y(i) + 10}" class="edge"/>`);
    if (c.parent && at.has(c.parent)) {
      const p = at.get(c.parent)!;
      edges.push(`<path d="M${xr + depth(right[p]) * 12 + 6} ${y(p) + 20} V${y(i) + 10} H${xr + depth(c) * 12}" class="tree"/>`);
    }
  }
  const box = (c: ConceptNode, x: number, i: number, cls: string) => `<g class="${cls}"><rect x="${x}" y="${y(i)}" width="${bw - (x - (cls === "here" ? xr : xl))}" height="20" rx="5"/><text x="${x + 7}" y="${y(i) + 14}">${esc(trim(`${c.id} ${c.label}`, 44))}</text></g>`;
  // The drawing stays one piece of markup: SVG's paths and boxes mean nothing apart.
  const svg = `<svg viewBox="0 0 ${w} ${h0}" width="${w}" role="img" aria-label="How this week's concepts connect">
<style>.map rect{fill:#fff;stroke:#c8d0da}.here rect{fill:#eef4ff;stroke:#2f6fdf}.map text{font:12px ui-sans-serif,system-ui,sans-serif;fill:#1d232b}.edge{fill:none;stroke:#9aa5b1;stroke-width:1.2}.tree{fill:none;stroke:#2f6fdf;stroke-width:1}</style>
${edges.join("")}${left.map((c, i) => box(c, xl, i, "before")).join("")}${right.map((c, i) => box(c, xr + depth(c) * 12, i, "here")).join("")}
</svg>`;
  return mark(h("figure", { class: "map", "data-frame": true }, svg, h("figcaption", null, `${left.length ? "Left: earlier concepts this week builds on. " : ""}Right: this week's concepts.`)),
    { k: "conceptMap", here: right.map((c) => `${c.id} ${c.label}`), before: left.map((c) => `${c.id} ${c.label}`) });
}

export const conceptMap = (ctx: PageContext) => toHtml(conceptMapNode(ctx));

const GUESS = "Write your guess on the pad. The Lesson has the answer.";

/** A question to commit to an answer for, before the lecture. */
const predict = (q: string) =>
  mark(h("div", { class: "predict" }, frame("p", { class: "label", "data-frame": true }, "Guess before the lecture", "Guess before the lecture"), h("p", { class: "q" }, inline(q)), frame("p", { class: "slot", "data-frame": true }, GUESS, GUESS)),
    { k: "question", role: "predict", text: q });

/**
 * The Overview for a day without time for it: with the summary above, a few guesses that between
 * them touch each of the week's topics. Left out when the week has no more than that to guess.
 */
function quickNode(order: ConceptNode[], ctx: PageContext): Child[] {
  const topics = new Map<string, string[]>();
  let total = 0;
  for (const c of order) {
    const w = ctx.writing?.composed.get(c.id);
    const root = c.id.split(".")[0];
    const qs = w ? guessesOf(w).map((g) => g.q) : [];
    total += qs.length;
    topics.set(root, [...(topics.get(root) ?? []), ...qs]);
  }
  if (total <= QUICK) return [];
  const picked: string[] = [];
  for (let i = 0; picked.length < QUICK; i++) for (const qs of topics.values()) if (qs[i] && picked.length < QUICK) picked.push(qs[i]);
  const hint = "Read the summary, answer these three from instinct, then go to class. The rest of this page can wait.";
  return [h3("Short on time?"), "\n", frame("p", { class: "quick", "data-frame": true }, hint, hint), "\n", joined(picked.map(predict), "\n")];
}
const QUICK = 3;

/**
 * ① Overview, read before the lecture: the week at a glance (what it's about, why it matters, a map,
 * what to refresh from earlier weeks, where it's heading), then per concept a preview, a figure, a
 * question to guess at now and what to watch for in the lecture. Readable in about ten minutes.
 */
export function overviewPage(ctx: PageContext) {
  const pictures = ctx.pictures !== false;
  const wk = ctx.writing?.week;
  const ex = ctx.extras;
  const refresh = ex?.buildsOn.filter((b) => b.q) ?? [];
  const glanceTitle = `${weekTitle(ctx)} at a glance`;
  const headingNote = "A past exam question on this week. Don't try it yet: notice what it asks, and come back after the Lesson.";
  // Most important first, when padSync sent its priorities (a concept it didn't rank keeps its place after them).
  const order = ctx.priority
    ? [...ctx.concepts].sort((a, b) => (ctx.priority!.get(a.id)?.rank ?? Infinity) - (ctx.priority!.get(b.id)?.rank ?? Infinity))
    : ctx.concepts;
  const glance = ctx.concepts.length && (wk?.summary || wk?.why || ex?.heading || refresh.length || ctx.concepts.length > 1)
    ? section(`survey-w${String(ctx.week).padStart(2, "0")}`, glanceTitle,
      "\n", mark(h("h2", { "data-frame": true }, esc(glanceTitle)), { k: "heading", level: 2, text: glanceTitle }),
      "\n", wk?.summary ? written(wk.summary, undefined, "ai lead", "summary") : "",
      "\n", wk?.why ? [h3("Why it matters"), "\n", written(wk.why, undefined, "ai", "summary")] : "",
      "\n", quickNode(order, ctx),
      "\n", conceptMapNode(ctx),
      "\n", refresh.length ? [h3("Refresh first"), "\n", joined(refresh.map((b) => recall(b.q!, b.a ? written({ text: b.a, cite: b.cite ?? [] }, ctx.byId, "ai", "answer") : "", "", "refresh",
        [h("span", { class: "cid" }, `${esc(b.id)} · week ${b.week}`), " ", inline(b.q!)])), "\n")] : "",
      "\n", ex?.heading ? [h3("Where this is heading"), "\n", frame("p", { class: "slot", "data-frame": true }, headingNote, headingNote), "\n", problem(ex.heading, pictures)] : "",
      "\n", weekMadeNode(ctx.report),
      "\n")
    : null;
  const trees = order.map((c) => {
    const units = (ctx.units.get(c.id) ?? []).filter((u) => u.concepts[0] === c.id);
    const w = ctx.writing?.composed.get(c.id);
    const level = ctx.priority?.get(c.id)?.level;
    const flagText = "High priority: important in the course, examined soon, and not yet known well";
    const flag = level === "high" ? [frame("p", { class: "tag-line", "data-frame": true }, flagText, h("span", { class: "tag pri" }, "High priority"), " important in the course, examined soon, and not yet known well"), "\n"] : "";
    // Figures first: up to two from the course's files, else a key frame from the lecture.
    const figs = !pictures ? [] : [...units.filter((u) => u.kind === "figure" && u.image && !u.visual)].sort(byPriority).slice(0, w ? 1 : 2);
    const frameUnit = !pictures || figs.length ? undefined : units.find((u) => isClip(u) && u.image);
    const keyFrame = frameUnit
      ? mark(h("figure", { class: "fig", "data-source": frameUnit.sourceId, "data-unit": frameUnit.id, "data-source-page": frameUnit.page },
        img(frameUnit, `The lecture at ${clock(frameUnit.t!)}`),
        h("figcaption", null, frameUnit.title ? [h("b", null, esc(frameUnit.title)), " · "] : "", cite(frameUnit),
          frameUnit.watch ? [" · ", h("span", { class: "watch", "data-watch": frameUnit.watch }, `▶ ${clock(frameUnit.t!)}`)] : "")),
      { k: "figure", unit: frameUnit.id, source: frameUnit.sourceId, cite: plainCite(frameUnit), caption: frameUnit.title ?? `The lecture at ${clock(frameUnit.t!)}` })
      : "";
    if (w && (w.preview || w.prequestion || w.watch)) {
      // Without a figure of its own, the first drawing its explanation uses.
      const shown = !pictures || figs.length || frameUnit ? undefined : w.body.find((b) => b.t === "show" && !!ctx.byId?.get(b.id)?.visual && !!ctx.byId.get(b.id)!.image);
      return section(c.id, `${c.id} ${c.label}`,
        "\n", crumbs(c, ctx.tree), heading(c),
        "\n", flag, w.preview ? written(w.preview, ctx.byId, "ai lead", "lead") : "",
        "\n", joined(figs.map((u) => picture(u)), "\n"), keyFrame, shown?.t === "show" ? drawing(ctx.byId!.get(shown.id)!, shown.crop, ctx) : "",
        "\n", joined(guessesOf(w).map((g) => predict(g.q)), "\n"),
        "\n", w.watch ? written(w.watch, ctx.byId, "ai watchfor", "watchfor", label("Watch for in the lecture")) : "",
        "\n", h3("Your questions"),
        "\n", questionSlotNode(c.id, "What do you want to find out? Ask in the Survey dialogue, or write them on the pad."),
        "\n");
    }
    const g = gist(units.filter((u) => u.kind === "passage"));
    const asked = units.filter((u) => u.kind === "problem").sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2);
    return section(c.id, `${c.id} ${c.label}`,
      "\n", crumbs(c, ctx.tree), heading(c),
      "\n", flag, joined(figs.map((u) => picture(u)), "\n"), keyFrame,
      "\n", g ? quote(g, pictures) : "",
      "\n", asked.length ? [h3("You'll be asked"), "\n", joined(asked.map((u) => problem(u, pictures)), "\n")] : "",
      "\n", h3("Your questions"),
      "\n", questionSlotNode(c.id, "Ask them in the Survey dialogue, or write them on the pad."),
      "\n");
  });
  const all = glance ? [glance, ...trees] : trees;
  const title = `${ctx.course} · ${weekTitle(ctx)} Overview`;
  return { html: `${head(title, ctx.doc ?? "", 0.5)}${glance ? toHtml(glance) : ""}${trees.map((t) => toHtml(t)).join("\n")}\n</body>\n</html>\n`, sections: sectionsOf(all) };
}

/** The Overview's HTML (overviewPage, without the trees). */
export function renderOverview(ctx: PageContext) {
  return overviewPage(ctx).html;
}

const CSS = `
:root { --ink: #1d232b; --muted: #5d6875; --rule: #e3e7ec; --quote: #f6f8fa; --accent: #2f6fdf; --warm: #fff7e6; }
body { color: var(--ink); font: 15px/1.55 ui-serif, Georgia, "Times New Roman", serif; }
section { padding: 20px 24px 28px; }
h2 { font: 600 21px/1.25 ui-sans-serif, system-ui, sans-serif; margin: 2px 0 12px; }
h3 { font: 600 12px/1.3 ui-sans-serif, system-ui, sans-serif; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 20px 0 8px; }
.cid { font: 500 12px ui-monospace, monospace; color: var(--muted); margin-left: 6px; }
h4 { font: 600 16px/1.35 ui-sans-serif, system-ui, sans-serif; margin: 22px 0 8px; }
.ai ol, .ai ul { margin: 0 0 10px; padding-left: 22px; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
.ai pre { margin: 0 0 10px; padding: 10px 12px; overflow-x: auto; background: var(--quote); border: 1px solid var(--rule); border-radius: 6px; font: 13px/1.5 ui-monospace, monospace; }
.ai table { border-collapse: collapse; margin: 0 0 10px; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; }
.ai td, .ai th { border: 1px solid var(--rule); padding: 3px 9px; text-align: left; }
.quick { font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 0 0 8px; }
.crumbs { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 0; }
.key { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); padding: 12px 24px 0; margin: 0; }
.ai p { margin: 0 0 10px; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
.ai.lead p { font-size: 16px; }
.refs { font-size: 11px; color: var(--muted); }
.refs::before { content: "— "; }
p.label { font: 600 11px ui-sans-serif, system-ui, sans-serif; letter-spacing: .05em; text-transform: uppercase; color: #8a5a00; margin: 0 0 4px; }
.pitfall, .watchfor { margin: 4px 0 14px; padding: 10px 14px; background: var(--warm); border-radius: 4px; }
.pitfall p:last-child, .watchfor p:last-child { margin-bottom: 0; }
.predict { margin: 8px 0 14px; padding: 10px 14px; border: 1px solid #c7d7f5; border-radius: 6px; background: #f7faff; }
.predict .label { color: var(--accent); }
.q { font: 600 15px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 0 0 6px; }
.why { font: italic 13px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 0 0 4px; }
figure.quote, .problem { margin: 0 0 12px; padding: 10px 14px; background: var(--quote); border-left: 3px solid var(--rule); border-radius: 4px; }
.problem { border-left-color: var(--accent); background: #f3f7ff; }
.example { margin: 6px 0 14px; }
.example .label { color: var(--accent); }
.compare { margin: 6px 0 14px; }
.cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
.cols > figure, .cols > .problem { margin: 0; }
.recall { margin: 0 0 10px; padding: 8px 12px; border: 1px solid var(--rule); border-radius: 6px; }
details summary { cursor: pointer; font: 600 12px ui-sans-serif, system-ui, sans-serif; color: var(--accent); }
details.solution { margin-top: 6px; }
details.hint { margin-bottom: 6px; }
details.hint > summary { color: var(--muted); }
details.more { margin-top: 18px; }
details.more > summary { font-size: 13px; color: var(--muted); }
details.made { margin-top: 18px; font: 12px/1.5 ui-sans-serif, system-ui, sans-serif; color: var(--muted); }
details.made > summary { font-size: 12px; font-weight: 500; color: var(--muted); }
details.made p { margin: 6px 0; }
details.made ul { margin: 4px 0; padding-left: 18px; }
.your-questions-slot { display: flow-root; }
details.your-questions > summary { font: 500 13px ui-sans-serif, system-ui, sans-serif; color: var(--accent); }
details.your-questions ul { margin: 6px 0 0; padding-left: 18px; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; }
details.your-questions li.answered { color: var(--muted); }
.for-you { margin-top: 20px; padding: 12px 14px; border-radius: 10px; border: 1px solid #c9dafc; background: #f4f8ff; }
.for-you .label { margin: 0 0 6px; font: 600 12px ui-sans-serif, system-ui, sans-serif; letter-spacing: .04em; text-transform: uppercase; color: var(--accent); }
.for-you .basis { margin: 0 0 10px; padding-left: 18px; font: 13px/1.45 ui-sans-serif, system-ui, sans-serif; color: var(--muted); }
.gap { margin-top: 16px; padding: 8px 10px; border-radius: 8px; background: var(--warm); font: 13px/1.45 ui-sans-serif, system-ui, sans-serif; color: var(--ink); }
figure.fig { margin: 0 0 12px; }
figure.fig img { display: block; max-width: 100%; height: auto; border: 1px solid var(--rule); border-radius: 4px; background: #fff; }
figure.drawing img { max-height: 280px; border: 0; }
figure.quote img, .problem img { display: block; max-width: 100%; height: auto; border-radius: 3px; margin: 2px 0 8px; }
figure.map { margin: 8px 0 14px; overflow-x: auto; }
figure.map svg { max-width: 100%; height: auto; }
.lecture { border-left-color: #8b5cf6; background: #f7f4ff; }
.watch { color: #6d28d9; }
.tag-line { font: 12px ui-sans-serif, system-ui, sans-serif; color: #64748b; margin: 2px 0 8px; }
.tag.pri { color: #b45309; background: #fef3c7; }
.tag { font: 600 10px ui-sans-serif, system-ui, sans-serif; letter-spacing: .05em; text-transform: uppercase; color: #6d28d9; background: #ede9fe; border-radius: 3px; padding: 1px 5px; }
blockquote { margin: 0; }
blockquote p { margin: 0 0 6px; }
blockquote table { border-collapse: collapse; margin: 4px 0 8px; }
blockquote td, blockquote th { border: 1px solid var(--rule); padding: 2px 8px; }
.qtitle { font: 600 13px ui-sans-serif, system-ui, sans-serif; margin: 0 0 4px; }
figcaption, .cite { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 4px 0 0; }
figcaption::before, .cite::before { content: "— "; }
.also { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin-top: 14px; }
ul.review { margin: 0 0 6px; padding-left: 18px; font: 14px/1.6 ui-sans-serif, system-ui, sans-serif; }
.slot { font: italic 13px ui-sans-serif, system-ui, sans-serif; color: var(--muted); border: 1px dashed var(--rule); border-radius: 4px; padding: 10px 14px; }
`;
