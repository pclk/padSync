// The weekly Overview and Reference pages (plan §6, docs/html-pages.md), filled from the
// pipeline's units by this fixed template: the AI chooses passages, the code lays them out. Every
// piece taken from a source carries data-source="<source id>", so removing that source finds it;
// headings and other scaffolding carry data-frame, so a section with only scaffolding left counts
// as empty (src/lib/sources.ts). Erasable TypeScript only (see lib.ts).

import type { SourceClass } from "./sources.ts";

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
  pastYear?: boolean;
  /** A recording's clip, in seconds. */
  t?: number;
  tEnd?: number;
  /** A figure's picture, or a clip's key frame, as a data:image/jpeg URL. */
  image?: string;
  /** Where the clip plays in Lectern: /watch/<module>/<id>?t=…, as data-watch (pages can't link out;
   *  padSync's Lecture tab reads it and plays the clip from the Mac). */
  watch?: string;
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

export interface PageContext {
  course: string;
  week: number;
  weekInfo?: { n: number; from?: string; label?: string };
  /** The week's concepts that have units, in tree order. */
  concepts: ConceptNode[];
  tree: Map<string, ConceptNode>;
  /** Units by primary concept. */
  units: Map<string, PageUnit[]>;
  /** The page's meta padsync-doc. */
  doc?: string;
  /** Put pictures on the page (default yes): figures and key frames. */
  pictures?: boolean;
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

/** 754 → "12:34", 3754 → "1:02:34". */
export function clock(seconds: number) {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, "0");
  return `${h ? `${h}:` : ""}${mm}:${String(s % 60).padStart(2, "0")}`;
}

/** "Epp ch8.pdf, p. 513", "L09.pptx, slide 12", "L09.mp4, 23:14–25:02"; files without pages are just named. */
const plainCite = (u: PageUnit) =>
  u.t !== undefined
    ? `${u.sourceName}, ${clock(u.t)}${u.tEnd ? `–${clock(u.tEnd)}` : ""}`
    : `${u.sourceName}${u.page && /\.(pdf|pptx)$/i.test(u.sourcePath) ? `, ${/\.pptx$/i.test(u.sourcePath) ? "slide" : "p."} ${u.page}` : ""}`;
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

function problem(u: PageUnit) {
  return `<div class="problem" data-source="${esc(u.sourceId)}" data-unit="${u.id}">
<p class="qtitle">${problemLine(u) || "Problem"}</p>
<blockquote>${paragraphs(u.quote)}</blockquote>
<p class="cite">${cite(u)}</p>
</div>`;
}

/** A recording's clip says so: the words are the lecturer's, as speech recognition heard them. */
const isClip = (u: PageUnit) => u.t !== undefined;

const img = (u: PageUnit, alt: string) => (u.image && /^data:image\/jpeg;base64,[A-Za-z0-9+/]+=*$/.test(u.image) ? `<img src="${u.image}" alt="${esc(alt)}">` : "");

/** A figure from a source: its picture, then its caption (quoted) and where it is. */
function picture(u: PageUnit) {
  return `<figure class="fig" data-source="${esc(u.sourceId)}" data-unit="${u.id}">
${img(u, u.title ?? u.quote ?? "Figure")}
<figcaption>${u.title ? `<b>${esc(u.title)}</b> · ` : ""}${u.quote ? `“${esc(u.quote.replace(/\s+/g, " "))}” · ` : ""}${cite(u)}</figcaption>
</figure>`;
}

function quote(u: PageUnit, pictures = true) {
  const clip = isClip(u);
  return `<figure class="quote${clip ? " lecture" : ""}" data-source="${esc(u.sourceId)}" data-unit="${u.id}"${clip ? ` data-t="${Math.floor(u.t!)}"` : ""}>
${u.title || clip ? `<p class="qtitle">${clip ? '<span class="tag">Lecture</span> ' : ""}${esc(u.title ?? "")}</p>\n` : ""}${clip && pictures ? img(u, `The lecture at ${clock(u.t!)}`) : ""}<blockquote>${paragraphs(u.quote)}</blockquote>
<figcaption>${cite(u)}${clip ? " (transcript)" : ""}${u.watch ? ` · <span class="watch" data-watch="${esc(u.watch)}">▶ ${esc(u.title ?? "Watch")} · ${clock(u.t!)}</span>` : ""}</figcaption>
</figure>`;
}

/** Other concepts this section's pieces also need: the cross-links. */
function alsoNeeds(units: PageUnit[], self: string, tree: Map<string, ConceptNode>) {
  const ids = [...new Set(units.flatMap((u) => u.concepts.slice(1)))].filter((id) => id !== self && tree.has(id));
  const related = relatedTo(self, tree).filter((id) => !ids.includes(id));
  const line = (label: string, xs: string[]) => `<p class="also" data-frame>${label}: ${xs.map((id) => `${esc(id)} ${esc(tree.get(id)!.label)}`).join("; ")}</p>`;
  return (ids.length ? line("Also uses", ids) : "") + (related.length ? line("Related", related) : "");
}

