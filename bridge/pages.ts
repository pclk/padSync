// The weekly Overview and Lesson pages (the Lesson's kind is still "reference" in ids and code; plan §6, docs/developer/10-courses-and-pipeline.md), laid out by code from the
// pipeline's units and the model's writing (bridge/compose.ts). The sources are shown as they are;
// the model's words join them, each citing what it rests on, and look different from the sources.
// Without writing (none asked for, or it failed its check) a page shows its sources as they are.
// Every piece carries data-source="<source id>" (a written sentence, every source it cites), so
// removing a source finds it; headings and other scaffolding carry data-frame, so a section with
// only scaffolding left counts as empty (src/lib/sources.ts).
//
// A page is complete by itself: nothing on it sends the student to another file, notebook or page.
// Whatever a sentence rests on (a slide, a passage, a problem) is on the page beside it, or in a
// drop-down right under it; what the course's files lack comes from the textbook in blocks of its
// own (bridge/textbook.ts). bridge/self-contained.ts checks every page for it. Erasable TypeScript
// only (see lib.ts).

import { answerLabels, covered, hasAnswer, sourceAnswer, type PracticeAnswers } from "./practice-answers.ts";
import type { PracticeItem } from "./practice.ts";
import type { Illustration } from "./lesson-svg.ts";
import type { Block, Composed, ForYou, Said, WeekComposed } from "./compose.ts";
import type { SourceClass } from "./sources.ts";
import { ROLE_LABELS, solved, type ConceptReport, type CoverageRole, type WeekReport } from "./report.ts";
import type { BookPartKind } from "./textbook.ts";
import { needsPicture, POINTS_AT_PICTURE, selfContained } from "./self-contained.ts";
import { repeatedCheck } from "./second-look.ts";
import { fenceParts, proseOnly } from "./code-fences.ts";
import { esc, h, joined, mark, quoted, semanticOf, toHtml, type Attrs, type ClaimRole, type Child, type PageEl, type PageNode, type PageSemantic } from "./page-tree.ts";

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
  /** The page its solution starts on, when that isn't the problem's own or its words can't be used (bridge/pipeline.ts). */
  solutionPage?: number;
  pastYear?: boolean;
  /** What the passage does: definition, intuition, theorem, proof, example, … (the breakdown's call). */
  role?: string;
  level?: string;
  /** The quote is Markdown with LaTeX (a transcribed page), not plain extracted text. */
  md?: boolean;
  /** The quote and the solution with their program code in fences (bridge/pipeline.ts layOutCode), when they have some. */
  layout?: string;
  solutionLayout?: string;
  /** A recording's clip, in seconds. */
  t?: number;
  /** A clip tidied for reading by the model, checked to only delete words (bridge/clips.ts). */
  readable?: string;
  tEnd?: number;
  /** A figure's picture, or a clip's key frame, as a data:image URL. */
  image?: string;
  /** Whole page offered to the study writer. Never an extracted answer. */
  visual?: "question" | "answer" | "page";
  /** What a figure without a caption shows, as the model that read its page put it: for the writer, never shown as the source's words. */
  shows?: string;
  /** Numbered headings read directly from the original slide. */
  resultLabels?: string[];
  /** The printed wording of each, to find the explanation that states it (resultPlaces). */
  resultText?: Record<string, string>;
  /** The page couldn't be read reliably: its picture is shown instead of the text. */
  originalPage?: boolean;
  /** The whole page its solution is on, or a lecture's exercise's own, as a data:image URL: its lecturer may have worked it out there by hand. */
  slide?: string;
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

/** A piece of the textbook, as the book printed it: pictures of its lines (bridge/textbook.ts). */
export interface BookPart {
  id: string;
  kind: BookPartKind;
  title: string;
  why?: string;
  /** "Contemporary linear algebra, §1.2, p. 24" */
  cite: string;
  /** "p. 24" */
  where: string;
  page: number;
  sourceId: string;
  images: string[];
  /** Practice: the answers printed at the back. */
  answers?: { images: string[]; where: string };
  practice?: PracticeAnswers;
  /** Practice on something the lesson doesn't teach: folded, and named as extra. */
  beyond?: true;
}

/** Whole pages of the book, behind one drop-down. */
export interface BookPages {
  /** "Contemporary linear algebra, §1.2" */
  cite: string;
  /** "pp. 21–24" */
  where: string;
  sourceId: string;
  pages: { page: number; where: string; image: string }[];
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
  /** For an older padSync, whose page has to hold its pictures: this many drawings per section, and the rest named. */
  drawings?: number;
  /** Drawings the writing cut out of a page (cutKey), as data:image/jpeg URLs. */
  cutouts?: Map<string, string>;
  /** Original drawings attached to the exact checked prose they illustrate. */
  diagrams?: Map<Said, Illustration>;
  /** The model's writing for the week (bridge/compose.ts); absent: the sources as they are. */
  writing?: { composed: Map<string, Composed>; week: WeekComposed; rest: Map<string, PageUnit[]>; alsoIn: Map<string, NonNullable<PageUnit["alsoIn"]>> };
  extras?: WeekExtras;
  /** Checked working for missing answers. Never part of the grading key. */
  practiceAnswers?: Map<string, PracticeAnswers>;
  /** Every unit by id, to find what the writing cites. */
  byId?: Map<string, PageUnit>;
  /** Each concept's place in padSync's priority order (src/lib/priority.ts): the Overview reads in it. */
  priority?: Map<string, { rank: number; level: "high" | "medium" | "low" }>;
  /** What the run made of this week and took out (bridge/report.ts): "How this page was made", "Not in your sources". */
  report?: WeekReport;
  /** The textbook's parts for each concept, and its pages on it (bridge/textbook.ts). */
  book?: { parts: Map<string, BookPart[]>; pages: Map<string, BookPages[]>; rest: BookPages[] };
  /** Each studied concept's For-you block (bridge/compose.ts writeForYou, plan 2.3). */
  forYou?: Map<string, ForYou>;
  /** The printed numbers each block of the lesson carries (resultPlaces). */
  results?: ResultPlaces;
}

export { esc };

/** A quote's text as paragraphs: blank lines split them; single line breaks (PDF lines) are spaces. */
export function paragraphs(text: string) {
  return withCode(text, (prose) => prose
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((p) => `<p>${esc(p)}</p>`)
    .join(""));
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
const HEADING_ONLY = /^\s*(?:#{1,6}[ \t][^\n]*\s*)+$/;

function withCode(text: string, prose: (s: string) => string) {
  return fenceParts(text.replace(/\r\n?/g, "\n")).map(({ raw, code }) =>
    code === undefined ? prose(raw) : `<pre><code>${esc(code)}</code></pre>`).join("");
}

const quotedHeading = (html: string) => `<p class="mdh"><strong>${html}</strong></p>`;

/**
 * A table row's cells. A bar inside a formula or a code span, as in |k| or a || b, isn't the edge of one.
 * The table's own |---| row says how many there are: a row that splits into that many as it stands is left
 * so, which keeps two prices ("Cost ($) | Price ($)") from reading as one formula. In prose \| is a bar
 * too, but in a formula it's the sign of a norm and stays.
 */
function cells(row: string, columns?: number) {
  const inside = row.trim().slice(1, -1);
  const plain = inside.split("|");
  if (!columns || plain.length === columns) return plain.map((c) => c.trim());
  const held: string[] = [];
  const hold = (s: string) => `${HELD}${held.push(s) - 1}${HELD_END}`;
  return inside
    .replace(PROTECTED, (m: string, code?: string) => hold(code === undefined ? m : m.replace(/\\\|/g, "|")))
    .replace(/\\\|/g, () => hold("|"))
    .split("|")
    .map((c) => c.replace(/\uE000(\d+)\uE001/g, (_, i: string) => held[Number(i)] ?? "").trim());
}

/** Markdown as HTML: headings, lists, tables, code blocks, display maths and paragraphs. */
export function markdown(text: string, heading = quotedHeading) {
  return withCode(text, (prose) => blocks(prose, heading));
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
      const written: string[] = [];
      let columns: number | undefined;
      for (; i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i]); i++) {
        if (/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) columns ??= cells(lines[i]).length;
        else written.push(lines[i]);
      }
      const rows = written.map((row) => cells(row, columns));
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
      // The numbers as written: a list can go on from step 5, or count exercises 1, 3, 5.
      const numbers: number[] = [];
      for (; i < lines.length && (same.test(lines[i]) || (lines[i].trim() && /^\s{2,}/.test(lines[i]) && !other.test(lines[i]))); i++) {
        if (same.test(lines[i])) {
          items.push(lines[i].replace(same, ""));
          numbers.push(Number(lines[i].match(/\d+/)?.[0]));
        }
        else items[items.length - 1] += ` ${lines[i].trim()}`;
      }
      // "2. The operator means …" on its own is an answer with its explanation, not the second of a list.
      if (ordered && items.length === 1 && numbers[0] !== 1) out.push(`<p>${inline(`${line.match(/\d+[.)]/)![0]} ${items[0]}`)}</p>`);
      else if (ordered) out.push(`<ol${numbers[0] === 1 ? "" : ` start="${numbers[0]}"`}>${items.map((x, k) => `<li${k && numbers[k] !== numbers[k - 1] + 1 ? ` value="${numbers[k]}"` : ""}>${inline(x)}</li>`).join("")}</ol>`);
      else out.push(`<ul>${items.map((x) => `<li>${inline(x)}</li>`).join("")}</ul>`);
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
/** From the course's own slides and notes: not a problem sheet, a recording or a textbook. */
export const fromLecture = (u: PageUnit) => u.sourceClass === "readable" && !OUTSIDE.test(u.sourcePath);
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

