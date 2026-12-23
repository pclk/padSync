import DOMPurify from "dompurify";
import { tex } from "./tex";
import { SCREEN_HEIGHT, type HtmlSide, type SectionData } from "./types";

export type { HtmlSide };

// padSync HTML pages: a generated page (study notes, figures, SVG, maths) shown on the left of each
// section, with the drawing pad on the right. A page file is one HTML document whose top-level
// <section data-concept="…"> elements become padSync sections, so regenerating the page can find
// each section's ink again by its concept. The format is in docs/developer/10-courses-and-pipeline.md.
//
// The HTML is rendered inline (not in an iframe), so the lasso's Copy image, export and the iPad
// app's renderer capture it like any other content. That rules out scripts: pages are sanitised
// with DOMPurify on import and again on every render, since a section can arrive from another
// device. Interactivity is what HTML and CSS do alone.

export const HTML_WIDTH_DEFAULT = 0.5;
export const MAX_HTML_PAGE_CHARS = 4_000_000;
/** A course page with its slides and book pages in it (src/lib/run-pictures.ts); each section still has its own limit below. */
export const MAX_COURSE_PAGE_CHARS = 50_000_000;
export const MAX_HTML_SECTIONS = 300;
/** A section's data, as synced, stays under this many UTF-8 bytes: within a push (2.5 MB) and far
 *  inside the room's row limit (6 MB), so one page can never hold up sync. Bigger ones are split. */
export const MAX_HTML_SECTION_BYTES = 2_000_000;
const utf8 = new TextEncoder();
const bytesOf = (v: unknown) => utf8.encode(JSON.stringify(v)).byteLength;

export const htmlWidth = (h: HtmlSide) => Math.min(0.8, Math.max(0.3, h.width ?? HTML_WIDTH_DEFAULT));

/** Whether a file looks like an HTML page (by name or type). */
export const isHtmlFile = (f: { name: string; type: string }) => f.type === "text/html" || /\.x?html?$/i.test(f.name);

// ---------------------------------------------------------------------------------------------
// Sanitising

const FORBID_TAGS = ["script", "style", "link", "meta", "base", "iframe", "frame", "frameset", "object", "embed", "form", "noscript", "template", "portal"];
const FORBID_ATTR = ["srcset", "ping", "formaction", "action"];
const LINK_ATTRS = new Set(["src", "href", "xlink:href", "poster", "background"]);
const SAFE_LINK = /^(?:https:|data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]|#)/i;

let purifier: ReturnType<typeof DOMPurify> | null = null;

const PURIFY_CONFIG = {
  FORBID_TAGS,
  FORBID_ATTR,
  // DOMPurify's own default, with https: and data:image/ the only schemes (it checks every attribute value).
  ALLOWED_URI_REGEXP: /^(?:https:|data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]|#|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
};

function getPurifier() {
  if (!purifier) {
    purifier = DOMPurify(globalThis.window);
    // Links and pictures only from https:, inline image data or the page itself (#id): nothing
    // relative, which would reach padSync's own origin.
    purifier.addHook("uponSanitizeAttribute", (_node, data) => {
      if (LINK_ATTRS.has(data.attrName) && !SAFE_LINK.test(data.attrValue.trim())) data.keepAttr = false;
    });
  }
  return purifier;
}

/** The body HTML with anything that runs code or loads a page removed (DOMPurify, html + svg + MathML).
 *  Fails closed: without a DOM to sanitise with, nothing is let through. */
export function sanitizeHtml(html: string): string {
  const p = getPurifier();
  if (!p.isSupported) return "";
  return p.sanitize(html, PURIFY_CONFIG);
}

const PURIFY_FRAGMENT_CONFIG = { ...PURIFY_CONFIG, RETURN_DOM_FRAGMENT: true as const };

/** Sanitises directly to a DocumentFragment, avoiding a redundant HTML serialize + innerHTML re-parse. */
function sanitizeFragment(html: string): DocumentFragment | null {
  const p = getPurifier();
  if (!p.isSupported) return null;
  return p.sanitize(html, PURIFY_FRAGMENT_CONFIG);
}