const weekTitle = (ctx: PageContext) => (ctx.week ? `Week ${ctx.week}` : "Unscheduled") + (ctx.weekInfo?.label ? ` · ${ctx.weekInfo.label}` : "");

/**
 * ② Reference: per concept, how each source puts it (quoted, course material first), the AI's
 * marked commentary, then the problems and exercises. Solutions don't go on the page; they come
 * back per concept for the section's hidden solution.
 */
export function renderReference(ctx: PageContext & { commentary: Record<string, string>; review?: boolean }) {
  const solutions: Record<string, string> = {};
  const sections = ctx.concepts.map((c) => {
    const units = [...(ctx.units.get(c.id) ?? [])].sort(byPriority);
    const passages = units.filter((u) => u.kind === "passage");
    const figures = ctx.pictures === false ? [] : units.filter((u) => u.kind === "figure" && u.image).slice(0, 4);
    const problems = units.filter((u) => u.kind === "problem").sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || byPriority(a, b));
    const exercises = units.filter((u) => u.kind === "exercise");
    const sol = problems.filter((u) => u.solution).map((u) => `**${u.title ?? "Problem"}** (${plainCite(u)})\n\n${u.solution!.split(/\n\s*\n/).map((p) => `> ${p.replace(/\s+/g, " ").trim()}`).join("\n>\n")}`);
    if (sol.length) solutions[c.id] = sol.join("\n\n");
    const note = ctx.commentary[c.id];
    return `<section data-concept="${esc(c.id)}" data-title="${esc(`${c.id} ${c.label}`)}">
${crumbs(c, ctx.tree)}${heading(c)}
${passages.length || figures.length ? `<h3 data-frame>How the sources put it</h3>\n${[...figures.map(picture), ...passages.map((u) => quote(u, ctx.pictures !== false))].join("\n")}` : ""}
${note ? `<aside class="commentary" data-frame><p class="label">Commentary (AI, on the sources above)</p><p>${esc(note)}</p></aside>` : ""}
${problems.length ? `<h3 data-frame>Problems</h3>\n${problems.map(problem).join("\n")}` : ""}
${exercises.length ? `<h3 data-frame>Exercises</h3>\n${exercises.map(problem).join("\n")}` : ""}
${alsoNeeds(units, c.id, ctx.tree)}
</section>`;
  });
  if (ctx.concepts.length && ctx.review !== false) sections.push(reviewSection(ctx));
  const title = `${ctx.course} · ${weekTitle(ctx)} Reference`;
  return { html: `${head(title, ctx.doc ?? "", 0.55)}${sections.join("\n")}\n</body>\n</html>\n`, solutions };
}

/**
 * ③ The Reference's last section, Consolidation & Review (plan §7): the week's concepts, the
 * earlier ones they lean on, and the Overview's questions to try now. Its id is review-wNN, so a
 * regenerated Reference keeps its ink; the dialogue on it is the week's review (src/lib/study.ts).
 */
export function reviewSection(ctx: PageContext) {
  const week = String(ctx.week).padStart(2, "0");
  const here = new Set(ctx.concepts.map((c) => c.id));
  const earlier = [...new Set(ctx.concepts.flatMap((c) => [...(ctx.units.get(c.id) ?? []).flatMap((u) => u.concepts.slice(1)), ...relatedTo(c.id, ctx.tree)]))].filter((id) => !here.has(id) && ctx.tree.has(id));
  const asked = ctx.concepts.flatMap((c) => (ctx.units.get(c.id) ?? []).filter((u) => u.kind === "problem").sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2).map((u) => ({ c, u })));
  return `<section data-concept="review-w${week}" data-title="${esc(`${weekTitle(ctx)}: Consolidation & Review`)}">
<h2 data-frame>Consolidation &amp; Review <span class="cid">${esc(weekTitle(ctx))}</span></h2>
<p class="slot" data-frame>What is the one idea of this week? How do these concepts connect, to each other and to earlier weeks? Talk it through, then write and draw it in your own words.</p>
<h3 data-frame>This week</h3>
<ul class="review" data-frame>${ctx.concepts.map((c) => `<li><span class="cid">${esc(c.id)}</span> ${esc(c.label)}</li>`).join("")}</ul>
${earlier.length ? `<h3 data-frame>It builds on</h3>\n<ul class="review" data-frame>${earlier.map((id) => `<li><span class="cid">${esc(id)}</span> ${esc(ctx.tree.get(id)!.label)}</li>`).join("")}</ul>` : ""}
${asked.length ? `<h3 data-frame>Can you do these now?</h3>\n<ul class="review" data-frame>${asked.map(({ c, u }) => `<li>${esc(problemLine(u) || "Problem")} <span class="cid">${esc(c.id)}</span></li>`).join("")}</ul>` : ""}
</section>`;
}

/** The shortest passage that is still a whole thought: the Overview's one-line gist. */
function gist(passages: PageUnit[]) {
  return [...passages].sort((a, b) => Number(isClip(a)) - Number(isClip(b)) || Number(OUTSIDE.test(a.sourcePath)) - Number(OUTSIDE.test(b.sourcePath)) || a.quote.length - b.quote.length).find((u) => u.quote.length >= 40) ?? passages[0];
}