/** `folded`: it starts out hidden in a drop-down (bridge/pictures.ts makes those smaller). `src` can also name a picture sent apart. */
const image = (src: string | undefined, alt: string, folded = false) =>
  (src && /^(?:data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/]+=*|#picture-[0-9a-f]{32})$/.test(src) ? h("img", { src, alt, "data-folded": folded || undefined }) : "");
const img = (u: PageUnit, alt: string, folded = false) => image(u.image, alt, folded);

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

/** Plain text as `paragraphs` shows it: blank lines split paragraphs, single line breaks are spaces, fenced code stays as it is. */
const asShown = (text: string) => fenceParts(text).flatMap(({ raw, code }) =>
  code === undefined ? raw.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, " ").trim()) : [raw.trim()]).filter(Boolean).join("\n\n");

/** The words a quote shows (the tidied ones, for a clip that has them), for the AI's text. */
function shownText(u: PageUnit) {
  if (u.originalPage) return `(Shown as a picture of ${plainCite(u)}: its maths couldn't be read reliably.)`;
  if (isClip(u)) return asShown(u.readable ?? readable(u.quote));
  const text = u.layout ?? u.quote;
  return u.md ? text.trim() : asShown(text);
}

function sourceContent(u: PageUnit, pictures: boolean, folded = false): PageNode[] {
  // The page itself, or its words with a warning: never "go and look at the file".
  if (u.originalPage) {
    const shown = pictures && img(u, plainCite(u), folded);
    return shown ? [shown] : [h("p", { class: "cite" }, "Read by OCR: check its formulas."), h("blockquote", null, paragraphs(u.quote))];
  }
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
  return [h("blockquote", null, (u.md ? markdown : paragraphs)(u.layout ?? u.quote))];
}

const alsoInList = (u: PageUnit) => (u.alsoIn ?? []).map((a) => `${a.sourceName}${a.t !== undefined ? ` ${clock(a.t)}` : pageRef(a.sourceName, a.sourceName, a.page)}`);
const alsoIn = (u: PageUnit) => (u.alsoIn?.length ? ` · also in ${alsoInList(u).map(esc).join("; ")}` : "");

/** A derivation is student-facing working, never a source solution. */
function derivation(c: PracticeAnswers | undefined, u: { id: string; sourceId: string }, cite: string, book = false) {
  if (!c?.derived.length) return "";
  const ids = c.derived.map(a => a.id);
  const summary = book ? "AI solution for " + answerLabels(c, ids) : "AI solution" + (ids[0] === "1" ? "" : " for " + ids.join(", "));
  const text = c.derived.map(a => (book || c.exercises.length > 1 ? "**" + a.id + "** " : "") + a.text).join("\n\n");
  return mark(h("details", { class: "derivation" }, h("summary", null, esc(summary)),
    mark(h("div", { class: "ai" }, markdown(text)), {
      k: "claim", role: "answer", text: "AI derivation · " + text, sources: [u.sourceId], units: [u.id], refs: [cite],
    })), { k: "disclosure", role: "answer", summary, open: false });
}

function ready(u: PageUnit, ctx: Pick<PageContext, "pictures" | "practiceAnswers">) {
  return hasAnswer(u.layout ?? u.quote, sourceAnswer(u)) || covered(ctx.practiceAnswers?.get(u.id)) ||
    !!(ctx.pictures !== false && !sourceAnswer(u) && u.solutionPage && image(u.slide, ""));
}

