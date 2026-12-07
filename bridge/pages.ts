// The weekly Overview and Reference pages (plan §6, docs/developer/10-courses-and-pipeline.md), laid out by code from the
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

/** A unit (bridge/pipeline.ts) with the source it came from. */
export interface PageUnit {
  id: string;
  kind: "passage" | "problem" | "exercise" | "figure";
  concepts: string[];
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

export const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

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

const emphasis = (prose: string) =>
  esc(prose)
    .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");

/**
 * Inline Markdown: **bold**, *italic*, `code`. Code spans and LaTeX (left for the page's KaTeX)
 * are kept exactly as written, only escaped; emphasis applies to the prose between them.
 */
export function inline(s: string) {
  let out = "";
  let last = 0;
  for (const m of s.matchAll(PROTECTED)) {
    out += emphasis(s.slice(last, m.index));
    out += m[1] !== undefined ? `<code>${esc(m[1])}</code>` : esc(m[0]);
    last = m.index + m[0].length;
  }
  return out + emphasis(s.slice(last));
}

const ORDERED = /^\s*\d+[.)]\s+/;
const UNORDERED = /^\s*[-*•]\s+/;

/** A transcribed page's Markdown as HTML: headings, lists, tables, display maths and paragraphs. */
export function markdown(text: string) {
  const out: string[] = [];
  const lines = text.replace(/\r/g, "").split("\n");
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const h = line.match(/^#{1,6}\s+(.*)$/);
    if (h) {
      out.push(`<p class="mdh"><strong>${inline(h[1])}</strong></p>`);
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

const crumbs = (c: ConceptNode, tree: Map<string, ConceptNode>) => {
  const path: string[] = [];
  for (let p = c.parent ? tree.get(c.parent) : undefined, seen = new Set<string>(); p && !seen.has(p.id); p = p.parent ? tree.get(p.parent) : undefined) {
    seen.add(p.id);
    path.unshift(`${p.id} ${p.label}`);
  }
  return path.length ? `<p class="crumbs" data-frame>${esc(path.join(" › "))}</p>` : "";
};

const heading = (c: ConceptNode) => `<h2 data-frame>${esc(c.label)} <span class="cid">${esc(c.id)}</span></h2>`;

const problemLine = (u: PageUnit) => [u.title, u.marks ? `${u.marks} mark${u.marks === 1 ? "" : "s"}` : "", u.pastYear ? "past year" : ""].filter(Boolean).map((s) => esc(s!)).join(" · ");

const img = (u: PageUnit, alt: string) => (u.image && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(u.image) ? `<img src="${u.image}" alt="${esc(alt)}">` : "");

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

function sourceContent(u: PageUnit, pictures: boolean) {
  if (u.originalPage) return (pictures && img(u, plainCite(u))) || `<p>See the original on ${esc(plainCite(u))}: its maths couldn't be read reliably.</p>`;
  if (isClip(u)) {
    const easy = u.readable ?? readable(u.quote);
    if (easy !== u.quote.trim()) return `<blockquote>${paragraphs(easy)}</blockquote>\n<details class="verbatim"><summary>As said</summary><blockquote>${paragraphs(u.quote)}</blockquote></details>`;
  }
  return `<blockquote>${u.md ? markdown(u.quote) : paragraphs(u.quote)}</blockquote>`;
}

const alsoIn = (u: PageUnit) =>
  u.alsoIn?.length ? ` · also in ${u.alsoIn.map((a) => esc(`${a.sourceName}${a.t !== undefined ? ` ${clock(a.t)}` : pageRef(a.sourceName, a.sourceName, a.page)}`)).join("; ")}` : "";

/** A problem, with its solution folded under it when the files have one. */
function problem(u: PageUnit, pictures = true, open = false, attrs = "") {
  const from = u.solutionFrom ? esc(`${u.solutionFrom.sourceName}${pageRef(u.solutionFrom.sourceName, u.solutionFrom.sourceName, u.solutionFrom.page)}`) : cite(u);
  const sol = u.solution && !u.originalPage
    ? `<details class="solution"${open ? " open" : ""}${u.solutionFrom ? ` data-source="${esc(u.solutionFrom.sourceId)}"` : ""}><summary>${open ? "Worked solution" : "Solution"}</summary><blockquote>${u.md ? markdown(u.solution) : paragraphs(u.solution)}</blockquote><p class="cite">${from}</p></details>`
    : "";
  return `<div class="problem" data-source="${esc(u.sourceId)}" data-unit="${u.id}"${attrs}>
<p class="qtitle">${problemLine(u) || "Problem"}</p>
${sourceContent(u, pictures)}
<p class="cite">${cite(u)}${alsoIn(u)}</p>
${sol}</div>`;
}

/** A recording's clip says so: the words are the lecturer's, as speech recognition heard them. */
const isClip = (u: PageUnit) => u.t !== undefined;

/** A figure from a source: its picture, then its caption (quoted) and where it is. */
function picture(u: PageUnit) {
  return `<figure class="fig" data-source="${esc(u.sourceId)}" data-unit="${u.id}">
${img(u, u.title ?? u.quote ?? "Figure")}
<figcaption>${u.title ? `<b>${esc(u.title)}</b> · ` : ""}${u.quote ? `“${esc(u.quote.replace(/\s+/g, " "))}” · ` : ""}${cite(u)}</figcaption>
</figure>`;
}

function quote(u: PageUnit, pictures = true, why?: string) {
  const clip = isClip(u);
  return `<figure class="quote${clip ? " lecture" : ""}" data-source="${esc(u.sourceId)}" data-unit="${u.id}"${clip ? ` data-t="${Math.floor(u.t!)}"` : ""}>
${u.title || clip ? `<p class="qtitle">${clip ? '<span class="tag">Lecture</span> ' : ""}${esc(u.title ?? "")}</p>\n` : ""}${why ? `<p class="why" data-frame>${inline(why)}</p>` : ""}${clip && pictures ? img(u, `The lecture at ${clock(u.t!)}`) : ""}${sourceContent(u, pictures)}
<figcaption>${cite(u)}${clip ? " (transcript)" : ""}${alsoIn(u)}${u.watch ? ` · <span class="watch" data-watch="${esc(u.watch)}">▶ ${esc(u.title ?? "Watch")} · ${clock(u.t!)}</span>` : ""}</figcaption>
</figure>`;
}

const show = (u: PageUnit, pictures: boolean, why?: string) => (u.kind === "figure" ? (pictures ? picture(u) : "") : u.kind === "passage" ? quote(u, pictures, why) : problem(u, pictures, true));

/**
 * The model's words, wrapped in the data-source of every source they cite (removing any of those
 * sources removes the sentence), with the sources named after them.
 */
function written(s: Said, units: Map<string, PageUnit> | undefined, cls: string, label = "") {
  const cited = s.cite.map((id) => units?.get(id)).filter((u): u is PageUnit => !!u);
  const refs = [...new Set(cited.map(plainCite))].map(esc).join("; ");
  const inner = `<div class="${cls}">${label}<p>${inline(s.text)}${refs ? ` <span class="refs">${refs}</span>` : ""}</p></div>`;
  return [...new Set(cited.map((u) => u.sourceId))].reduce((html, id) => `<div data-source="${esc(id)}">${html}</div>`, inner);
}

function block(b: Block, ctx: PageContext) {
  const pictures = ctx.pictures !== false;
  const u = (id: string) => ctx.byId?.get(id);
  switch (b.t) {
    case "say":
      return written(b, ctx.byId, "ai");
    case "pitfall":
      return written(b, ctx.byId, "ai pitfall", '<p class="label">Watch out</p>');
    case "show": {
      const unit = u(b.id);
      return unit ? show(unit, pictures, b.why) : "";
    }
    case "example": {
      const unit = u(b.id);
      return unit ? `<div class="example"><p class="label" data-frame>Worked example</p>${problem(unit, pictures, true)}</div>` : "";
    }
    case "compare": {
      const units = b.ids.map(u).filter((x): x is PageUnit => !!x);
      return `<div class="compare">${written(b, ctx.byId, "ai")}<div class="cols">${units.map((x) => show(x, pictures)).join("")}</div></div>`;
    }
  }
}

/** Other concepts this section's pieces also need: the cross-links. */
function alsoNeeds(units: PageUnit[], self: string, tree: Map<string, ConceptNode>) {
  const ids = [...new Set(units.filter((u) => u.concepts[0] === self).flatMap((u) => u.concepts.slice(1)))].filter((id) => id !== self && tree.has(id));
  const related = relatedTo(self, tree).filter((id) => !ids.includes(id));
  const line = (label: string, xs: string[]) => `<p class="also" data-frame>${label}: ${xs.map((id) => `${esc(id)} ${esc(tree.get(id)!.label)}`).join("; ")}</p>`;
  return (ids.length ? line("Also uses", ids) : "") + (related.length ? line("Related", related) : "");
}

const weekTitle = (ctx: PageContext) => (ctx.week ? `Week ${ctx.week}` : "Unscheduled") + (ctx.weekInfo?.label ? ` · ${ctx.weekInfo.label}` : "");

const byPastYear = (a: PageUnit, b: PageUnit) => Number(!!b.pastYear) - Number(!!a.pastYear) || byPriority(a, b);

/** A concept's section as the model wrote it: the explanation, the questions to check yourself, the problems, and what's left. */
function writtenSection(c: ConceptNode, w: Composed, ctx: PageContext) {
  const pictures = ctx.pictures !== false;
  const units = ctx.units.get(c.id) ?? [];
  const used = new Set<string>();
  for (const b of w.body) {
    if (b.t === "show" || b.t === "example") used.add(b.id);
    if (b.t === "compare") b.ids.forEach((id) => used.add(id));
  }
  const problems = w.problems.map((id) => ctx.byId?.get(id)).filter((x): x is PageUnit => !!x && x.concepts[0] === c.id);
  for (const p of problems) used.add(p.id);
  // What the model wasn't shown, and what it chose not to show: nothing is lost, it's folded away.
  const folded = new Set([...(ctx.writing?.alsoIn.values() ?? [])].flat().map((a) => a.id));
  const more = (ctx.writing?.rest.get(c.id) ?? []).concat(units.filter((u) => (u.kind === "passage" || u.kind === "figure") && u.concepts[0] === c.id && !used.has(u.id) && !folded.has(u.id)))
    .filter((u, i, all) => all.findIndex((x) => x.id === u.id) === i && !used.has(u.id))
    .sort(byPriority);
  const checks = [
    ...(w.prequestion ? [{ q: w.prequestion.q, a: w.prequestion, label: "From the Overview" }] : []),
    ...w.recall.map((r) => ({ q: r.q, a: r as Said, label: "" })),
  ];
  return `${w.body.map((b) => block(b, ctx)).join("\n")}
${checks.length ? `<h3 data-frame>Check yourself</h3>\n${checks.map((r) => `<div class="recall"><p class="q">${r.label ? `<span class="tag">${r.label}</span> ` : ""}${inline(r.q)}</p><details><summary>Answer</summary>${written(r.a, ctx.byId, "ai")}</details></div>`).join("\n")}` : ""}
${problems.length ? `<h3 data-frame>Problems</h3>\n${problems.map((u) => problem(u, pictures)).join("\n")}` : ""}
${more.length ? `<details class="more"><summary>More from your sources (${more.length})</summary>\n${more.map((u) => show(u, pictures)).join("\n")}</details>` : ""}`;
}

/** A concept's section without writing: its figures and passages, then its problems. */
function plainSection(c: ConceptNode, ctx: PageContext) {
  const units = [...(ctx.units.get(c.id) ?? [])].filter((u) => u.concepts[0] === c.id).sort(byPriority);
  const passages = units.filter((u) => u.kind === "passage");
  const figures = ctx.pictures === false ? [] : units.filter((u) => u.kind === "figure" && u.image).slice(0, 4);
  const problems = units.filter((u) => u.kind === "problem").sort(byPastYear);
  const exercises = units.filter((u) => u.kind === "exercise");
  return `${passages.length || figures.length ? `<h3 data-frame>How the sources put it</h3>\n${[...figures.map(picture), ...passages.map((u) => quote(u, ctx.pictures !== false))].join("\n")}` : ""}
${problems.length ? `<h3 data-frame>Problems</h3>\n${problems.map((u) => problem(u, ctx.pictures !== false)).join("\n")}` : ""}
${exercises.length ? `<h3 data-frame>Exercises</h3>\n${exercises.map((u) => problem(u, ctx.pictures !== false)).join("\n")}` : ""}`;
}

/**
 * ② Reference: per concept, one explanation that blends the sources (or, without writing, the
 * sources as they are), questions to check yourself, then its problems with their solutions folded.
 * The solutions also come back per concept for the section's hidden solution (the AI grades with it).
 */
export function renderReference(ctx: PageContext & { review?: boolean }) {
  const solutions: Record<string, string> = {};
  const sections = ctx.concepts.map((c) => {
    const units = ctx.units.get(c.id) ?? [];
    const problems = units.filter((u) => u.kind === "problem" && u.concepts[0] === c.id).sort(byPastYear);
    const sol = problems.filter((u) => u.solution).map((u) => `**${u.title ?? "Problem"}** (${plainCite(u)})\n\n${u.solution!.split(/\n\s*\n/).map((p) => `> ${p.replace(/\s+/g, " ").trim()}`).join("\n>\n")}`);
    for (const p of ctx.extras?.practice?.[c.id] ?? []) if (p.unit.solution) sol.push(`**${p.unit.title ?? "Problem"}** (${plainCite(p.unit)}, practice)\n\n${p.unit.solution.split(/\n\s*\n/).map((x) => `> ${x.replace(/\s+/g, " ").trim()}`).join("\n>\n")}`);
    if (sol.length) solutions[c.id] = sol.join("\n\n");
    const w = ctx.writing?.composed.get(c.id);
    return `<section data-concept="${esc(c.id)}" data-title="${esc(`${c.id} ${c.label}`)}">
${crumbs(c, ctx.tree)}${heading(c)}
${w ? writtenSection(c, w, ctx) : plainSection(c, ctx)}
${practiceBlock(c, ctx)}
${alsoNeeds(units, c.id, ctx.tree)}
${missingLine(ctx.report?.concepts.find((r) => r.concept === c.id))}
${madeBlock(ctx.report?.concepts.find((r) => r.concept === c.id))}
${forYouBlock(ctx.forYou?.get(c.id), ctx)}
</section>`;
  });
  if (ctx.concepts.length && ctx.review !== false) sections.push(reviewSection(ctx));
  const key = ctx.writing?.composed.size ? `<p class="key" data-frame>Shaded blocks are your sources, word for word. Plain text joining them is written by AI from the sources named after it, and was checked against them.</p>\n` : "";
  const title = `${ctx.course} · ${weekTitle(ctx)} Reference`;
  return { html: `${head(title, ctx.doc ?? "", 0.55)}${key}${sections.join("\n")}\n</body>\n</html>\n`, solutions };
}

/**
 * What a concept's sources don't have, said rather than left to wonder about (plan 2.1), with where
 * to look: one of its own sources the page folded away, a linked or earlier concept that has it, or
 * the Recite dialogue. Nothing here is written by the model.
 */
export function missingLine(r: ConceptReport | undefined) {
  if (!r?.missing.length) return "";
  const where = r.leads.map((l) => {
    if (l.unit) return `${ROLE_LABELS[l.role]}: ${esc(l.unit.sourceName)}${l.unit.page ? `, p. ${l.unit.page}` : ""}, under <i>More from your sources</i>`;
    if (l.concept) return `${ROLE_LABELS[l.role]}: <span class="cid">${esc(l.concept.id)}</span> ${esc(l.concept.label)} has one`;
    return "";
  }).filter(Boolean);
  return `<p class="gap" data-frame data-missing="${r.missing.join(" ")}"><b>Not in your sources:</b> ${r.missing.map((m) => ROLE_LABELS[m]).join(", ")}.${where.length ? ` Try ${where.join("; ")}.` : ""} Or ask for one in the Recite dialogue.</p>`;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * How a concept's section was made (plan 1.2), folded at its end: what the writing was given, what
 * code and the check took out of it and why, or why the sources are shown as they are. It opens
 * over the page, so it never moves ink.
 */
export function madeBlock(r: ConceptReport | undefined) {
  if (!r) return "";
  const notes: string[] = [];
  const summary: string[] = [];
  if (r.written) {
    summary.push(`from ${plural(r.sources, "source")}`);
    notes.push(`Written by AI from ${plural(r.sources, "of your sources", "of your sources")}${r.problems ? ` and ${plural(r.problems, "problem")}` : ""}, then checked sentence by sentence against what each sentence cites.${r.rewritten ? " Written again for what students who read it still found hard." : ""}`);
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
  return `<details class="made" data-frame><summary>How this section was made · ${summary.join(" · ")}</summary>${notes.map((n) => `<p>${n}</p>`).join("")}</details>`;
}

/** The week's top: written from the concepts' checked previews; what the check took out of it. */
export function weekMadeBlock(r: WeekReport | undefined) {
  if (!r) return "";
  const written = r.concepts.filter((c) => c.written).length;
  const rejected = r.rejected.length ? `<p>The check rejected ${plural(r.rejected.length, "sentence")} of this summary, left out here; ${r.rejected.length === 1 ? "its" : "their"} words and the reasons are in the run's steps on the course's Sources page.</p>` : "";
  return `<details class="made" data-frame><summary>How this page was made · ${written} of ${plural(r.concepts.length, "concept")} written${r.rejected.length ? ` · ${plural(r.rejected.length, "sentence")} rejected` : ""}</summary><p>The summary and why it matters are written by AI from the concepts' previews, which were checked against your sources; then the summary itself was checked against them.</p>${rejected}<p>Each concept's section on the Reference says how it was made, at its end.</p></details>`;
}

/**
 * Where the questions you asked about a concept appear (plan 2.2): padSync fills the slot from your
 * study record when the page is shown (src/lib/your-questions.ts), in the hint's own room, so it
 * never moves ink. Elsewhere the hint stays.
 */
export const questionSlot = (concept: string, hint: string) => `<div class="your-questions-slot" style="display:flow-root" data-study-questions="${esc(concept)}" data-frame><p class="slot" data-frame>${esc(hint)}</p></div>`;

const BASIS: Record<ForYou["basis"][number]["kind"], string> = { gap: "You couldn't yet explain", misconception: "You thought", question: "You asked" };
const day = (ms: number) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

/**
 * The student's own block (plan 2.3), last in the section so it never moves what's above it: what
 * their dialogues left open, the sources to look at again, a pitfall for a misconception and
 * questions to check, all checked against the sources like the rest. `data-personal` marks it, so a
 * refresh that changes only this block applies without a preview.
 */
export function forYouBlock(f: ForYou | undefined, ctx: PageContext) {
  if (!f || (!f.body.length && !f.recall.length)) return "";
  const latest = Math.max(...f.basis.map((b) => b.at).filter((x) => x > 0), 0);
  return `<aside class="for-you" data-personal data-frame>
<p class="label">For you${latest ? ` · from your dialogues, last on ${day(latest)}` : ""}</p>
<ul class="basis">${f.basis.slice(0, 4).map((b) => `<li><b>${BASIS[b.kind]}:</b> ${inline(b.text)}</li>`).join("")}</ul>
${f.body.map((b) => block(b, ctx)).join("\n")}
${f.recall.length ? `<div class="recall-group">${f.recall.map((r) => `<div class="recall"><p class="q">${inline(r.q)}</p><details><summary>Answer</summary>${written(r, ctx.byId, "ai")}</details></div>`).join("\n")}</div>` : ""}
</aside>`;
}

const VIA: Record<PracticeItem["via"], string> = { concept: "uses this", related: "linked concept", earlier: "builds on" };

/**
 * A concept's practice from across the course (FT-036): tutorial problems, then past-paper ones,
 * each with where it's from (its week, and why it's here) and its solution folded under it.
 */
function practiceBlock(c: ConceptNode, ctx: PageContext) {
  const items = ctx.extras?.practice?.[c.id] ?? [];
  if (!items.length) return "";
  const one = (p: PracticeItem) => {
    const badge = `<p class="cite practice-from" data-frame>${p.unit.pastYear ? "Past paper" : "Tutorial"}${p.week !== undefined ? ` · Week ${p.week}` : ""} · ${VIA[p.via]}</p>`;
    return `${badge}\n${problem(p.unit, ctx.pictures !== false, false, ` data-practice="${p.via}" data-kind="${p.unit.pastYear ? "past-paper" : "tutorial"}"${p.week !== undefined ? ` data-week="${p.week}"` : ""}`)}`;
  };
  return `<h3 data-frame>Practice from across the course</h3>\n${items.map(one).join("\n")}`;
}

/**
 * ③ The Reference's last section, Consolidation & Review (plan §7): the week's one idea, its
 * concepts and the earlier ones they lean on, questions mixed in from earlier weeks, and what the
 * past papers ask. Its id is review-wNN, so a regenerated Reference keeps its ink; the dialogue on
 * it is the week's review (src/lib/study.ts).
 */
export function reviewSection(ctx: PageContext) {
  const week = String(ctx.week).padStart(2, "0");
  const here = new Set(ctx.concepts.map((c) => c.id));
  const earlier = ctx.extras?.buildsOn.map((b) => b.id) ?? [...new Set(ctx.concepts.flatMap((c) => [...(ctx.units.get(c.id) ?? []).flatMap((u) => u.concepts.slice(1)), ...relatedTo(c.id, ctx.tree)]))].filter((id) => !here.has(id) && ctx.tree.has(id));
  const asked = ctx.concepts.flatMap((c) => (ctx.units.get(c.id) ?? []).filter((u) => u.kind === "problem" && u.concepts[0] === c.id).sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2).map((u) => ({ c, u })));
  const one = ctx.writing?.week.oneIdea;
  const papers = ctx.extras?.pastPapers.filter((p) => p.papers.length) ?? [];
  return `<section data-concept="review-w${week}" data-title="${esc(`${weekTitle(ctx)}: Consolidation & Review`)}">
<h2 data-frame>Consolidation &amp; Review <span class="cid">${esc(weekTitle(ctx))}</span></h2>
${one ? `<h3 data-frame>The week in one idea</h3>\n${written(one, undefined, "ai")}` : ""}
<p class="slot" data-frame>What is the one idea of this week? How do these concepts connect, to each other and to earlier weeks? Talk it through, then write and draw it in your own words.</p>
<h3 data-frame>This week</h3>
<ul class="review" data-frame>${ctx.concepts.map((c) => `<li><span class="cid">${esc(c.id)}</span> ${esc(c.label)}</li>`).join("")}</ul>
${earlier.length ? `<h3 data-frame>It builds on</h3>\n<ul class="review" data-frame>${earlier.map((id) => `<li><span class="cid">${esc(id)}</span> ${esc(ctx.tree.get(id)?.label ?? "")}</li>`).join("")}</ul>` : ""}
${papers.length ? `<h3 data-frame>What past papers ask</h3>\n<ul class="review" data-frame>${papers.map((p) => `<li><span class="cid">${esc(p.id)}</span> ${esc(ctx.tree.get(p.id)?.label ?? "")}: ${p.papers.length} paper${p.papers.length === 1 ? "" : "s"} (${esc(p.papers.join(", "))})</li>`).join("")}</ul>` : ""}
${asked.length ? `<h3 data-frame>Can you do these now?</h3>\n<ul class="review" data-frame>${asked.map(({ c, u }) => `<li>${esc(problemLine(u) || "Problem")} <span class="cid">${esc(c.id)}</span></li>`).join("")}</ul>` : ""}
${ctx.extras?.interleave.length ? `<h3 data-frame>From earlier weeks</h3>\n${ctx.extras.interleave.map((u) => problem(u, ctx.pictures !== false)).join("\n")}` : ""}
</section>`;
}

/** The shortest passage that is still a whole thought: the Overview's one-line gist without writing. */
function gist(passages: PageUnit[]) {
  return [...passages].sort((a, b) => Number(isClip(a)) - Number(isClip(b)) || Number(OUTSIDE.test(a.sourcePath)) - Number(OUTSIDE.test(b.sourcePath)) || a.quote.length - b.quote.length).find((u) => u.quote.length >= 40) ?? passages[0];
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The week's concepts as a map: what they build on (left) and the week's own (right), with a line
 * where a concept uses another. Inline SVG, so it scales and needs no picture.
 */
export function conceptMap(ctx: PageContext) {
  const right = ctx.concepts;
  const left = (ctx.extras?.buildsOn ?? []).map((b) => ctx.tree.get(b.id)).filter((x): x is ConceptNode => !!x).slice(0, 10);
  if (right.length < 2 && !left.length) return "";
  const row = 30;
  const h = Math.max(right.length, left.length) * row + 20;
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
  return `<figure class="map" data-frame><svg viewBox="0 0 ${w} ${h}" width="${w}" role="img" aria-label="How this week's concepts connect">
<style>.map rect{fill:#fff;stroke:#c8d0da}.here rect{fill:#eef4ff;stroke:#2f6fdf}.map text{font:12px ui-sans-serif,system-ui,sans-serif;fill:#1d232b}.edge{fill:none;stroke:#9aa5b1;stroke-width:1.2}.tree{fill:none;stroke:#2f6fdf;stroke-width:1}</style>
${edges.join("")}${left.map((c, i) => box(c, xl, i, "before")).join("")}${right.map((c, i) => box(c, xr + depth(c) * 12, i, "here")).join("")}
</svg><figcaption>${left.length ? "Left: earlier concepts this week builds on. " : ""}Right: this week's concepts.</figcaption></figure>`;
}

/**
 * ① Overview, read before the lecture: the week at a glance (what it's about, why it matters, a map,
 * what to refresh from earlier weeks, where it's heading), then per concept a preview, a figure, a
 * question to guess at now and what to watch for in the lecture. Readable in about ten minutes.
 */
export function renderOverview(ctx: PageContext) {
  const pictures = ctx.pictures !== false;
  const wk = ctx.writing?.week;
  const ex = ctx.extras;
  const refresh = ex?.buildsOn.filter((b) => b.q) ?? [];
  const glance = ctx.concepts.length && (wk?.summary || wk?.why || ex?.heading || refresh.length || ctx.concepts.length > 1)
    ? `<section data-concept="survey-w${String(ctx.week).padStart(2, "0")}" data-title="${esc(`${weekTitle(ctx)} at a glance`)}">
<h2 data-frame>${esc(weekTitle(ctx))} at a glance</h2>
${wk?.summary ? written(wk.summary, undefined, "ai lead") : ""}
${wk?.why ? `<h3 data-frame>Why it matters</h3>\n${written(wk.why, undefined, "ai")}` : ""}
${conceptMap(ctx)}
${refresh.length ? `<h3 data-frame>Refresh first</h3>\n${refresh.map((b) => `<div class="recall"><p class="q"><span class="cid">${esc(b.id)} · week ${b.week}</span> ${inline(b.q!)}</p>${b.a ? `<details><summary>Answer</summary>${written({ text: b.a, cite: b.cite ?? [] }, ctx.byId, "ai")}</details>` : ""}</div>`).join("\n")}` : ""}
${ex?.heading ? `<h3 data-frame>Where this is heading</h3>\n<p class="slot" data-frame>A past exam question on this week. Don't try it yet: notice what it asks, and come back after the Reference.</p>\n${problem(ex.heading, pictures)}` : ""}
${weekMadeBlock(ctx.report)}
</section>`
    : "";
  // Most important first, when padSync sent its priorities (a concept it didn't rank keeps its place after them).
  const order = ctx.priority
    ? [...ctx.concepts].sort((a, b) => (ctx.priority!.get(a.id)?.rank ?? Infinity) - (ctx.priority!.get(b.id)?.rank ?? Infinity))
    : ctx.concepts;
  const sections = order.map((c) => {
    const units = (ctx.units.get(c.id) ?? []).filter((u) => u.concepts[0] === c.id);
    const w = ctx.writing?.composed.get(c.id);
    const level = ctx.priority?.get(c.id)?.level;
    const flag = level === "high" ? `<p class="tag-line" data-frame><span class="tag pri">High priority</span> important in the course, examined soon, and not yet known well</p>\n` : "";
    // Figures first: up to two from the course's files, else a key frame from the lecture.
    const figs = !pictures ? [] : [...units.filter((u) => u.kind === "figure" && u.image)].sort(byPriority).slice(0, w ? 1 : 2);
    const frame = !pictures || figs.length ? undefined : units.find((u) => isClip(u) && u.image);
    const frameHtml = frame ? `<figure class="fig" data-source="${esc(frame.sourceId)}" data-unit="${frame.id}">${img(frame, `The lecture at ${clock(frame.t!)}`)}<figcaption>${frame.title ? `<b>${esc(frame.title)}</b> · ` : ""}${cite(frame)}${frame.watch ? ` · <span class="watch" data-watch="${esc(frame.watch)}">▶ ${clock(frame.t!)}</span>` : ""}</figcaption></figure>` : "";
    if (w && (w.preview || w.prequestion || w.watch)) {
      return `<section data-concept="${esc(c.id)}" data-title="${esc(`${c.id} ${c.label}`)}">
${crumbs(c, ctx.tree)}${heading(c)}
${flag}${w.preview ? written(w.preview, ctx.byId, "ai lead") : ""}
${figs.map(picture).join("\n")}${frameHtml}
${w.prequestion ? `<div class="predict"><p class="label" data-frame>Guess before the lecture</p><p class="q">${inline(w.prequestion.q)}</p><p class="slot" data-frame>Write your guess on the pad. The Reference has the answer.</p></div>` : ""}
${w.watch ? written(w.watch, ctx.byId, "ai watchfor", '<p class="label">Watch for in the lecture</p>') : ""}
<h3 data-frame>Your questions</h3>
${questionSlot(c.id, "What do you want to find out? Ask in the Survey dialogue, or write them on the pad.")}
</section>`;
    }
    const g = gist(units.filter((u) => u.kind === "passage"));
    const asked = units.filter((u) => u.kind === "problem").sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2);
    return `<section data-concept="${esc(c.id)}" data-title="${esc(`${c.id} ${c.label}`)}">
${crumbs(c, ctx.tree)}${heading(c)}
${flag}${figs.map(picture).join("\n")}${frameHtml}
${g ? quote(g, pictures) : ""}
${asked.length ? `<h3 data-frame>You'll be asked</h3>\n${asked.map((u) => problem(u, pictures)).join("\n")}` : ""}
<h3 data-frame>Your questions</h3>
${questionSlot(c.id, "Ask them in the Survey dialogue, or write them on the pad.")}
</section>`;
  });
  const title = `${ctx.course} · ${weekTitle(ctx)} Overview`;
  return `${head(title, ctx.doc ?? "", 0.5)}${glance}${sections.join("\n")}\n</body>\n</html>\n`;
}

const CSS = `
:root { --ink: #1d232b; --muted: #5d6875; --rule: #e3e7ec; --quote: #f6f8fa; --accent: #2f6fdf; --warm: #fff7e6; }
body { color: var(--ink); font: 15px/1.55 ui-serif, Georgia, "Times New Roman", serif; }
section { padding: 20px 24px 28px; }
h2 { font: 600 21px/1.25 ui-sans-serif, system-ui, sans-serif; margin: 2px 0 12px; }
h3 { font: 600 12px/1.3 ui-sans-serif, system-ui, sans-serif; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 20px 0 8px; }
.cid { font: 500 12px ui-monospace, monospace; color: var(--muted); margin-left: 6px; }
.crumbs { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 0; }
.key { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); padding: 12px 24px 0; margin: 0; }
.ai p { margin: 0 0 10px; font: 15px/1.6 ui-sans-serif, system-ui, sans-serif; }
.ai.lead p { font-size: 16px; }
.refs { font-size: 11px; color: var(--muted); white-space: nowrap; }
.refs::before { content: "— "; }
.label { font: 600 11px ui-sans-serif, system-ui, sans-serif; letter-spacing: .05em; text-transform: uppercase; color: #8a5a00; margin: 0 0 4px; }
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