/**
 * ① Overview: per concept, the gist in one quote and the questions you'll be asked (past-year
 * first), unanswered. Readable in ten minutes; the Reference has the rest.
 */
export function renderOverview(ctx: PageContext) {
  const sections = ctx.concepts.map((c) => {
    const units = ctx.units.get(c.id) ?? [];
    const g = gist(units.filter((u) => u.kind === "passage"));
    // Figures first: up to two from the course's files, else a key frame from the lecture.
    const figs = ctx.pictures === false ? [] : [...units.filter((u) => u.kind === "figure" && u.image)].sort(byPriority).slice(0, 2);
    const frame = ctx.pictures === false || figs.length ? undefined : units.find((u) => isClip(u) && u.image);
    const asked = units.filter((u) => u.kind === "problem").sort((a, b) => Number(!!b.pastYear) - Number(!!a.pastYear) || a.quote.length - b.quote.length).slice(0, 2);
    return `<section data-concept="${esc(c.id)}" data-title="${esc(`${c.id} ${c.label}`)}">
${crumbs(c, ctx.tree)}${heading(c)}
${figs.map(picture).join("\n")}${frame ? `<figure class="fig" data-source="${esc(frame.sourceId)}" data-unit="${frame.id}">${img(frame, `The lecture at ${clock(frame.t!)}`)}<figcaption>${frame.title ? `<b>${esc(frame.title)}</b> · ` : ""}${cite(frame)}${frame.watch ? ` · <span class="watch" data-watch="${esc(frame.watch)}">▶ ${clock(frame.t!)}</span>` : ""}</figcaption></figure>` : ""}
${g ? quote(g, false) : ""}
${asked.length ? `<h3 data-frame>You'll be asked</h3>\n${asked.map(problem).join("\n")}` : ""}
<h3 data-frame>Your questions</h3>
<p class="slot" data-frame>Ask them in the Survey dialogue, or write them on the pad.</p>
</section>`;
  });
  const title = `${ctx.course} · ${weekTitle(ctx)} Overview`;
  return `${head(title, ctx.doc ?? "", 0.5)}${sections.join("\n")}\n</body>\n</html>\n`;
}

const CSS = `
:root { --ink: #1d232b; --muted: #5d6875; --rule: #e3e7ec; --quote: #f6f8fa; --accent: #2f6fdf; --warm: #fff7e6; }
body { color: var(--ink); font: 15px/1.55 ui-serif, Georgia, "Times New Roman", serif; }
section { padding: 20px 24px 28px; }
h2 { font: 600 21px/1.25 ui-sans-serif, system-ui, sans-serif; margin: 2px 0 12px; }
h3 { font: 600 12px/1.3 ui-sans-serif, system-ui, sans-serif; letter-spacing: .06em; text-transform: uppercase; color: var(--muted); margin: 20px 0 8px; }
.cid { font: 500 12px ui-monospace, monospace; color: var(--muted); margin-left: 6px; }
.crumbs { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 0; }
figure.quote, .problem { margin: 0 0 12px; padding: 10px 14px; background: var(--quote); border-left: 3px solid var(--rule); border-radius: 4px; }
.problem { border-left-color: var(--accent); background: #f3f7ff; }
figure.fig { margin: 0 0 12px; }
figure.fig img { display: block; max-width: 100%; height: auto; border: 1px solid var(--rule); border-radius: 4px; background: #fff; }
figure.quote img { display: block; max-width: 100%; height: auto; border-radius: 3px; margin: 2px 0 8px; }
.lecture { border-left-color: #8b5cf6; background: #f7f4ff; }
.watch { color: #6d28d9; }
.tag { font: 600 10px ui-sans-serif, system-ui, sans-serif; letter-spacing: .05em; text-transform: uppercase; color: #6d28d9; background: #ede9fe; border-radius: 3px; padding: 1px 5px; }
blockquote { margin: 0; }
blockquote p { margin: 0 0 6px; }
.qtitle { font: 600 13px ui-sans-serif, system-ui, sans-serif; margin: 0 0 4px; }
figcaption, .cite { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin: 4px 0 0; }
figcaption::before, .cite::before { content: "— "; }
.commentary { margin: 4px 0 14px; padding: 10px 14px; background: var(--warm); border-radius: 4px; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; }
.commentary .label { font-weight: 600; font-size: 12px; color: #8a5a00; margin: 0 0 4px; }
.commentary p { margin: 0; }
.also { font: 12px ui-sans-serif, system-ui, sans-serif; color: var(--muted); margin-top: 14px; }
ul.review { margin: 0 0 6px; padding-left: 18px; font: 14px/1.6 ui-sans-serif, system-ui, sans-serif; }
.slot { font: italic 13px ui-sans-serif, system-ui, sans-serif; color: var(--muted); border: 1px dashed var(--rule); border-radius: 4px; padding: 10px 14px; }
`;