/** Incomplete originals can still be read as sources, never as practice. */
function problem(u: PageUnit, ctx: Pick<PageContext, "pictures" | "practiceAnswers">, options: {
  open?: boolean; folded?: boolean; practice?: { via: string; kind: string; week?: number }; hint?: string;
} = {}) {
  const { open = false, folded = false, practice, hint } = options;
  const pictures = ctx.pictures !== false, fill = ctx.practiceAnswers?.get(u.id);
  const fromPlain = u.solutionFrom ? `${u.solutionFrom.sourceName}${pageRef(u.solutionFrom.sourceName, u.solutionFrom.sourceName, u.solutionFrom.page)}` : plainCite({ ...u, page: u.solutionPage ?? u.page });
  const worked = fill && !fill.supplied.length ? "" : sourceAnswer(u);
  // Without words that can be used, the page itself: the solution's when it's known, else its own.
  const page = pictures && !worked && !fill ? image(u.slide, `The whole of ${fromPlain}`, folded || !open || !u.solutionPage) : "";
  const at: Attrs = u.solutionFrom || !u.solutionPage ? { "data-source": u.solutionFrom?.sourceId } : { "data-source": u.sourceId, "data-source-page": u.solutionPage };
  const sol = worked || (page && u.solutionPage)
    ? mark(
      h("details", { class: "solution", open: open || undefined, ...at },
        h("summary", null, open ? "Worked solution" : "Solution"),
        worked ? h("blockquote", null, (u.md ? markdown : paragraphs)(worked)) : page,
        h("p", { class: "cite" }, esc(fromPlain))),
      { k: "solution", cite: fromPlain, text: !worked ? `(Shown as a picture of ${fromPlain}.)` : u.md ? worked.trim() : asShown(worked), open, ...(u.solutionFrom ? { source: u.solutionFrom.sourceId } : {}) })
    : "";
  const slide = page && !sol && fold("src", "Original page, with any handwritten answer", "source", [page], { "data-source": u.sourceId, "data-source-page": u.page });
  if (!ready(u, ctx)) return mark(h("div", { class: "quote", "data-source": u.sourceId, "data-unit": u.id },
    h("p", { class: "qtitle" }, problemLine(u) || "Original question"), sourceContent(u, pictures, folded),
    h("p", { class: "cite" }, cite(u)), slide),
    { k: "quote", unit: u.id, source: u.sourceId, cite: plainCite(u), text: shownText(u), title: u.title });
  const attrs: Attrs = { class: "problem", "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page };
  if (practice) Object.assign(attrs, { "data-practice": practice.via, "data-kind": practice.kind, "data-week": practice.week });
  return mark(
    h("div", attrs, "\n", h("p", { class: "qtitle" }, problemLine(u) || "Problem"), "\n", sourceContent(u, pictures, folded), "\n", h("p", { class: "cite" }, `${cite(u)}${alsoIn(u)}`), "\n", (sol || fill) && hint ? [hintFold(hint, [u.sourceId]), "\n"] : "", sol, derivation(fill, u, plainCite(u)), slide),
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
function picture(u: PageUnit, folded = false, cls = "fig") {
  const shown = img(u, u.title || u.quote || `From ${plainCite(u)}`, folded);
  if (!shown && !u.quote) return "";
  const title = u.title || (cls === "fig" ? u.resultLabels?.join(" · ") : "");
  const caption = [title, u.quote ? `“${u.quote.replace(/\s+/g, " ")}”` : ""].filter(Boolean).join(" · ");
  return mark(
    h("figure", { class: cls, "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page },
      "\n", shown, "\n",
      h("figcaption", null, title ? [h("b", null, esc(title)), " · "] : "", u.quote ? `“${esc(u.quote.replace(/\s+/g, " "))}” · ` : "", cite(u)),
      "\n"),
    { k: "figure", unit: u.id, source: u.sourceId, cite: plainCite(u), caption },
  );
}

function quote(u: PageUnit, pictures = true, why?: string, folded = false) {
  const clip = isClip(u);
  const el = h("figure", { class: `quote${clip ? " lecture" : ""}`, "data-source": u.sourceId, "data-unit": u.id, "data-source-page": u.page, "data-t": clip ? Math.floor(u.t!) : undefined },
    "\n",
    u.title || clip ? [h("p", { class: "qtitle" }, clip ? h("span", { class: "tag" }, "Lecture") : "", clip ? " " : "", esc(u.title ?? "")), "\n"] : "",
    // The quote's own `why` carries these words in the semantics; the line is scaffolding.
    why ? h("p", { class: "why", "data-frame": true }, inline(why)) : "",
    clip && pictures ? img(u, `The lecture at ${clock(u.t!)}`, folded) : "",
    sourceContent(u, pictures, folded),
    "\n",
    h("figcaption", null, `${cite(u)}${clip ? " (transcript)" : ""}${alsoIn(u)}`,
      u.watch ? [" · ", h("span", { class: "watch", "data-watch": u.watch }, `▶ ${esc(u.title ?? "Watch")} · ${clock(u.t!)}`)] : ""),
    "\n");
  const common = { unit: u.id, source: u.sourceId, cite: plainCite(u), text: shownText(u), ...(u.title ? { title: u.title } : {}), ...(why ? { why } : {}), ...(u.alsoIn?.length ? { alsoIn: alsoInList(u) } : {}) };
  return mark(el, clip ? { k: "clip", ...common, t: u.t!, ...(u.tEnd ? { tEnd: u.tEnd } : {}), ...(u.watch ? { watch: u.watch } : {}) } : { k: "quote", ...common });
}

/** A source as it is. A figure with no picture to show is only named (`original`). */
const show = (u: PageUnit, pictures: boolean, why?: string, folded = false): PageNode =>
  (u.kind === "figure" ? (pictures && picture(u, folded)) || original(u) : u.kind === "passage" ? quote(u, pictures, why, folded) : problem(u, { pictures }, { open: true, folded }));

/** A drop-down with something in it; nothing at all when there's nothing to open. */
function fold(cls: string, summary: string, role: "more" | "source", body: Child[], attrs: Attrs = {}): PageNode {
  const kids = body.filter((x) => x !== "" && x !== false && x !== null && x !== undefined);
  return kids.length ? mark(h("details", { class: cls, ...attrs }, h("summary", null, esc(summary)), "\n", joined(kids, "\n")), { k: "disclosure", role, summary, open: false }) : "";
}

/** What a section has put on the page so far, so each source appears once, where it's first needed. */
interface Shown {
  /** Units shown whole by a block of their own somewhere in the section. */
  placed: Set<string>;
  /** Units whose drawing is cut out and in sight: the rest of the page still opens under its sentence. */
  cut: Set<string>;
  /** Units already on the page above this point. */
  seen: Set<string>;
  /** Put the cited sources' pictures on the page. */
  pictures: boolean;
  /** Drawings an older padSync has no room for (PageContext.drawings). */
  leftOut?: Set<Block>;
  /** An explanatory picture must not answer a prediction before the student tries. */
  foldPictures?: boolean;
  results?: ResultPlaces;
}

const newShown = (placed: Iterable<string>, pictures: boolean): Shown => ({ placed: new Set(placed), cut: new Set(), seen: new Set(), pictures });

const sourceKind = (u: PageUnit) => (u.visual === "answer" ? "Answer sheet" : u.visual === "question" || u.kind === "problem" || u.kind === "exercise" ? "Question"
  : u.kind === "figure" ? "Slide" : isClip(u) ? "Lecture" : "Source");

/** "Slides · Chapter 1.pdf, p. 14, 15": what a drop-down of one file's sources is called. */
const chip = (units: PageUnit[]) => `${sourceKind(units[0])}${units.length > 1 ? "s" : ""} · ${citeList(units).join("; ")}`;

/**
 * The sources a sentence rests on, right there: each file's pictures or words, in a drop-down under
 * the sentence that first needs them. `before`: pictures the words point at ("the diagram"), in
 * sight above them. `named`: sources already on the page, named with where they are.
 */
function evidence(cited: PageUnit[], text: string, st: Shown | undefined) {
  if (!st) return { before: [] as PageNode[], after: [] as PageNode[], named: cited };
  const before: PageNode[] = [], named: PageUnit[] = [];
  const files = new Map<string, PageUnit[]>();
  // With a drawing from one of them in sight, or many pages to choose from, none is opened for the words.
  const points = !st.foldPictures && POINTS_AT_PICTURE.test(text) && !cited.some((u) => st.cut.has(u.id)) && cited.filter((u) => u.image && u.visual !== "answer").length <= 2;
  for (const u of cited) {
    if (st.placed.has(u.id) || st.seen.has(u.id)) {
      named.push(u);
      continue;
    }
    st.seen.add(u.id);
    if (u.kind === "figure" && !(st.pictures && picture(u))) named.push(u);
    else if (points && u.image && u.visual !== "answer" && st.pictures) before.push(show(u, true));
    else {
      const key = isClip(u) || !u.page ? u.id : `${sourceKind(u)} ${u.sourceId}`;
      files.set(key, [...(files.get(key) ?? []), u]);
    }
  }
  const after = [...files.values()].map((units) => {
    units.sort((a, b) => (a.page ?? 0) - (b.page ?? 0));
    return fold("src", chip(units), "source", units.map((u) => show(u, st.pictures, undefined, true)), { "data-source": units[0].sourceId });
  });
  return { before, after, named };
}

type ResultPlaces = Map<Said, string[]>;

const COMMON = new Set("all also and any are both can each every for from has have its not such that the then there this when which with".split(" "));
const wordsOf = (text: string) =>
  new Set((text.replace(/\\[a-z]+/gi, " ").toLowerCase().match(/\p{L}{3,}/gu) ?? []).filter((w) => !COMMON.has(w)));

/**
 * Which block of the lesson carries each printed number ("Theorem 3.2.9 · p. 25") the writer left
 * out. A slide often states a result next to something else, and several blocks cite it. The number
 * belongs to the block that says what is printed under it, once, and to none when one already names
 * it or when none states it. Generated working is never titled with a source's number.
 */
function resultPlaces(ctx: PageContext): ResultPlaces {
  const places: ResultPlaces = new Map();
  const citing = new Map<string, Said[]>();
  for (const c of orderedTopics(ctx)) for (const b of ctx.writing?.composed.get(c.id)?.body ?? [])
    if (b.t === "compare" || (b.t === "say" && !b.origin)) for (const id of new Set(b.cite)) citing.set(id, [...(citing.get(id) ?? []), b]);
  for (const [id, blocks] of citing) {
    const u = ctx.byId?.get(id);
    const names = new Map<Said, string[]>();
    for (const name of u?.resultLabels ?? []) {
      // Opening a line with the number is stating the result, whatever its wording.
      const opens = new RegExp(`(?:^|\\n)[\\s#*_>-]*${name.replaceAll(".", "\\.")}(?!\\.?\\d)`);
      if (blocks.some((b) => opens.test(b.text))) continue;
      const printed = [...wordsOf(u?.resultText?.[name] ?? "")];
      const share = (b: Said) => {
        const own = wordsOf(b.text);
        return printed.filter((w) => own.has(w)).length / (printed.length || 1);
      };
      const candidates = blocks.filter((b) => !HEADING_ONLY.test(b.text));
      const best = candidates.map((b) => ({ b, share: share(b) }))
        .reduce<{ b: Said; share: number } | undefined>((a, x) => (a && a.share >= x.share ? a : x), undefined);
      // A short formula may have no words to match. Only fall back to the
      // citation itself when a single passage could carry the number.
      if (!best || best.b.text.includes(name) || ((printed.length >= 5 || candidates.length > 1) && best.share < 0.1)) continue;
      names.set(best.b, [...(names.get(best.b) ?? []), name]);
    }
    for (const [b, own] of names) places.set(b, [...(places.get(b) ?? []), own.join(", ") + (u?.page ? ` · p. ${u.page}` : "")]);
  }
  return places;
}

/**
 * The model's words, wrapped in the data-source of every source they cite (removing any of those
 * sources removes the sentence), with the sources named after them.
 */
function written(claimed: Said, units: Map<string, PageUnit> | undefined, cls: string, role: ClaimRole, label?: PageNode, st?: Shown, diagram?: Illustration): PageNode {
  const s = { ...claimed, text: selfContained(claimed.text) };
  if (!s.text) return "";
  const cited = s.cite.map((id) => units?.get(id)).filter((u): u is PageUnit => !!u);
  const labels = role === "say" ? st?.results?.get(claimed) ?? [] : [];
  const refs = [...new Set([...cited.map(plainCite), ...labels])];
  const sources = [...new Set(cited.map((u) => u.sourceId))];
  // A heading by itself leaves its sources to the sentence under it.
  const { before, after, named } = HEADING_ONLY.test(s.text) ? { before: [], after: [], named: [] } : evidence(cited, proseOnly(s.text), st);
  const by = s.origin === "derived" ? "AI derivation" : s.origin === "generated" ? "AI example" : "";
  // With one already on the page, all its sources end the last paragraph, or stand on their own after a list,
  // a table or code: the earlier page by itself would read as the only one.
  const body = markdown(s.text, (html) => `<h4>${html}</h4>`);
  const where = named.length ? `<span class="refs">${citeList(cited).map(esc).join("; ")}</span>` : "";
  const html = !where ? body : body.endsWith("</p>") ? `${body.slice(0, -4)} ${where}</p>` : `${body}<p>${where}</p>`;
  const claim = mark(
    h("div", { class: cls }, label, labels.length ? h("p", {class:"cite"}, esc(labels.join(" · "))) : "", by ? h("p", { class: "label by" }, by) : "", html),
    { k: "claim", role, text: by ? `${by} · ${s.text}` : s.text, sources, units: cited.map((u) => u.id), refs },
  );
  const wrap = (el: PageEl) => sources.reduce<PageEl>((x, id) => h("div", { "data-source": id }, x), el);
  // Keep the sketch beside the explanation, inside the same source-removal boundary.
  // Its caption is generated commentary in search and study chat, never a source quote.
  const illustrated = diagram ? h("div", null, claim,
    mark(h("figure", { class: "fig", "data-lesson-diagram": true },
      h("p", { class: "label by" }, "AI diagram"), diagram.svg,
      h("figcaption", null, esc(diagram.caption))),
    { k: "claim", role, text: "AI diagram · " + diagram.caption, sources, units: cited.map(u => u.id), refs })) : claim;
  if (!before.length && !after.length) return wrap(illustrated);
  // The sources sit beside the claim, not inside it: removing one source leaves the others' pictures.
  return h("div", { class: "said" }, joined(before, "\n"), wrap(illustrated), after.length ? h("div", { class: "srcs" }, joined(after, "\n")) : "");
}

const label = (text: string) => h("p", { class: "label" }, text);

/** The part of a page a "show" cuts out, when it could be. */
const cutout = (b: Block, ctx: PageContext) => (b.t === "show" && b.crop ? ctx.cutouts?.get(cutKey(b.id, b.crop)) : undefined);

/** A drawing the writing shows: the part of the page it cut out, else the page. */
const drawing = (u: PageUnit, b: Block, ctx: PageContext) => {
  const cut = cutout(b, ctx);
  return cut ? picture({ ...u, image: cut }, false, "fig drawing") : show(u, true);
};

function block(b: Block, ctx: PageContext, st?: Shown): PageNode {
  const pictures = ctx.pictures !== false;
  const u = (id: string) => ctx.byId?.get(id);
  switch (b.t) {
    case "say":
      if (b.question && b.origin) return recall(b.question, b, ctx, st, "say", { tag: b.origin === "generated" ? "AI practice" : "Practice from sources" });
      return written(b, ctx.byId, "ai", "say", undefined, st, pictures ? ctx.diagrams?.get(b) : undefined);
    case "pitfall":
      return written(b, ctx.byId, "ai pitfall", "pitfall", label("Watch out"), st);
    case "show": {
      const unit = u(b.id);
      if (!unit) return "";
      if (!cutout(b, ctx)) st?.seen.add(unit.id);
      return unit.visual ? (pictures && !st?.leftOut?.has(b) ? drawing(unit, b, ctx) : original(unit)) : show(unit, pictures, b.why);
    }
    case "example": {
      const unit = u(b.id);
      return unit && ready(unit, ctx) ? h("div", { class: "example" }, frame("p", { class: "label", "data-frame": true }, "Worked example", "Worked example"), problem(unit, ctx, { open: true })) : "";
    }
    case "compare": {
      const units = b.ids.map(u).filter((x): x is PageUnit => !!x);
      return h("div", { class: "compare" }, written(b, ctx.byId, "ai", "say", undefined, st), mark(h("div", { class: "cols" }, units.map((x) => show(x, pictures))), { k: "columns" }));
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

function weekTitle(ctx: PageContext) {
  const groups = [...new Set(ctx.concepts.flatMap(c => c.parent ? ctx.tree.get(c.parent)?.label ?? [] : []))];
  const name = ctx.weekInfo?.label || ctx.writing?.week.title?.text || (ctx.week && groups.length <= 2 ? groups.join(" and ") : "");
  return (ctx.week ? `Week ${ctx.week}` : "Unscheduled") + (name ? " · " + name : "");
}

const byPastYear = (a: PageUnit, b: PageUnit) => Number(!!b.pastYear) - Number(!!a.pastYear) || byPriority(a, b);

/** A nudge to open when stuck, above the working and folded on its own: seeing it never shows the answer. */
function hintFold(said: string, sources: string[]): PageNode {
  const text = selfContained(said);
  if (!text) return "";
  const words = [...new Set(sources)].reduce<PageEl>((el, id) => h("div", { "data-source": id }, el), h("div", { class: "ai" }, markdown(text)));
  return mark(h("details", { class: "hint" }, h("summary", null, "Hint"), words), { k: "disclosure", role: "hint", summary: "Hint", open: false, text });
}

/** A label must stay outside a leading fence, and a pre cannot live inside a paragraph. */
function questionText(q: string, prefix?: Child) {
  if (!q.includes("\n")) return h("p", { class: "q" }, prefix, inline(q));
  return h("div", { class: "q" }, prefix, markdown(q));
}

/**
 * A question to check yourself, its hint (if it has one) and then its answer folded under it. A picture the question asks about is in
 * sight with the question; the answer's own sources open with the answer.
 */
function recall(q: string, a: (Said & { hint?: string }) | undefined, ctx: PageContext, st: Shown | undefined, role: ClaimRole = "answer", o: { tag?: string; kind?: "recall" | "refresh"; prefix?: Child; cls?: string } = {}) {
  if (!a || !hasAnswer(q, a.text)) return "";
  const cited = (a?.cite ?? []).map((id) => ctx.byId?.get(id)).filter((u): u is PageUnit => !!u);
  const asks = st && POINTS_AT_PICTURE.test(proseOnly(q)) ? evidence(cited.filter((u) => u.visual !== "answer"), q, st).before : [];
  const answer = written(a, ctx.byId, "ai", role, undefined, st);
  if (!answer) return "";
  return mark(
    h("div", { class: o.cls ?? "recall" },
      asks.length ? [joined(asks, "\n"), "\n"] : "",
      questionText(q, o.prefix ?? (o.tag ? [h("span", { class: "tag" }, o.tag), " "] : "")),
      a?.hint ? hintFold(a.hint, cited.map((u) => u.sourceId)) : "",
      answer ? mark(h("details", null, h("summary", null, "Answer"), answer), { k: "disclosure", role: "answer", summary: "Answer", open: false }) : ""),
    { k: "question", role: o.kind ?? "recall", text: q },
  );
}

/** The questions to guess before class: one, or one for each part of a long section. */
const guessesOf = (w: Composed) => [...(w.prequestion ? [w.prequestion] : []), ...(w.guesses ?? [])];

const BOOK_LABEL: Record<BookPartKind, string> = {
  definition: "Definition", explanation: "Explanation", example: "Worked example", proof: "Proof", practice: "Practice", extra: "Beyond your slides",
};

/** A piece of the book in its own block: its lines as printed, and a practice set's answers folded under it. */
function bookPart(p: BookPart): PageNode {
  const folded = p.kind === "proof" || p.kind === "extra" || !!p.beyond;
  const pics = (images: string[], alt: string, hidden: boolean) => joined(images.map((src) => image(src, alt, hidden)), "\n");
  const answerTitle = p.practice ? "Printed answers for " + answerLabels(p.practice, p.practice.supplied) : "";
  const answers = p.answers?.images.length
    ? mark(h("details", { class: "solution" }, h("summary", null, esc(answerTitle)), pics(p.answers.images, `Answers: ${p.title}`, true), h("p", { class: "cite" }, esc(p.answers.where))),
      { k: "disclosure", role: "answer", summary: answerTitle, open: false }) : "";
  const inside: Child[] = [
    p.why ? h("p", { class: "why", "data-frame": true }, inline(p.why)) : "",
    pics(p.images, p.title, folded), h("p", { class: "cite" }, esc(p.cite)), answers, derivation(p.practice, p, p.cite, true)];
  const sem = { k: "figure" as const, unit: p.id, source: p.sourceId, cite: p.cite, caption: `From the book · ${p.title}${p.why ? `. ${p.why}` : ""}` };
  const attrs: Attrs = { class: "book", "data-source": p.sourceId, "data-unit": p.id, "data-source-page": p.page };
  if (folded) {
    const summary = `${p.beyond ? `${BOOK_LABEL.extra} · ` : ""}${BOOK_LABEL[p.kind]} · ${p.title} (${p.where})`;
    return mark(h("aside", attrs, mark(h("details", null, h("summary", null, inline(summary)), "\n", joined(inside, "\n")), { k: "disclosure", role: "source", summary, open: false })), sem);
  }
  return mark(h("aside", attrs, "\n", label(BOOK_LABEL[p.kind]), h("p", { class: "qtitle" }, inline(p.title)), "\n", joined(inside, "\n"), "\n"), sem);
}

/** The book's own pages on a concept, whole, in one drop-down. */
const bookPagesFold = (b: BookPages): PageNode => fold("book-pages", `Book pages · ${b.cite}, ${b.where}`, "source",
  b.pages.map((p) => mark(h("figure", { class: "fig", "data-source": b.sourceId, "data-source-page": p.page }, image(p.image, `${b.cite}, ${p.where}`, true), h("figcaption", null, esc(`${b.cite}, ${p.where}`))),
    { k: "figure", unit: `book-p${p.page}`, source: b.sourceId, cite: `${b.cite}, ${p.where}`, caption: "Textbook page" })), { "data-source": b.sourceId });

/** Check the actual image references too. A dropped key must not leave
 * a set with only its AI supplement or an empty disclosure. */
function shownPart(p: BookPart) {
  if (!p.images.length || !p.images.every(src => image(src, ""))) return false;
  if (p.kind !== "practice") return true;
  return covered(p.practice) && !!p.practice?.supplied.length === !!p.answers?.images.length &&
    (!p.answers || p.answers.images.every(src => image(src, "")));
}

/** "From the book": the textbook's parts on this concept, apart from the course's own material. */
function bookNode(concept: string, ctx: PageContext): Child[] {
  const parts = ctx.pictures === false ? [] : ctx.book?.parts.get(concept)?.filter(shownPart) ?? [];
  const pages = ctx.pictures === false ? [] : ctx.book?.pages.get(concept)?.filter((p) => p.pages.length) ?? [];
  if (!parts.length && !pages.length) return [];
  return [h3("From the book"), "\n", joined([...parts.map(bookPart), ...pages.map(bookPagesFold)], "\n")];
}

/** Keep one pad per stable ID. Order the flexible pads by the first heading they carry. */
function orderedTopics(ctx: PageContext): ConceptNode[] {
  const flexible = new Set<string>();
  for (const w of ctx.writing?.composed.values() ?? []) {
    if (w.readings?.some(r=>r.flexible)) flexible.add(w.concept);
  }
  if (!flexible.size) return ctx.concepts;
  const topics = new Map(ctx.concepts.map(c=>[c.id,c]));
  const ordered = [...flexible].flatMap(id=>topics.get(id)??[]);
  let next = 0;
  return ctx.concepts.map(c=>flexible.has(c.id) ? ordered[next++] : c);
}

function readingHeading(title: string, topics: string[]) {
  return mark(h("h3", { "data-frame":true, "data-topics":topics.join(" ") }, esc(title)),
    {k:"heading",level:3,text:title});
}

// The reader opens one pad at a time. An in-page disclosure works on all
// devices and keeps the relevant explanation available even when offline.
function sharedHeadings(w: Composed, ctx?: PageContext) {
  const headings = (w.coveredBy ?? []).map(({title,owner}) => {
    const line = owner + " · " + title;
    const reading = ctx?.writing?.composed.get(owner)?.readings?.find(r => r.title === title && r.topics.includes(w.concept));
    const steps = reading?.body.filter(b => b.t === "say" && !b.question && b !== w.sharedExcerpt) ?? [];
    if (ctx && steps.length) return fold("src", line, "source", steps.map(b =>
      "text" in b ? written(b, ctx.byId, "ai", "say") : ""));
    return frame("p", {class:"crumbs","data-frame":true}, line, esc(line));
  });
  return headings.length ? fold("src", "Related headings (" + headings.length + ")", "source", headings) : "";
}

/** A concept's section as the model wrote it: the explanation, the questions to check yourself, the problems, and what's left. */
function writtenSection(c: ConceptNode, w: Composed, ctx: PageContext): Child[] {
  const pictures = ctx.pictures !== false;
  const units = ctx.units.get(c.id) ?? [];
  const st = newShown([], pictures && ctx.drawings === undefined);
  st.results = ctx.results;
  for (const b of w.body) {
    if (b.t === "example" || (b.t === "show" && !cutout(b, ctx))) st.placed.add(b.id);
    if (b.t === "show" && cutout(b, ctx)) st.cut.add(b.id);
    if (b.t === "compare") b.ids.forEach((id) => st.placed.add(id));
  }
  if (ctx.drawings !== undefined) st.leftOut = new Set(w.body.filter((b) => b.t === "show" && !!ctx.byId?.get(b.id)?.visual).slice(ctx.drawings));
  const candidates = w.problems.map((id) => ctx.byId?.get(id)).filter((x): x is PageUnit => !!x && x.concepts[0] === c.id);
  const problems = candidates.filter(u => ready(u, ctx));
  for (const p of problems) st.placed.add(p.id);
  // In the order they're read, so each source is shown where it's first needed.
  const body: Child[] = w.readings ? w.readings.flatMap(r=>[
    ...(r.flexible ? [readingHeading(r.title,r.topics)] : []),
    ...r.body.map(b=>block(b,ctx,st)),
  ]) : w.body.map((b) => block(b, ctx, st));
  if (w.sharedExcerpt) body.push(written(w.sharedExcerpt,ctx.byId,"ai","say",undefined,st));
  const report = ctx.report?.concepts.find((r) => r.concept === c.id);
  const { node: gap, units: gapUnits } = gapNode(report, ctx, new Set([...st.placed, ...st.seen]));
  // What the model wasn't shown, and what it chose not to show: nothing is lost, it's folded away.
  const folded = new Set([...(ctx.writing?.alsoIn.values() ?? [])].flat().map((a) => a.id));
  // Skip a replay of an Overview answer, but two distinct recall prompts may both answer “false”.
  const answers = new Set<string>();
  const seen: { q: string; text: string }[] = [];
  const questions = new Set<string>();
  const checks = [
    ...guessesOf(w).map((g) => ({ q: g.q, a: g as Said, tag: "From the Overview" })),
    ...w.recall.map((r) => ({ q: r.q, a: r as Said, tag: "" })),
  ].filter(({ q, a, tag }) => {
    const answer = a.text.toLowerCase().replace(/[\s.]+/g, " ").trim();
    if (tag) answers.add(answer);
    else if (answers.has(answer) || seen.some(prev => repeatedCheck(prev, {q, text: a.text}))) return false;
    seen.push({q, text: a.text});
    const pair = JSON.stringify([q, a.text]);
    return !questions.has(pair) && !!questions.add(pair);
  }).map((r) => recall(r.q, r.a, ctx, st, "answer", { tag: r.tag })).filter(Boolean);
  const more = (ctx.writing?.rest.get(c.id) ?? []).concat(candidates.filter(u => !ready(u, ctx)), units.filter((u) => (u.kind === "passage" || u.kind === "figure") && u.concepts[0] === c.id && !st.placed.has(u.id) && !folded.has(u.id)))
    .filter((u, i, all) => (!u.visual || u.concepts[0]===c.id) && all.findIndex((x) => x.id === u.id) === i && !st.placed.has(u.id) && !st.seen.has(u.id) && !gapUnits.has(u.id))
    .sort(byPriority);
  return [
    joined(body, "\n"),
    "\n", sharedHeadings(w, ctx),
    "\n", gap,
    "\n",
    checks.length ? [h3("Check yourself"), "\n", joined(checks, "\n")] : "",
    "\n",
    problems.length ? [h3("Problems"), "\n", joined(problems.map((u) => problem(u, ctx, { hint: w.hints?.[u.id] })), "\n")] : "",
    "\n", bookNode(c.id, ctx),
    "\n",
    moreFold(more, st.pictures),
  ];
}

/** Everything of the course's own that the explanation didn't use, on the page all the same. */
function moreFold(units: PageUnit[], pictures: boolean): PageNode {
  const items = units.map((u) => show(u, pictures, undefined, true)).filter(Boolean);
  return fold("more", `More from your sources (${items.length})`, "more", items);
}

/** A concept's section without writing: its figures and passages, then its problems. */
function plainSection(c: ConceptNode, ctx: PageContext): Child[] {
  const units = [...(ctx.units.get(c.id) ?? [])].filter((u) => u.concepts[0] === c.id).sort(byPriority);
  const passages = units.filter((u) => u.kind === "passage");
  const pictured = ctx.pictures === false ? [] : units.filter((u) => u.kind === "figure" && u.image);
  const figures = pictured.slice(0, 4);
  const questions = units.filter(u => u.kind === "problem" || u.kind === "exercise");
  const problems = questions.filter(u => u.kind === "problem" && ready(u, ctx)).sort(byPastYear);
  const exercises = questions.filter(u => u.kind === "exercise" && ready(u, ctx));
  return [
    passages.length || figures.length ? [h3("How the sources put it"), "\n", joined([...figures.map((u) => picture(u)), ...passages.map((u) => quote(u, ctx.pictures !== false))], "\n")] : "",
    "\n", moreFold(pictured.slice(4).concat(questions.filter(u => !ready(u, ctx))), ctx.pictures !== false),
    "\n", bookNode(c.id, ctx),
    "\n",
    problems.length ? [h3("Problems"), "\n", joined(problems.map((u) => problem(u, ctx)), "\n")] : "",
    "\n",
    exercises.length ? [h3("Exercises"), "\n", joined(exercises.map((u) => problem(u, ctx)), "\n")] : "",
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
export function referencePage(input: PageContext & { review?: boolean }) {
  const ctx = { ...input, results: resultPlaces(input) };
  const solutions: Record<string, string> = {};
  const trees = orderedTopics(ctx).map((c) => {
    const units = ctx.units.get(c.id) ?? [];
    const problems = units.filter((u) => u.kind === "problem" && u.concepts[0] === c.id).sort(byPastYear);
    const key = (u: PageUnit, from = "") => `**${u.title ?? "Problem"}** (${plainCite(u)}${from})\n\n${quoted(asShown(u.solutionLayout ?? u.solution!))}`;
    const gradeable = (u: PageUnit) => !!u.solution && hasAnswer(u.layout ?? u.quote, sourceAnswer(u));
    const sol = problems.filter(gradeable).map((u) => key(u));
    for (const { unit } of ctx.extras?.practice?.[c.id] ?? []) if (gradeable(unit)) sol.push(key(unit, ", practice"));
    if (sol.length) solutions[c.id] = sol.join("\n\n");
    const w = ctx.writing?.composed.get(c.id);
    const report = ctx.report?.concepts.find((r) => r.concept === c.id);
    return section(c.id, `${c.id} ${c.label}`,
      "\n", crumbs(c, ctx.tree), heading(c),
      "\n", w ? writtenSection(c, w, ctx) : plainSection(c, ctx),
      "\n", practiceBlock(c, ctx),
      "\n", alsoNeeds(units, c.id, ctx.tree),
      "\n", w ? "" : gapNode(report, ctx, new Set(units.map((u) => u.id))).node,
      "\n", madeNode(report),
      "\n", forYouNode(ctx.forYou?.get(c.id), ctx),
      "\n");
  });
  if (ctx.concepts.length && ctx.review !== false) trees.push(reviewNode(ctx));
  const additions = !!ctx.practiceAnswers?.size || [...ctx.book?.parts.values() ?? []].some(parts => parts.some(p => p.practice?.derived.length)) || [...ctx.writing?.composed.values() ?? []].some(c=>c.body.some(b=>"origin" in b && b.origin));
  const keyText = additions ? "Shaded blocks come from your sources. Labelled AI derivations and examples explain the material and are excluded from grading. Under a sentence, open the slide or passage it rests on." :
    "Shaded blocks are your sources, word for word. Under each AI sentence, open the slide or passage it rests on.";
  const fromBook = ctx.pictures !== false && (ctx.book?.parts.size || ctx.book?.pages.size || ctx.book?.rest.length) ? " Amber blocks are pages of the textbook." : "";
  const key = ctx.writing?.composed.size ? `${toHtml(frame("p", { class: "key", "data-frame": true }, keyText + fromBook, keyText + fromBook))}\n` : "";
  const title = `${ctx.course} · ${weekTitle(ctx)} Lesson`;
  return { html: `${head(title, ctx.doc ?? "", 0.55)}${key}${trees.map((t) => toHtml(t)).join("\n")}\n</body>\n</html>\n`, solutions, sections: sectionsOf(trees) };
}

/** The Reference's HTML and per-concept solutions (referencePage, without the trees). */
export function renderReference(ctx: PageContext & { review?: boolean }) {
  const { html, solutions } = referencePage(ctx);
  return { html, solutions };
}

/** How the writer heads an example it works through in its own words (bridge/compose.ts WORK_EXAMPLES). */
export const WORKED_EXAMPLE = /^#{1,6}[ \t]+[*_]*worked example\b/im;

/** What a part of the book, or the AI's own example, makes up for. */
const FILLS: Partial<Record<BookPartKind, CoverageRole[]>> = { definition: ["definition"], explanation: ["intuition"], example: ["example"], practice: ["practice"] };

/**
 * What a concept's files don't have (plan 2.1), made up for on the spot: the nearest piece that does,
 * from another of its files or a linked concept, in a drop-down; or the book's, or the AI's, already
 * on the page. Only what nothing covers is said to be missing, and never with somewhere to go.
 */
function gapNode(r: ConceptReport | undefined, ctx: PageContext, onPage: Set<string>): { node: PageNode; units: Set<string> } {
  const units = new Set<string>();
  if (!r?.missing.length) return { node: "", units };
  const filled = new Set<CoverageRole>((ctx.pictures === false ? [] : ctx.book?.parts.get(r.concept) ?? []).filter(shownPart).flatMap((p) => FILLS[p.kind] ?? []));
  const w = ctx.writing?.composed.get(r.concept);
  if (w?.body.some((b) => b.t === "say" && (b.origin === "generated" || WORKED_EXAMPLE.test(proseOnly(b.text))))) filled.add("example");
  // Or a solved problem that also needs this concept, under "Practice from across the course".
  if (ctx.extras?.practice?.[r.concept]?.some((p) => p.via === "concept" && solved(p.unit))) filled.add("example");
  const left = r.missing.filter((m) => !filled.has(m));
  // The reader's labels miss some: a section that explains the idea says what it is, and one with
  // questions to answer has something to practise. A better piece from elsewhere still goes in below.
  const enough = new Set<CoverageRole>([
    ...(w?.body.some((b) => b.t === "say" || b.t === "compare") ? ["definition", "intuition"] as const : []),
    ...(w?.recall.length || w?.prequestion ? ["practice"] as const : [])]);
  const folds: PageNode[] = [];
  const still = left.filter((role) => {
    const lead = r.leads.find((l) => l.role === role);
    const unit = lead?.unit ? ctx.byId?.get(lead.unit.id) : undefined;
    if (!unit || ((unit.kind === "problem" || unit.kind === "exercise") && !ready(unit, ctx)) || (unit.kind === "figure" && !(ctx.pictures !== false && unit.image))) return true;
    if (onPage.has(unit.id) || units.has(unit.id)) return false;
    const name = ROLE_LABELS[role].replace(/^an? /, "");
    const node = fold("src", `${name[0].toUpperCase()}${name.slice(1)} · ${lead!.concept ? `from ${lead!.concept.id} ${lead!.concept.label}, ` : ""}${plainCite(unit)}`, "source",
      [show(unit, ctx.pictures !== false, undefined, true)], { "data-source": unit.sourceId });
    if (!node) return true;
    units.add(unit.id);
    folds.push(node);
    return false;
  }).filter((role) => !enough.has(role));
  const text = still.length ? `Your course's files have no ${still.map((m) => ROLE_LABELS[m].replace(/^an? /, "")).join(" or ")} for this.` : "";
  if (!text && !folds.length) return { node: "", units };
  return {
    node: h("div", { class: "gaps" },
      text ? mark(h("p", { class: "gap", "data-frame": true, "data-missing": still.join(" ") }, esc(text)), { k: "frame", text, missing: [...still] }) : "",
      joined(folds, "\n")),
    units,
  };
}

export const missingLine = (r: ConceptReport | undefined, ctx: Partial<PageContext> = {}) =>
  toHtml(gapNode(r, { course: "", week: 0, concepts: [], tree: new Map(), units: new Map(), ...ctx }, new Set()).node);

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
  if (r.sharedWith?.length) {
    summary.push("shared reading");
    notes.push("The full explanation is shared with " + r.sharedWith.map(esc).join(", ") + ".");
  } else if (r.written) {
    summary.push(`from ${plural(r.sources, "source")}`);
    notes.push(`Written by AI from ${plural(r.sources, "of your sources", "of your sources")}${r.problems ? ` and ${plural(r.problems, "problem")}` : ""}. Citations were matched to the sources.${r.rewritten ? " Written again for what students who read it still found hard." : ""}`);
    if (r.rest) notes.push(`${plural(r.rest, "source")} more ${r.rest === 1 ? "was" : "were"} not given to the AI (it sees at most 36 per concept); ${r.rest === 1 ? "it is" : "they are"} under <i>More from your sources</i>.`);
    if (r.folded) notes.push(`${plural(r.folded, "near-identical copy", "near-identical copies")} (another lecture group's slide, a summary repeating the notes) ${r.folded === 1 ? "is" : "are"} folded into the copy shown, named as <i>also in</i>.`);
  } else {
    summary.push("sources as they are");
    notes.push(`Your sources are shown as they are: ${esc(r.reason ?? "there is no writing")}.`);
  }
  // What was taken out is counted here, not quoted: page text reaches the AI's context and search,
  // and a rejected claim is by definition one the sources don't support (principle 1 over 4).
  const out = r.rejected.length + r.uncited.length;
  if (r.rejected.length) summary.push(`${plural(r.rejected.length, "claim")} rejected`);
  if (r.uncited.length) summary.push(`${plural(r.uncited.length, "sentence")} uncited`);
  if (out) notes.push(`${r.rejected.length ? `The check rejected ${plural(r.rejected.length, "claim")} as not supported by ${r.rejected.length === 1 ? "its" : "their"} sources. ` : ""}${r.uncited.length ? `${plural(r.uncited.length, "sentence")} cited none of this concept's sources. ` : ""}${out === 1 ? "It is" : "They are"} left out of this page.`);
  notes.push(`About ${r.readingMinutes < 1 ? "a minute" : `${Math.max(1, Math.round(r.readingMinutes))} minute${Math.round(r.readingMinutes) === 1 ? "" : "s"}`} to read.`);
  return madeDetails(`How this section was made · ${summary.join(" · ")}`, notes);
}

export const madeBlock = (r: ConceptReport | undefined) => toHtml(madeNode(r));

/** The week's top: written from the concepts' checked previews and what they rest on; what the check took out of it. */
function weekMadeNode(r: WeekReport | undefined): PageNode {
  if (!r) return "";
  const written = r.concepts.filter((c) => c.written).length;
  const shared = r.concepts.filter(c => c.sharedWith?.length).length;
  const notes = ["AI wrote this summary from the concepts below, each shown with the sources it rests on."];
  if (r.rejected.length) notes.push(`The check rejected ${plural(r.rejected.length, "sentence")} of this summary, left out here.`);
  return madeDetails(`How this page was made · ${written} of ${plural(r.concepts.length, "concept")} written${shared ? " · " + shared + " covered jointly" : ""}${r.rejected.length ? ` · ${plural(r.rejected.length, "sentence")} rejected` : ""}`, notes);
}

export const weekMadeBlock = (r: WeekReport | undefined) => toHtml(weekMadeNode(r));

/**
 * Where the Lesson's textbook pages come from. It is said there and not on the Overview, which is
 * sent before the textbook is looked at (bridge/pipeline.ts).
 */
function bookMadeNode(r: WeekReport | undefined): PageNode {
  if (!r?.book?.length) return "";
  return madeDetails("How the textbook was matched", r.book.map((b) =>
    `From ${b.name}: ${b.sections.join(", ")}, matched to this week by what your files share with it. All ${plural(b.pages, "page")} of it are in this Lesson${b.parts ? `, and ${plural(b.parts, "part")} AI picked from them` : ""}, as printed.`));
}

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
  // Its own block, read by itself: it brings its sources with it.
  const st = newShown(f.body.flatMap((b) => (b.t === "show" || b.t === "example" ? [b.id] : b.t === "compare" ? b.ids : [])), ctx.pictures !== false);
  return mark(
    h("aside", { class: "for-you", "data-personal": true, "data-frame": true },
      "\n", label(`For you${latest ? ` · from your dialogues, last on ${day(latest)}` : ""}`),
      "\n", h("ul", { class: "basis" }, f.basis.slice(0, 4).map((b) => h("li", null, h("b", null, `${BASIS[b.kind]}:`), " ", inline(b.text)))),
      "\n", joined(f.body.map((b) => block(b, ctx, st)), "\n"),
      "\n", f.recall.length ? h("div", { class: "recall-group" }, joined(f.recall.map((r) => recall(r.q, r, ctx, st)), "\n")) : "",
      "\n"),
    { k: "personal", basis: f.basis.slice(0, 4).map((b) => ({ kind: BASIS[b.kind], text: b.text })) },
  );
}

export const forYouBlock = (f: ForYou | undefined, ctx: PageContext) => toHtml(forYouNode(f, ctx));

const VIA: Record<PracticeItem["via"], string> = { concept: "uses this", related: "linked concept", earlier: "builds on" };

/** What a practice problem is from, as data-kind and in words. A course file that isn't a problem sheet is the lecture's own. */
const practiceSource = (u: PageUnit): [kind: string, name: string] =>
  u.pastYear ? ["past-paper", "Past paper"]
    : OUTSIDE.test(u.sourcePath) ? ["textbook", "Textbook"]
    : /recitation/i.test(u.sourcePath) ? ["recitation", "Recitation"]
    : u.sourceClass === "problem" || u.sourceClass === "interactive" ? ["tutorial", "Tutorial"]
    : ["lecture", "Lecture"];

/**
 * A concept's practice from across the course (FT-036): course and tutorial problems, then past-paper
 * ones, each with where it's from (its week, and why it's here) and its solution folded under it.
 */
function practiceBlock(c: ConceptNode, ctx: PageContext): Child[] {
  const items = ctx.extras?.practice?.[c.id]?.filter(p => ready(p.unit, ctx)) ?? [];
  if (!items.length) return [];
  const one = (p: PracticeItem) => {
    const [kind, name] = practiceSource(p.unit);
    const text = `${name}${p.week !== undefined ? ` · Week ${p.week}` : ""} · ${VIA[p.via]}`;
    return [frame("p", { class: "cite practice-from", "data-frame": true }, text, text), "\n",
      problem(p.unit, ctx, { practice: { via: p.via, kind, week: p.week } })];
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
  const asked = ctx.concepts.flatMap((c) => (ctx.units.get(c.id) ?? []).filter((u) => u.kind === "problem" && u.concepts[0] === c.id && ready(u, ctx)).sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2).map((u) => ({ c, u })));
  const interleave = ctx.extras?.interleave.filter(u => ready(u, ctx)) ?? [];
  const one = ctx.writing?.week.oneIdea;
  const app = ctx.writing?.week.application;
  const application = app && hasAnswer(app.question, app.text) ? app : undefined;
  const papers = ctx.extras?.pastPapers.filter((p) => p.papers.length) ?? [];
  const prompt = "What is the one idea of this week? How do these concepts connect, to each other and to earlier weeks? Talk it through, then write and draw it in your own words.";
  const title = `${weekTitle(ctx)}: Consolidation & Review`;
  return section(`review-w${week}`, title,
    "\n", mark(h("h2", { "data-frame": true }, "Consolidation &amp; Review ", h("span", { class: "cid" }, esc(weekTitle(ctx)))), { k: "heading", level: 2, text: `Consolidation & Review (${weekTitle(ctx)})` }),
    "\n", one ? [h3("The week in one idea"), "\n", written(one, undefined, "ai", "summary")] : "",
    "\n", application ? [h3("Try a new case"), "\n", recall(application.question, application, ctx, undefined,
      "answer", {tag: application.origin === "generated" ? "AI practice" : undefined})] : "",
    "\n", frame("p", { class: "slot", "data-frame": true }, prompt, prompt),
    "\n", h3("This week"),
    "\n", conceptList(ctx.concepts),
    "\n", earlier.length ? [h3("It builds on"), "\n", conceptList(earlier.map((id) => ({ id, label: ctx.tree.get(id)?.label ?? "" })))] : "",
    "\n", papers.length ? [h3("What past papers ask"), "\n", conceptList(papers.map((p) => ({ id: p.id, label: ctx.tree.get(p.id)?.label ?? "", extra: `: ${p.papers.length} paper${p.papers.length === 1 ? "" : "s"} (${p.papers.join(", ")})` })))] : "",
    "\n", asked.length ? [h3("Can you do these now?"), "\n", joined(asked.map(({ c, u }) => fold("src", `${problemTitle(u) || "Problem"} (${c.id})`, "source", [problem(u, ctx, { folded: true })], { "data-source": u.sourceId })), "\n")] : "",
    "\n", interleave.length ? [h3("From earlier weeks"), "\n", joined(interleave.map((u) => problem(u, ctx)), "\n")] : "",
    "\n", ctx.pictures !== false && ctx.book?.rest.length ? [h3("The rest of this week in the book"), "\n", joined(ctx.book.rest.map(bookPagesFold), "\n")] : "",
    "\n", bookMadeNode(ctx.report),
    "\n");
}

/** What the week builds on, as questions with their answers, so nobody has to go back for it. */
const refreshers = (ctx: PageContext, st: Shown): Child[] => joined((ctx.extras?.buildsOn ?? []).filter((b) => b.q && b.a).map((b) =>
  recall(b.q!, { text: b.a!, cite: b.cite ?? [] }, ctx, st, "answer", { kind: "refresh", prefix: [h("span", { class: "cid" }, `${esc(b.id)} · week ${b.week}`), " "] })), "\n");

export const reviewSection = (ctx: PageContext) => toHtml(reviewNode(ctx));

/** The shortest passage that is still a whole thought: the Overview's one-line gist without writing. */
function gist(passages: PageUnit[]) {
  return [...passages].sort((a, b) => Number(isClip(a)) - Number(isClip(b)) || Number(OUTSIDE.test(a.sourcePath)) - Number(OUTSIDE.test(b.sourcePath)) || a.quote.length - b.quote.length).find((u) => u.quote.length >= 40) ?? passages[0];
}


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
  const usesEarlier = new Map<string, string[]>();
  const at = new Map(right.map((c, i) => [c.id, i]));
  for (const [i, c] of right.entries()) {
    const uses = new Set((ctx.units.get(c.id) ?? []).filter((u) => u.concepts[0] === c.id).flatMap((u) => u.concepts.slice(1)));
    for (const [j, l] of left.entries()) if (uses.has(l.id) || relatedTo(c.id, ctx.tree).includes(l.id)) {
      usesEarlier.set(c.id, [...usesEarlier.get(c.id) ?? [], l.label]);
      edges.push(`<path d="M${xl + bw} ${y(j) + 10} C${xl + bw + 20} ${y(j) + 10}, ${xr - 20} ${y(i) + 10}, ${xr + depth(c) * 12} ${y(i) + 10}" class="edge"/>`);
    }
    if (c.parent && at.has(c.parent)) {
      const p = at.get(c.parent)!;
      edges.push(`<path d="M${xr + depth(right[p]) * 12 + 6} ${y(p) + 20} V${y(i) + 10} H${xr + depth(c) * 12}" class="tree"/>`);
    }
  }
  const name = (c: ConceptNode) => c.id + " " + c.label;
  const map = { k: "conceptMap" as const, here: right.map(name), before: left.map(name) };
  if (!edges.length || [...map.here,...map.before].some(label=>label.length>44)) {
    const groups = new Map<string, Child[]>();
    for (const c of right) {
      const group = c.parent && !at.has(c.parent) ? ctx.tree.get(c.parent)?.label : undefined;
      const heading = group || "This week";
      const previous = usesEarlier.get(c.id);
      if (!groups.has(heading)) groups.set(heading, []);
      groups.get(heading)!.push(h("li",null,esc(name(c)), previous ? h("small",null," · builds on ",esc(previous.join(", "))) : ""));
    }
    return mark(h("figure",{class:"map","data-frame":true},[...groups].map(([label,items])=>
      [h("b",null,esc(label)),h("ul",null,items)])),map);
  }
  const box = (c: ConceptNode, x: number, i: number, cls: string) => `<g class="${cls}"><rect x="${x}" y="${y(i)}" width="${bw - (x - (cls === "here" ? xr : xl))}" height="20" rx="5"/><text x="${x + 7}" y="${y(i) + 14}">${esc(name(c))}</text></g>`;
  // The drawing stays one piece of markup: SVG's paths and boxes mean nothing apart.
  const svg = `<svg viewBox="0 0 ${w} ${h0}" width="${w}" role="img" aria-label="How this week's concepts connect">
<style>.map rect{fill:#fff;stroke:#c8d0da}.here rect{fill:#eef4ff;stroke:#2f6fdf}.map text{font:12px ui-sans-serif,system-ui,sans-serif;fill:#1d232b}.edge{fill:none;stroke:#9aa5b1;stroke-width:1.2}.tree{fill:none;stroke:#2f6fdf;stroke-width:1}</style>
${edges.join("")}${left.map((c, i) => box(c, xl, i, "before")).join("")}${right.map((c, i) => box(c, xr + depth(c) * 12, i, "here")).join("")}
</svg>`;
  return mark(h("figure", { class: "map", "data-frame": true }, svg, h("figcaption", null, left.length
    ? "Left: earlier concepts this week builds on. Right: this week's concepts." : "This week's concepts.")),map);
}

export const conceptMap = (ctx: PageContext) => toHtml(conceptMapNode(ctx));

const GUESS = "Write your guess on the pad, then check it.";

/** A question to commit to an answer for, before the lecture, with its answer folded under it. */
function predict(p: Said & { q: string }, ctx: PageContext, st: Shown): PageNode {
  if (!hasAnswer(p.q, p.text)) return "";
  const cited = p.cite.map((id) => ctx.byId?.get(id)).filter((u): u is PageUnit => !!u && u.visual !== "answer");
  const asks = needsPicture(proseOnly(p.q)) ? evidence(cited, p.q, newShown([],st.pictures)).before : [];
  return mark(
    h("div", { class: "predict" }, frame("p", { class: "label", "data-frame": true }, "Guess before the lecture", "Guess before the lecture"),
      asks.length ? joined(asks, "\n") : "", questionText(p.q), frame("p", { class: "slot", "data-frame": true }, GUESS, GUESS),
      mark(h("details", null, h("summary", null, "Check your guess"), written(p, ctx.byId, "ai", "answer", undefined, st)), { k: "disclosure", role: "answer", summary: "Check your guess", open: false })),
    { k: "question", role: "predict", text: p.q });
}

/**
 * The Overview for a day without time for it: with the summary above, a few guesses that between
 * them touch each of the week's topics. Left out when the week has no more than that to guess.
 */
function quickNode(order: ConceptNode[], ctx: PageContext): Child[] {
  const topics = new Map<string, (Said & { q: string })[]>();
  const week = ctx.writing?.week;
  const weight = (id: string) => (week?.oneIdea?.cite.includes(id) ? 4 : 0)
    + (week?.why?.cite.includes(id) ? 2 : 0) + (ctx.priority?.get(id)?.level === "high" ? 1 : 0);
  const seen = new Set<string>();
  let total = 0;
  for (const c of [...order].sort((a,b)=>weight(b.id)-weight(a.id))) {
    const w = ctx.writing?.composed.get(c.id);
    const root = c.id.split(".")[0];
    const qs = w ? guessesOf(w).filter(g=>{
      const key = g.q.trim().replace(/\s+/g," ");
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }) : [];
    total += qs.length;
    topics.set(root, [...(topics.get(root) ?? []), ...qs]);
  }
  if (total <= QUICK) return [];
  const picked: (Said & { q: string })[] = [];
  for (let i = 0; picked.length < QUICK; i++) for (const qs of topics.values()) if (qs[i] && picked.length < QUICK) picked.push(qs[i]);
  const hint = "Read the summary, answer these three from instinct, then go to class. The rest of this page can wait.";
  return [h3("Short on time?"), "\n", frame("p", { class: "quick", "data-frame": true }, hint, hint), "\n", joined(picked.map((g) => predict(g, ctx, newShown([], ctx.pictures !== false))), "\n")];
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
  const refresh = ex?.buildsOn.filter((b) => b.q && b.a) ?? [];
  const glanceTitle = `${weekTitle(ctx)} at a glance`;
  const headingNote = "A past exam question on this week. Don't try it yet: just notice what it asks. By the end of the week you should be able to do it.";
  // Most important first, when padSync sent its priorities (a concept it didn't rank keeps its place after them).
  const order = ctx.priority && ![...ctx.writing?.composed.values()??[]].some(w=>w.readings?.some(r=>r.flexible))
    ? [...ctx.concepts].sort((a, b) => (ctx.priority!.get(a.id)?.rank ?? Infinity) - (ctx.priority!.get(b.id)?.rank ?? Infinity))
    : orderedTopics(ctx);
  const glance = ctx.concepts.length && (wk?.summary || wk?.why || ex?.heading || refresh.length || ctx.concepts.length > 1)
    ? section(`survey-w${String(ctx.week).padStart(2, "0")}`, glanceTitle,
      "\n", mark(h("h2", { "data-frame": true }, esc(glanceTitle)), { k: "heading", level: 2, text: glanceTitle }),
      "\n", wk?.summary ? written(wk.summary, undefined, "ai lead", "summary") : "",
      "\n", wk?.why ? [h3("Why it matters"), "\n", written(wk.why, undefined, "ai", "summary")] : "",
      "\n", quickNode(order, ctx),
      "\n", conceptMapNode(ctx),
      "\n", refresh.length ? [h3("Refresh first"), "\n", refreshers(ctx, newShown([], pictures))] : "",
      "\n", ex?.heading && ready(ex.heading, ctx) ? [h3("Where this is heading"), "\n", frame("p", { class: "slot", "data-frame": true }, headingNote, headingNote), "\n", problem(ex.heading, ctx)] : "",
      "\n", weekMadeNode(ctx.report),
      "\n")
    : null;
  const trees = order.map((c) => {
    const units = (ctx.units.get(c.id) ?? []).filter((u) => u.concepts[0] === c.id);
    const st = newShown([], pictures);
    const w = ctx.writing?.composed.get(c.id);
    const level = ctx.priority?.get(c.id)?.level;
    const flag = level === "high" ? [frame("p", { class: "tag-line", "data-frame": true }, "High priority", h("span", { class: "tag pri" }, "High priority")), "\n"] : "";
    // A prediction shows its own necessary givens. A reused illustration
    // may include the answer, even when all of the writer's text is safe.
    st.foldPictures = !!w && guessesOf(w).length > 0;
    // Figures first: up to two from the course's files, else a key frame from the lecture.
    const figs = !pictures || st.foldPictures ? [] : [...units.filter((u) => u.kind === "figure" && u.image && !u.visual)].sort(byPriority).slice(0, w ? 1 : 2);
    const frameUnit = !pictures || st.foldPictures || figs.length ? undefined : units.find((u) => isClip(u) && u.image);
    const keyFrame = frameUnit
      ? mark(h("figure", { class: "fig", "data-source": frameUnit.sourceId, "data-unit": frameUnit.id, "data-source-page": frameUnit.page },
        img(frameUnit, `The lecture at ${clock(frameUnit.t!)}`),
        h("figcaption", null, frameUnit.title ? [h("b", null, esc(frameUnit.title)), " · "] : "", cite(frameUnit),
          frameUnit.watch ? [" · ", h("span", { class: "watch", "data-watch": frameUnit.watch }, `▶ ${clock(frameUnit.t!)}`)] : "")),
      { k: "figure", unit: frameUnit.id, source: frameUnit.sourceId, cite: plainCite(frameUnit), caption: frameUnit.title ?? `The lecture at ${clock(frameUnit.t!)}` })
      : "";
    if (w && (w.preview || w.prequestion || w.watch || w.coveredBy || w.readings?.some(r=>r.watch))) {
      // Without a figure of its own, the first drawing its explanation uses.
      const drawn = !pictures || st.foldPictures || figs.length || frameUnit ? undefined : w.body.find((b) => b.t === "show" && !!ctx.byId?.get(b.id)?.visual && !!ctx.byId.get(b.id)!.image);
      const from = drawn?.t === "show" ? ctx.byId?.get(drawn.id) : undefined;
      for (const u of [...figs, ...(frameUnit ? [frameUnit] : [])]) st.placed.add(u.id);
      if (drawn && from) (cutout(drawn, ctx) ? st.cut : st.placed).add(from.id);
      const pieces = (w.readings ?? [w]).map((r,i) => [
        w.readings?.[i]?.flexible ? readingHeading(w.readings[i].title,w.readings[i].topics) : "",
        r.preview ? written(r.preview, ctx.byId, "ai lead", "lead", undefined, st) : "",
        !i ? [joined(figs.map((u) => picture(u)), "\n"), keyFrame] : "",
        drawn && from && r.body.includes(drawn) ? drawing(from, drawn, ctx) : "",
        joined(guessesOf(r).map((g) => predict(g, ctx, st)), "\n"),
        r.watch ? written(r.watch, ctx.byId, "ai watchfor", "watchfor", label("Watch for in the lecture"), st) : "",
      ]);
      return section(c.id, `${c.id} ${c.label}`,
        "\n", crumbs(c, ctx.tree), heading(c),
        "\n", flag, joined(pieces, "\n"), sharedHeadings(w),
        "\n", h3("Your questions"),
        "\n", questionSlotNode(c.id, "What do you want to find out? Ask in the Survey dialogue, or write them on the pad."),
        "\n");
    }
    const g = gist(units.filter((u) => u.kind === "passage"));
    const asked = units.filter((u) => u.kind === "problem" && ready(u, ctx)).sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2);
    return section(c.id, `${c.id} ${c.label}`,
      "\n", crumbs(c, ctx.tree), heading(c),
      "\n", flag, joined(figs.map((u) => picture(u)), "\n"), keyFrame,
      "\n", g ? quote(g, pictures) : "",
      "\n", asked.length ? [h3("You'll be asked"), "\n", joined(asked.map((u) => problem(u, ctx)), "\n")] : "",
      "\n", moreFold(units.filter(u => u.kind === "problem" && !ready(u, ctx)), pictures),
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
pre { margin: 6px 0 10px; padding: 10px 12px; background: var(--quote); border: 1px solid var(--rule); border-radius: 6px; font: 13px/1.5 ui-monospace, monospace; white-space: pre-wrap; overflow-wrap: anywhere; tab-size: 4; }
.ai table { border-collapse: collapse; margin: 0 0 10px; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; }
.ai td, .ai th { border: 1px solid var(--rule); padding: 3px 9px; text-align: left; }
.quick { font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 0 0 8px; }
.crumbs { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 0; }
.key { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); padding: 12px 24px 0; margin: 0; }
.ai p { margin: 0 0 10px; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
.ai.lead p { font-size: 16px; }
pre code { background: none; padding: 0; font: inherit; white-space: inherit; }
.refs { font-size: 11px; color: var(--muted); }
.refs::before { content: "— "; }
p.label { font: 600 11px ui-sans-serif, system-ui, sans-serif; letter-spacing: .05em; text-transform: uppercase; color: #8a5a00; margin: 0 0 4px; }
p.label.by { color: #6d28d9; }
.srcs { margin: -4px 0 12px; }
.srcs > details { margin-top: 2px; }
details.src > summary { font-size: 12px; font-weight: 500; }
.gaps { margin: 4px 0 14px; }
.gaps > details { margin-top: 6px; }
.pitfall, .watchfor { margin: 4px 0 14px; padding: 10px 14px; background: var(--warm); border-radius: 4px; }
.pitfall p:last-child, .watchfor p:last-child { margin-bottom: 0; }
.predict { margin: 8px 0 14px; padding: 10px 14px; border: 1px solid #c7d7f5; border-radius: 6px; background: #f7faff; }
.predict .label { color: var(--accent); }
.q { font: 600 15px/1.5 ui-sans-serif, system-ui, sans-serif; margin: 0 0 6px; }
.q p { margin: 4px 0; }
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
details.solution, details.derivation { margin-top: 6px; }
details.derivation { background: #eff8f4; border-radius: 6px; padding: 7px 10px; }
details.derivation > summary { color: #126348; font-size: 13px; }
details.derivation .ai { margin-top: 8px; }
details.hint { margin-bottom: 6px; }
details.hint > summary { color: var(--muted); }
.book { margin: 0 0 12px; padding: 10px 14px; background: #fffaf0; border-left: 3px solid #d99a2b; border-radius: 4px; }
.book img, .book-pages img { display: block; max-width: 100%; height: auto; margin: 4px 0; border-radius: 3px; background: #fff; }
.book > details > summary, .book-pages > summary { color: #8a5a00; font-size: 13px; }
.book > .label { margin: 0 0 2px; }
details.book-pages { margin: 0 0 12px; }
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