// ---------------------------------------------------------------------------------------------
// CSS: every rule is scoped to the page column so a page can't restyle padSync.

interface Rule {
  prelude: string;
  /** The text between the braces; null for a statement such as @import …; */
  block: string | null;
}

/** Splits CSS into its top-level rules, skipping comments and respecting strings. */
export function cssRules(css: string): Rule[] {
  const out: Rule[] = [];
  const s = css.replace(/\/\*[\s\S]*?\*\//g, "");
  let i = 0;
  while (i < s.length) {
    let j = i;
    let quote = "";
    // The prelude runs to a "{" or a ";" outside strings.
    while (j < s.length) {
      const c = s[j];
      if (quote) {
        if (c === "\\") j++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "{" || c === ";") break;
      j++;
    }
    const prelude = s.slice(i, j).trim();
    if (j >= s.length) {
      if (prelude) out.push({ prelude, block: null });
      break;
    }
    if (s[j] === ";") {
      if (prelude) out.push({ prelude, block: null });
      i = j + 1;
      continue;
    }
    let depth = 1;
    let k = j + 1;
    quote = "";
    while (k < s.length && depth > 0) {
      const c = s[k];
      if (quote) {
        if (c === "\\") k++;
        else if (c === quote) quote = "";
      } else if (c === '"' || c === "'") quote = c;
      else if (c === "{") depth++;
      else if (c === "}") depth--;
      k++;
    }
    out.push({ prelude, block: s.slice(j + 1, depth === 0 ? k - 1 : k) });
    i = k;
  }
  return out;
}

const HOISTED = /^@(font-face|(-webkit-)?keyframes|property|counter-style)\b/i;
const NESTED = /^@(media|supports|container|layer)\b/i;

/** `html`, `body` and `:root` in a selector mean the page column. */
const rootSelector = (sel: string) => sel.replace(/(^|[\s,>+~(])(?::root|html|body)(?![\w-])/gi, "$1:scope");

/** Only inline data and https: in url(); a page must not reach padSync's own origin. */
const safeDecls = (decls: string) => decls.replace(/url\(\s*(?!['"]?(?:data:|https:))[^)]*\)/gi, "none").replace(/expression\s*\(/gi, "(");

function scopeRules(rules: Rule[]): string {
  return rules
    .map(({ prelude, block }) => {
      if (block === null) return ""; // @import, @charset, @namespace: dropped
      if (NESTED.test(prelude)) return `${prelude}{${scopeRules(cssRules(block))}}`;
      if (prelude.startsWith("@")) return ""; // @page, @font-palette-values…, and the hoisted ones
      return `${rootSelector(prelude)}{${safeDecls(block)}}`;
    })
    .join("\n");
}

const scopedCssCache = new Map<string, string>();
const MAX_SCOPED_CSS_CACHE = 200;

/** The page's CSS made safe to put inline: rules inside `@scope (scope)`, fonts and keyframes outside. */
export function scopeCss(css: string, scope = ".html-page"): string {
  const key = `${scope}\u0000${css}`;
  const hit = scopedCssCache.get(key);
  if (hit !== undefined) {
    scopedCssCache.delete(key);
    scopedCssCache.set(key, hit);
    return hit;
  }
  const rules = cssRules(css);
  const hoisted = rules.filter((r) => r.block !== null && HOISTED.test(r.prelude)).map((r) => `${r.prelude}{${safeDecls(r.block!)}}`);
  const inner = scopeRules(rules.filter((r) => !HOISTED.test(r.prelude)));
  const out = [...hoisted, `@scope (${scope}) {\n${inner}\n}`].join("\n");
  if (scopedCssCache.size >= MAX_SCOPED_CSS_CACHE) scopedCssCache.delete(scopedCssCache.keys().next().value!);
  scopedCssCache.set(key, out);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Maths: <span data-math>x^2</span>, <div data-math="display">…</div>, and \( … \) / \[ … \] in text.

const DELIMS = /\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;

function renderMathIn(root: ParentNode, rawHint?: string) {
  const doc = (root as Node).ownerDocument ?? (root as Document);
  const mayHaveAttr = rawHint === undefined || rawHint.includes("data-math");
  const mayHaveDelim = rawHint === undefined || rawHint.includes("\\(") || rawHint.includes("\\[");
  if (!mayHaveAttr && !mayHaveDelim) return;
  if (mayHaveAttr) {
    for (const el of root.querySelectorAll<HTMLElement>("[data-math]")) {
      const display = el.dataset.math === "display" || el.tagName === "DIV";
      el.innerHTML = tex(el.textContent ?? "", display);
      el.removeAttribute("data-math");
      el.classList.add(display ? "math-block" : "math-inline");
    }
  }
  if (!mayHaveDelim) return;
  const walker = doc.createTreeWalker(root as Node, 4 /* NodeFilter.SHOW_TEXT */);
  const texts: Text[] = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (/\\[([]/.test(n.nodeValue ?? "") && !(n.parentElement?.closest("code, pre, .katex"))) texts.push(n as Text);
  for (const t of texts) {
    const src = t.nodeValue ?? "";
    const html = src.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[c]!).replace(DELIMS, (_m, inline?: string, display?: string) => {
      const raw = (inline ?? display ?? "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
      return display !== undefined ? `<span class="math-block">${tex(raw, true)}</span>` : tex(raw, false);
    });
    const span = doc.createElement("span");
    span.innerHTML = html;
    t.replaceWith(...span.childNodes);
  }
}

// ---------------------------------------------------------------------------------------------
// Rendering

/** Pages kept rendered: a long course notebook's pages, and its neighbours', fit. */
export const MAX_HTML_CACHE_ENTRIES = 350;
/** And at most this many characters of input and output together, however big the pages. */
export const MAX_HTML_CACHE_CHARS = 48_000_000;
const rendered = new Map<string, string>();
let renderedChars = 0;
export const htmlCacheStats = { hits: 0, misses: 0 };

/**
 * The section's page HTML ready for innerHTML: sanitised again, maths rendered. Cached by content,
 * forgetting the least recently used page when full (never all of them at once, which made the
 * 201st page of a long notebook re-render every page scrolled back to).
 */
export function renderHtmlBody(body: string): string {
  const hit = rendered.get(body);
  if (hit !== undefined) {
    htmlCacheStats.hits++;
    // Most recently used last.
    rendered.delete(body);
    rendered.set(body, hit);
    return hit;
  }
  htmlCacheStats.misses++;
  const hasMath = body.includes("data-math") || body.includes("\\(") || body.includes("\\[");
  let out = "";
  if (!hasMath) {
    out = sanitizeHtml(body);
  } else {
    const frag = sanitizeFragment(body);
    if (frag) {
      renderMathIn(frag, body);
      const div = document.createElement("div");
      div.append(frag);
      out = div.innerHTML;
    }
  }
  rendered.set(body, out);
  renderedChars += body.length + out.length;
  while (rendered.size > MAX_HTML_CACHE_ENTRIES || (renderedChars > MAX_HTML_CACHE_CHARS && rendered.size > 1)) {
    const [oldest, html] = rendered.entries().next().value!;
    rendered.delete(oldest);
    renderedChars -= oldest.length + html.length;
  }
  return out;
}

/** Forgets every rendered page (tests). */
export function clearHtmlCache() {
  rendered.clear();
  renderedChars = 0;
  htmlCacheStats.hits = htmlCacheStats.misses = 0;
}

/** Plain text of a section's page, for the AI (maths keeps its LaTeX). */
/** A page side's text for the AI: its semantic tree's (plan 4.7) when the pipeline made it, else the HTML's. */
export const sideText = (side: { body: string; semantic?: { text: string } }) => side.semantic?.text ?? htmlText(side.body);

export function htmlText(body: string): string {
  const frag = sanitizeFragment(body);
  if (!frag) return "";
  for (const el of frag.querySelectorAll("[data-math]")) el.textContent = el.getAttribute("data-math") === "display" ? `$$${el.textContent}$$` : `$${el.textContent}$`;
  for (const el of frag.querySelectorAll("br, li, tr")) el.append("\n");
  for (const el of frag.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, figure, blockquote, section, ul, ol, table")) el.append("\n\n");
  return (frag.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------------------------
// Importing a page file

export interface HtmlPageParse {
  title: string;
  sections: Omit<SectionData, "order" | "createdAt">[];
  warnings: string[];
  /** What sanitising leaves out, each at its section (FT-016's preview). */
  diagnostics?: HtmlDiagnostic[];
}

export interface HtmlDiagnostic {
  kind: "missing-illustration" | "omitted-html";
  section: number;
  detail: string;
}

/** What the sanitiser would drop from `el`: pictures padSync can't load, and embedded frames, objects and forms. */
function sectionLosses(el: Element, section: number): HtmlDiagnostic[] {
  const out: HtmlDiagnostic[] = [];
  for (const img of el.querySelectorAll("img")) {
    const src = (img.getAttribute("src") ?? "").trim();
    if (SAFE_LINK.test(src)) continue;
    const alt = img.getAttribute("alt")?.trim();
    out.push({ kind: "missing-illustration", section, detail: `picture ${src.split("/").pop() || "(no source)"}${alt ? ` ("${alt.slice(0, 60)}")` : ""} won't load: only https: and inline pictures do` });
  }
  const embeds = el.querySelectorAll("iframe, frame, object, embed, form, portal");
  if (embeds.length) out.push({ kind: "omitted-html", section, detail: `${embeds.length} embedded ${embeds.length === 1 ? "frame, object or form was" : "frames, objects or forms were"} removed` });
  return out;
}

const headingText = (el: Element) => el.querySelector("h1, h2, h3")?.textContent?.replace(/\s+/g, " ").trim() || undefined;

/** Splits a page file into padSync sections: one per top-level <section data-concept>, else one for
 *  the whole body; any too large to sync (MAX_HTML_SECTION_BYTES) is split again at its blocks. */
export function parseHtmlPage(text: string, fileName = "Page", limit = MAX_HTML_PAGE_CHARS): HtmlPageParse {
  if (text.length > limit) throw new Error(`That page is ${(text.length / 1e6).toFixed(1)} MB; the limit is ${limit / 1e6} MB.`);
  const doc = new DOMParser().parseFromString(text, "text/html");
  const warnings: string[] = [];
  const css = [...doc.querySelectorAll("style")].map((s) => s.textContent ?? "").join("\n");
  if (doc.querySelector("script")) warnings.push("Scripts were removed: pages are shown without them.");
  const width = Number(doc.querySelector('meta[name="padsync-width"]')?.getAttribute("content"));
  const side = (body: string, concept?: string): HtmlSide => ({ body: sanitizeHtml(body), css, ...(concept ? { concept } : {}), ...(width > 0 ? { width } : {}) });

  const all = [...doc.querySelectorAll("section[data-concept]")];
  const top = all.filter((s) => !s.parentElement?.closest("section[data-concept]"));
  if (top.length > MAX_HTML_SECTIONS) throw new Error(`That page has ${top.length} sections; the limit is ${MAX_HTML_SECTIONS}.`);
  const seen = new Set<string>();
  for (const s of top) {
    const c = s.getAttribute("data-concept")!;
    if (seen.has(c)) warnings.push(`Concept "${c}" has more than one section; a regenerated page can only match the first.`);
    seen.add(c);
  }
  const base = { blocks: [], template: "dots" as const, minHeight: SCREEN_HEIGHT / 2 };
  // Every section repeats the page's stylesheet, so it alone must leave room for content.
  const cssBytes = bytesOf(css);
  if (cssBytes > MAX_HTML_SECTION_BYTES / 2) throw new Error(`That page's styles are ${(cssBytes / 1e6).toFixed(1)} MB; they must stay under ${MAX_HTML_SECTION_BYTES / 2e6} MB to sync.`);
  const make = (title: string | undefined, html: string, concept?: string) => ({ ...base, title, html: side(html, concept) });

  const sections: HtmlPageParse["sections"] = [];
  const diagnostics: HtmlDiagnostic[] = [];
  const add = (title: string | undefined, el: Element, html: string, concept?: string) => {
    diagnostics.push(...sectionLosses(el, sections.length));
    const whole = make(title, html, concept);
    if (bytesOf(whole) <= MAX_HTML_SECTION_BYTES) return void sections.push(whole);
    // Too large to sync as one: split at its blocks. The first part keeps the concept, so a
    // regenerated page still finds its ink; the others are numbered after it.
    const parts = splitBlocks(el, MAX_HTML_SECTION_BYTES - cssBytes - 4096);
    parts.forEach((part, i) => {
      const s = make(i ? `${title ?? "Part"} (${i + 1})` : title, part, concept && (i ? `${concept}~${i + 1}` : concept));
      if (bytesOf(s) > MAX_HTML_SECTION_BYTES) throw new Error(`Part of "${title ?? fileName}" is too large to sync even on its own (an embedded picture?). Make it smaller and import again.`);
      sections.push(s);
    });
    warnings.push(`"${title ?? "The page"}" was too large to sync as one section, so it became ${parts.length}.`);
  };
  if (top.length) for (const s of top) add(s.getAttribute("data-title") ?? headingText(s), s, s.outerHTML, s.getAttribute("data-concept")!);
  else add(headingText(doc.body), doc.body, doc.body.innerHTML);
  if (sections.length > MAX_HTML_SECTIONS) throw new Error(`That page makes ${sections.length} sections; the limit is ${MAX_HTML_SECTIONS}.`);
  if (!top.length) warnings.push('No <section data-concept="…"> found; the whole page is one section.');
  const title = doc.title.trim() || fileName.replace(/\.x?html?$/i, "");
  return { title, sections, warnings, ...(diagnostics.length ? { diagnostics } : {}) };
}

/**
 * `el`'s content as HTML pieces each under `budget` (JSON-escaped UTF-8 bytes), cut between its
 * child nodes. A child too big alone is split the same way inside a copy of itself (its tag and
 * attributes kept); one that can't be (a single huge text run or picture) is an error.
 */
function splitBlocks(el: Element, budget: number): string[] {
  // The element's own tags around each piece: `<tag attrs>` … `</tag>`, from an empty copy of it.
  const empty = el.tagName === "BODY" ? "" : (el.cloneNode(false) as Element).outerHTML;
  const cut = empty.lastIndexOf("</");
  const [open, close] = cut < 0 ? ["", ""] : [empty.slice(0, cut), empty.slice(cut)];
  const wrap = (inner: string) => open + inner + close;
  const shell = bytesOf(open + close);
  const out: string[] = [];
  let chunk = "", size = shell;
  const flush = () => { if (chunk) out.push(wrap(chunk)); chunk = ""; size = shell; };
  for (const node of [...el.childNodes]) {
    const html = node.nodeType === 1 ? (node as Element).outerHTML : node.nodeType === 3 ? escapeText(node.textContent ?? "") : "";
    if (!html) continue;
    const n = bytesOf(html);
    if (n + shell > budget) {
      flush();
      if (node.nodeType !== 1 || !(node as Element).childNodes.length) throw new Error("A single block of this page is too large to sync even on its own (a huge picture or one enormous paragraph). Make it smaller and import again.");
      out.push(...splitBlocks(node as Element, budget - shell).map(wrap));
      continue;
    }
    if (size + n > budget) flush();
    chunk += html;
    size += n;
  }
  flush();
  return out;
}

const escapeText = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
