import DOMPurify from "dompurify";
import { tex } from "./markdown";
import { SCREEN_HEIGHT, type HtmlSide, type SectionData } from "./types";

export type { HtmlSide };

// padSync HTML pages: a generated page (study notes, figures, SVG, maths) shown on the left of each
// section, with the drawing pad on the right. A page file is one HTML document whose top-level
// <section data-concept="…"> elements become padSync sections, so regenerating the page can find
// each section's ink again by its concept. The format is in docs/html-pages.md.
//
// The HTML is rendered inline (not in an iframe), so the lasso's Copy image, export and the iPad
// app's renderer capture it like any other content. That rules out scripts: pages are sanitised
// with DOMPurify on import and again on every render, since a section can arrive from another
// device. Interactivity is what HTML and CSS do alone.

export const HTML_WIDTH_DEFAULT = 0.5;
export const MAX_HTML_PAGE_CHARS = 4_000_000;
export const MAX_HTML_SECTIONS = 300;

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

/** The body HTML with anything that runs code or loads a page removed (DOMPurify, html + svg + MathML).
 *  Fails closed: without a DOM to sanitise with, nothing is let through. */
export function sanitizeHtml(html: string): string {
  if (!purifier) {
    purifier = DOMPurify(globalThis.window);
    // Links and pictures only from https:, inline image data or the page itself (#id): nothing
    // relative, which would reach padSync's own origin.
    purifier.addHook("uponSanitizeAttribute", (_node, data) => {
      if (LINK_ATTRS.has(data.attrName) && !SAFE_LINK.test(data.attrValue.trim())) data.keepAttr = false;
    });
  }
  if (!purifier.isSupported) return "";
  return purifier.sanitize(html, {
    FORBID_TAGS,
    FORBID_ATTR,
    // DOMPurify's own default, with https: and data:image/ the only schemes (it checks every attribute value).
    ALLOWED_URI_REGEXP: /^(?:https:|data:image\/(?:png|jpe?g|gif|webp|svg\+xml)[;,]|#|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i,
  });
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

/** The page's CSS made safe to put inline: rules inside `@scope (scope)`, fonts and keyframes outside. */
export function scopeCss(css: string, scope = ".html-page"): string {
  const rules = cssRules(css);
  const hoisted = rules.filter((r) => r.block !== null && HOISTED.test(r.prelude)).map((r) => `${r.prelude}{${safeDecls(r.block!)}}`);
  const inner = scopeRules(rules.filter((r) => !HOISTED.test(r.prelude)));
  return [...hoisted, `@scope (${scope}) {\n${inner}\n}`].join("\n");
}

// ---------------------------------------------------------------------------------------------
// Maths: <span data-math>x^2</span>, <div data-math="display">…</div>, and \( … \) / \[ … \] in text.

const DELIMS = /\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g;

function renderMathIn(root: ParentNode) {
  const doc = (root as Node).ownerDocument ?? (root as Document);
  for (const el of root.querySelectorAll<HTMLElement>("[data-math]")) {
    const display = el.dataset.math === "display" || el.tagName === "DIV";
    el.innerHTML = tex(el.textContent ?? "", display);
    el.removeAttribute("data-math");
    el.classList.add(display ? "math-block" : "math-inline");
  }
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

const rendered = new Map<string, string>();

/** The section's page HTML ready for innerHTML: sanitised again, maths rendered. Cached by content. */
export function renderHtmlBody(body: string): string {
  const hit = rendered.get(body);
  if (hit !== undefined) return hit;
  const tpl = document.createElement("template");
  tpl.innerHTML = sanitizeHtml(body);
  renderMathIn(tpl.content);
  const div = document.createElement("div");
  div.append(tpl.content);
  const out = div.innerHTML;
  if (rendered.size > 200) rendered.clear();
  rendered.set(body, out);
  return out;
}

/** Plain text of a section's page, for the AI (maths keeps its LaTeX). */
export function htmlText(body: string): string {
  const tpl = document.createElement("template");
  tpl.innerHTML = sanitizeHtml(body);
  for (const el of tpl.content.querySelectorAll("[data-math]")) el.textContent = el.getAttribute("data-math") === "display" ? `$$${el.textContent}$$` : `$${el.textContent}$`;
  for (const el of tpl.content.querySelectorAll("br, li, tr")) el.append("\n");
  for (const el of tpl.content.querySelectorAll("p, div, h1, h2, h3, h4, h5, h6, figure, blockquote, section, ul, ol, table")) el.append("\n\n");
  return (tpl.content.textContent ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim();
}

// ---------------------------------------------------------------------------------------------
// Importing a page file

export interface HtmlPageParse {
  title: string;
  sections: Omit<SectionData, "order" | "createdAt">[];
  warnings: string[];
}

const headingText = (el: Element) => el.querySelector("h1, h2, h3")?.textContent?.replace(/\s+/g, " ").trim() || undefined;

/** Splits a page file into padSync sections: one per top-level <section data-concept>, else one for the whole body. */
export function parseHtmlPage(text: string, fileName = "Page"): HtmlPageParse {
  if (text.length > MAX_HTML_PAGE_CHARS) throw new Error(`That page is ${(text.length / 1e6).toFixed(1)} MB; the limit is ${MAX_HTML_PAGE_CHARS / 1e6} MB.`);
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
  const sections = top.length
    ? top.map((s) => ({ ...base, title: s.getAttribute("data-title") ?? headingText(s), html: side(s.outerHTML, s.getAttribute("data-concept")!) }))
    : [{ ...base, title: headingText(doc.body), html: side(doc.body.innerHTML) }];
  if (!top.length) warnings.push('No <section data-concept="…"> found; the whole page is one section.');
  const title = doc.title.trim() || fileName.replace(/\.x?html?$/i, "");
  return { title, sections, warnings };
}
