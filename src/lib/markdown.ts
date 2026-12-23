import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import c from "highlight.js/lib/languages/c";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import r from "highlight.js/lib/languages/r";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { Marked, type MarkedExtension, type Token, type TokenizerAndRendererExtension } from "marked";
import { chatDialect, chatMath } from "./chat-math";
import { DASH_COLUMNS, dedent, parseDashTable, parseGridTable, preformattedLines } from "./pandoc-blocks";
import { MD_COLORS, tex } from "./tex";
import { widgetDocument } from "./widget";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("c", c);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("r", r);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

export { MD_COLORS, tex };

// Markdown for AI answers and notebook blocks, with LaTeX and the colour vocabulary the AI is
// taught (bridge/lib.ts FORMAT_GUIDE): coloured text `[text]{.red}`, highlighter `[text]{.hl-yellow}`,
// coloured maths `\red{x}`, and callout boxes `:::tip Title … :::`. Colours are theme-aware classes
// (globals.css), never inline styles. The chat also runs ```interactive blocks (renderChatMarkdown).

const COLOR_SET = new Set<string>(MD_COLORS);
/** Callout kinds, with the title shown when none is given. */
export const CALLOUTS: Record<string, string> = {
  note: "Note",
  key: "Key idea",
  definition: "Definition",
  tip: "Tip",
  example: "Example",
  warn: "Watch out",
  mistake: "Common mistake",
};

/** A cache that forgets its least recently used entry, never everything at once. */
class Lru {
  private map = new Map<string, string>();
  constructor(private max: number) {}
  get(key: string) {
    const v = this.map.get(key);
    if (v !== undefined) {
      // Most recent last.
      this.map.delete(key);
      this.map.set(key, v);
    }
    return v;
  }
  set(key: string, v: string) {
    this.map.delete(key);
    this.map.set(key, v);
    if (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
  }
  get size() {
    return this.map.size;
  }
  has(key: string) {
    return this.map.has(key);
  }
}

const blockMath: TokenizerAndRendererExtension = {
  name: "blockMath",
  level: "block",
  start: (src) => src.match(/\$\$|\\\[/)?.index,
  tokenizer(src) {
    const m = src.match(/^\$\$([\s\S]+?)\$\$/) ?? src.match(/^\\\[([\s\S]+?)\\\]/);
    if (m) return { type: "blockMath", raw: m[0], text: m[1].trim() };
  },
  renderer: (token) => `<div class="math-block">${tex(token.text, true)}</div>`,
};

const inlineMath: TokenizerAndRendererExtension = {
  name: "inlineMath",
  level: "inline",
  start: (src) => src.match(/\$|\\\(/)?.index,
  tokenizer(src) {
    const m = src.match(/^\$\$([\s\S]+?)\$\$/) ?? src.match(/^\$((?:\\\$|[^$\n])+?)\$/) ?? src.match(/^\\\(([\s\S]+?)\\\)/);
    if (m) return { type: "inlineMath", raw: m[0], text: m[1], display: m[0].startsWith("$$") };
  },
  renderer: (token) => tex(token.text, !!token.display),
};

/** `[text]{.red}` colours text, `[text]{.hl-yellow}` highlights it; markdown inside still works. */
const colorSpan: TokenizerAndRendererExtension = {
  name: "colorSpan",
  level: "inline",
  start: (src) => src.match(/\[[^\]\n]*\]\{\./)?.index,
  tokenizer(src) {
    const m = src.match(/^\[((?:\\.|[^\]\\\n])+)\]\{\.(hl-)?([a-z]+)\}/);
    if (!m || !COLOR_SET.has(m[3])) return;
    return { type: "colorSpan", raw: m[0], cls: `md-${m[2] ? "hl" : "c"}-${m[3]}`, tokens: this.lexer.inlineTokens(m[1]) };
  },
  renderer(token) {
    return `<span class="${token.cls}">${this.parser.parseInline(token.tokens ?? [])}</span>`;
  },
};

/** `:::tip Optional title` … `:::`, a tinted box. Unclosed (an answer still streaming) it runs to the end. */
const callout: TokenizerAndRendererExtension = {
  name: "callout",
  level: "block",
  start: (src) => src.match(/^:::[a-z]/m)?.index,
  tokenizer(src) {
    const m = src.match(/^:::([a-z]+)[ \t]*([^\n]*)\n([\s\S]*?)(?:\n:::[ \t]*(?:\n+|$)|$)/);
    if (!m || !(m[1] in CALLOUTS)) return;
    return { type: "callout", raw: m[0], kind: m[1], title: this.lexer.inlineTokens(m[2].trim() || CALLOUTS[m[1]]), tokens: this.lexer.blockTokens(m[3], []) };
  },
  renderer(token) {
    return `<div class="md-callout md-callout-${token.kind}"><p class="md-callout-title">${this.parser.parseInline(token.title)}</p>${this.parser.parse(token.tokens ?? [])}</div>`;
  },
};

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

const highlightCache = new Map<string, string>();
const MAX_HIGHLIGHT_CACHE = 300;

export function highlight(code: string, language?: string) {
  const lang = language && hljs.getLanguage(language) ? language : undefined;
  if (!lang) return escapeHtml(code);
  const key = `${lang}\u0000${code}`;
  let out = highlightCache.get(key);
  if (out === undefined) {
    out = hljs.highlight(code, { language: lang }).value;
    if (highlightCache.size >= MAX_HIGHLIGHT_CACHE) highlightCache.delete(highlightCache.keys().next().value!);
    highlightCache.set(key, out);
  }
  return out;
}

const BASE: MarkedExtension = {
  extensions: [blockMath, inlineMath, colorSpan, callout],
  renderer: {
    // Payloads come from pasted AI output: never pass raw HTML through.
    html: ({ text }) => escapeHtml(text),
    code: ({ text, lang }) => `<pre class="hljs"><code>${highlight(text, lang)}</code></pre>`,
    link({ href, tokens }) {
      const label = this.parser.parseInline(tokens);
      return /^https?:/.test(href) ? `<a href="${escapeHtml(href)}" target="_blank" rel="noreferrer">${label}</a>` : label;
    },
    image: ({ href, text }) => (/^(https:|data:image\/)/.test(href) ? `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}">` : ""),
  },
};
const marked = new Marked({ gfm: true, breaks: false }, BASE);

/**
 * The chat's markdown: as renderMarkdown, plus ```interactive blocks run as a small page in a
 * sandboxed frame (src/lib/widget.ts; Message.tsx sizes it and passes the theme). A block still
 * being written shows as a placeholder, so a half-written script never runs.
 */
const makeChat = () => new Marked({ gfm: true }, { ...BASE, extensions: [...chatMath, colorSpan, callout] }, chatDialect);
const chatMarked = makeChat().use({
  renderer: {
    code({ text, lang, raw }) {
      const info = (lang ?? "").trim();
      if (!/^interactive\b/.test(info)) return false;
      const title = info.slice("interactive".length).trim() || "Interactive";
      const closed = /\n[ \t]*(`{3,}|~{3,})[ \t]*\n*$/.test(raw);
      if (!closed) return `<div class="chat-widget chat-widget-pending" role="status"><span class="chat-widget-title">${escapeHtml(title)}</span> Building…</div>`;
      return (
        `<figure class="chat-widget" data-widget>` +
        `<figcaption><span class="chat-widget-title">${escapeHtml(title)}</span>` +
        `<button type="button" data-widget-action="reload" title="Start it again">Reset</button>` +
        `<button type="button" data-widget-action="code" aria-expanded="false" title="Show the code">Code</button></figcaption>` +
        `<iframe sandbox="allow-scripts" title="${escapeHtml(title)}" srcdoc="${escapeHtml(widgetDocument(text))}"></iframe>` +
        `<pre class="hljs chat-widget-source" hidden><code>${highlight(text, "html")}</code></pre>` +
        `</figure>`
      );
    },
  },
});

/** A local answer has no web app or widget bridge. Citation links route back
 * to the enclosing native viewer, which resolves them against this turn. */
export function nativeChatRenderer() {
  const reader = makeChat().use({
    renderer: {
      link({ href, tokens }) {
        if (!/^padsync-cite:[a-zA-Z0-9_-]{1,32}$/.test(href)) return false;
        return `<a href="${href}">${this.parser.parseInline(tokens)}</a>`;
      },
    },
  });
  const done = new Lru(100);
  return (src: string, streaming: boolean) => streaming ? renderStreaming(reader, done, src) : reader.parse(src, { async: false });
}

/** Whole documents: finished chat turns, sections, cards. Streaming text never goes in. */
const chatCache = new Lru(500);
const cache = new Lru(500);
/** The finished blocks of text still streaming, by block. */
const chatBlocks = new Lru(400);
const blocks = new Lru(400);

/** Reference-style link definitions: a later one changes how an earlier block renders. */
const REF_DEF = /^ {0,3}\[[^\]]+\]:/m;

/**
 * Text still being written: every top-level block but the last is finished, so each is rendered
 * once and kept; only the last is rendered again as text arrives. The result is what a one-shot
 * render gives (the whole text is still lexed every time, so lists, fences, maths and callouts
 * split exactly as they would). Documents with reference links render whole, uncached.
 */
function renderStreaming(m: Marked, done: Lru, src: string): string {
  if (REF_DEF.test(src)) return m.parse(src, { async: false }) as string;
  const tokens = m.lexer(src);
  let html = "";
  for (const [i, token] of tokens.entries()) {
    const last = i === tokens.length - 1;
    const key = `${token.type}\u0000${token.raw}`;
    let part = last ? undefined : done.get(key);
    if (part === undefined) {
      part = m.parser([token]);
      if (!last) done.set(key, part);
    }
    html += part;
  }
  return html;
}

/** `streaming`: the text is still arriving (a running turn): see renderStreaming. */
export function renderChatMarkdown(src: string, opts: { streaming?: boolean } = {}): string {
  if (opts.streaming) return renderStreaming(chatMarked, chatBlocks, src);
  let html = chatCache.get(src);
  if (html === undefined) {
    html = chatMarked.parse(src, { async: false }) as string;
    chatCache.set(src, html);
  }
  return html;
}

export function renderMarkdown(src: string, opts: { streaming?: boolean } = {}): string {
  if (opts.streaming) return renderStreaming(marked, blocks, src);
  let html = cache.get(src);
  if (html === undefined) {
    html = marked.parse(src, { async: false }) as string;
    cache.set(src, html);
  }
  return html;
}

const inlineCache = new Lru(500);

/** Markdown + LaTeX without the surrounding paragraph, for text inside a line (cloze answers). */
export function renderInline(src: string): string {
  let html = inlineCache.get(src);
  if (html === undefined) {
    html = marked.parseInline(src, { async: false }) as string;
    inlineCache.set(src, html);
  }
  return html;
}

/** For tests: whether a finished document is cached. */
export const chatCached = (src: string) => chatCache.has(src);

// ---------------------------------------------------------------------------------------------
// Markdown files read as documents (the Sources page's MarkdownPreview).

/** A heading in a Markdown document, for its outline. */
export interface DocHeading {
  level: number;
  text: string;
  id: string;
}

export interface MarkdownDocument {
  /** Unsanitised: raw HTML in the file is kept, so the caller must sanitise it (sanitizeHtml). */
  html: string;
  headings: DocHeading[];
  /** The front matter's `key: value` lines, in order. */
  meta: [string, string][];
  words: number;
}

/** A reference inside the file's folder (no scheme, not `//host`, not `#anchor`). */
const RELATIVE_REF = /^(?![a-z][a-z0-9+.-]*:|\/\/|#)./i;
/** A raw `<img src="relative">`, whose src becomes data-src-path like a Markdown picture's. */
const RAW_IMG_SRC = /(<img\b[^>]*?\s)src\s*=\s*(["'])((?![a-z][a-z0-9+.-]*:|\/\/|#)[^"']+)\2/gi;

/** A heading's id: GitHub's slug, prefixed so it can't clash with the app's own ids. */
export const headingId = (text: string) =>
  `md-${text.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "") || "section"}`;

const plainText = (html: string) =>
  html
    .replace(/<span class="katex-mathml">[\s\S]*?<\/span>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&(amp|lt|gt|quot|#39);/g, (_, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e]!)
    .trim();

/** Splits off a YAML front matter block; only flat `key: value` lines (and `- item` lists under a key) are read. */
export function frontMatter(src: string): { meta: [string, string][]; body: string } {
  const m = src.match(/^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/);
  if (!m) return { meta: [], body: src };
  const meta: [string, string][] = [];
  for (const line of m[1].split(/\r?\n/)) {
    const item = line.match(/^\s+-\s+(.*)$/);
    const kv = line.match(/^([A-Za-z0-9_][\w .-]*?)\s*:\s*(.*)$/);
    const unquote = (s: string) => s.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (item && meta.length) meta.at(-1)![1] = [meta.at(-1)![1], unquote(item[1])].filter(Boolean).join(", ");
    else if (kv) meta.push([kv[1], unquote(kv[2])]);
  }
  return { meta, body: src.slice(m[0].length) };
}

const pre = (lines: string[]) => `<pre class="md-pre"><code>${escapeHtml(dedent(lines).join("\n"))}</code></pre>\n`;
/** The first `n` lines of `src` with their line breaks (without splitting the whole string). */
function rawLines(src: string, n: number): number {
  let pos = 0;
  for (let i = 0; i < n; i++) {
    const nl = src.indexOf("\n", pos);
    if (nl < 0) return src.length;
    pos = nl + 1;
  }
  return pos;
}

/** Leading lines matching `test` via indexOf scanning (avoids matchAll regex overhead per block). */
function leadingLinesFast(src: string, test: (line: string) => boolean) {
  const lines: string[] = [];
  let pos = 0;
  while (pos < src.length) {
    const nl = src.indexOf("\n", pos);
    const end = nl < 0 ? src.length : nl;
    const line = src.slice(pos, end);
    if (!test(line)) break;
    lines.push(line);
    pos = nl < 0 ? src.length : nl + 1;
  }
  return { lines, raw: src.slice(0, pos) };
}

type Cell = { rowspan: number; colspan: number; tokens: Token[] };

/** A line that starts a list, a quote or a table: not a plain line of text. */
const STRUCTURE = /^\s*(?:[-*+]\s|\d+[.)]\s|[+|>])/;
const plainLine = (l: string) => !STRUCTURE.test(l) && !DASH_COLUMNS.test(l);

/** A pandoc grid table (src/lib/pandoc-blocks.ts); drawn as text when its borders don't add up. */
const gridTable: TokenizerAndRendererExtension = {
  name: "gridTable",
  level: "block",
  tokenizer(src) {
    if (src.charCodeAt(0) !== 43 && src.charCodeAt(0) !== 124 && src.charCodeAt(0) !== 32 && src.charCodeAt(0) !== 9) return;
    const { lines, raw } = leadingLinesFast(src, (l) => /^[ \t]*[+|]/.test(l));
    // Without a +---+ border it's a GitHub pipe table, read as usual.
    if (!lines.some((l) => /^[ \t]*\+[-=:]{3,}/.test(l))) return;
    const table = parseGridTable(lines);
    if (!table) return { type: "gridTable", raw, text: lines };
    // A cell of a few plain lines ("T02A" over a tutor's name) keeps them as lines.
    const content = (text: string): Token[] => {
      const lines = text.split("\n");
      if (lines.length > 1 && lines.every((l) => l.trim() && plainLine(l)))
        return [{ type: "lineBlock", raw: text, lines: lines.map((l) => this.lexer.inlineTokens(l.trim())) }];
      return this.lexer.blockTokens(text, []);
    };
    const rows: Cell[][] = table.rows.map((r) => r.map((c) => ({ rowspan: c.rowspan, colspan: c.colspan, tokens: content(c.text) })));
    return { type: "gridTable", raw, rows, head: table.head };
  },
  renderer(token) {
    if (!token.rows) return pre(token.text);
    const cell = (tag: string, c: Cell) =>
      `<${tag}${c.rowspan > 1 ? ` rowspan="${c.rowspan}"` : ""}${c.colspan > 1 ? ` colspan="${c.colspan}"` : ""}>${this.parser.parse(c.tokens)}</${tag}>`;
    const rows = (token.rows as Cell[][]).map((r, i) => `<tr>${r.map((c) => cell(i < token.head ? "th" : "td", c)).join("")}</tr>`);
    const head = rows.slice(0, token.head).join("");
    return `<table class="md-grid">${head ? `<thead>${head}</thead>` : ""}<tbody>${rows.slice(token.head).join("")}</tbody></table>\n`;
  },
};

/** A pandoc simple or multiline table: columns marked by a line of dash groups. */
const dashTable: TokenizerAndRendererExtension = {
  name: "dashTable",
  level: "block",
  tokenizer(src) {
    const nl0 = src.indexOf("\n");
    const line0 = nl0 < 0 ? src : src.slice(0, nl0);
    if (!DASH_COLUMNS.test(line0)) {
      if (nl0 < 0) return;
      const nl1 = src.indexOf("\n", nl0 + 1);
      const line1 = nl1 < 0 ? src.slice(nl0 + 1) : src.slice(nl0 + 1, nl1);
      if (!DASH_COLUMNS.test(line1)) return;
    }
    const lines = src.split("\n");
    const found = parseDashTable(lines);
    if (!found) return;
    const inline = (t: string) => this.lexer.inlineTokens(t);
    return {
      type: "dashTable",
      raw: src.slice(0, rawLines(src, found.used)),
      head: found.table.head?.map(inline) ?? null,
      rows: found.table.rows.map((r) => r.map(inline)),
    };
  },
  renderer(token) {
    const row = (tag: string, cells: Token[][]) => `<tr>${cells.map((c) => `<${tag}>${this.parser.parseInline(c)}</${tag}>`).join("")}</tr>`;
    return `<table class="md-simple">${token.head ? `<thead>${row("th", token.head)}</thead>` : ""}<tbody>${(token.rows as Token[][][]).map((r) => row("td", r)).join("")}</tbody></table>\n`;
  },
};

/** Text laid out in columns with spaces (a calendar, a timetable), kept as it is. */
const preformatted: TokenizerAndRendererExtension = {
  name: "preformatted",
  level: "block",
  tokenizer(src) {
    const c = src.charCodeAt(0);
    if (c !== 32 && c !== 9) return;
    const lines = src.split("\n");
    const n = preformattedLines(lines);
    if (n) return { type: "preformatted", raw: src.slice(0, rawLines(src, n)), text: lines.slice(0, n) };
  },
  renderer: (token) => pre(token.text),
};

/**
 * Lines indented a little, together (a web page's line breaks, as pandoc writes them): a line
 * each, not run into one paragraph.
 */
const lineBlock: TokenizerAndRendererExtension = {
  name: "lineBlock",
  level: "block",
  tokenizer(src) {
    if (src.charCodeAt(0) !== 32) return;
    const { lines, raw } = leadingLinesFast(src, (l) => /^ {1,3}\S/.test(l) && plainLine(l));
    if (lines.length < 2) return;
    return { type: "lineBlock", raw, lines: lines.map((l) => this.lexer.inlineTokens(l.trim())) };
  },
  renderer(token) {
    return `<p>${(token.lines as Token[][]).map((l) => this.parser.parseInline(l)).join("<br>")}</p>\n`;
  },
};

const docCache = new Map<string, MarkdownDocument>();
let activeDoc: { headings: DocHeading[]; used: Map<string, number> } | null = null;
const titleAttr = (t: string | null | undefined) => (t ? ` title="${escapeHtml(t)}"` : "");
const docMarked = new Marked({ gfm: true, breaks: false }, BASE, {
  extensions: [lineBlock, gridTable, dashTable, preformatted],
  renderer: {
    // Code without a language is shown as written (an indented block is often a layout, not code).
    code: ({ text, lang }) => (lang ? `<pre class="hljs"><code>${highlight(text, lang)}</code></pre>` : `<pre class="md-pre"><code>${escapeHtml(text)}</code></pre>`),
    html: ({ text }) => text.replace(RAW_IMG_SRC, "$1data-src-path=$2$3$2"),
    heading({ tokens, depth }) {
      const inner = this.parser.parseInline(tokens);
      const text = plainText(inner);
      const base = headingId(text);
      const st = activeDoc!;
      const n = (st.used.get(base) ?? 0) + 1;
      st.used.set(base, n);
      const id = n === 1 ? base : `${base}-${n}`;
      st.headings.push({ level: depth, text, id });
      return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
    },
    link({ href, title: t, tokens }) {
      const label = this.parser.parseInline(tokens);
      if (/^https?:/i.test(href)) return `<a href="${escapeHtml(href)}"${titleAttr(t)} target="_blank" rel="noreferrer">${label}</a>`;
      if (href.startsWith("#")) return `<a href="${escapeHtml(href)}"${titleAttr(t)}>${label}</a>`;
      if (RELATIVE_REF.test(href)) return `<a href="#" data-path="${escapeHtml(href)}"${titleAttr(t)}>${label}</a>`;
      return label;
    },
    image({ href, title: t, text }) {
      if (/^(https:|data:image\/)/.test(href)) return `<img src="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr(t)} loading="lazy">`;
      if (RELATIVE_REF.test(href)) return `<img data-src-path="${escapeHtml(href)}" alt="${escapeHtml(text)}"${titleAttr(t)} loading="lazy">`;
      return "";
    },
  },
});

/**
 * A Markdown file as a document: the same Markdown as answers (maths, colours, callouts), plus
 * heading ids for an outline, front matter, and raw HTML kept for the caller to sanitise. Relative
 * pictures and links name their path (data-src-path, data-path) instead of an address, since only
 * the caller knows where the file lives.
 */
export function renderMarkdownDocument(src: string): MarkdownDocument {
  const hit = docCache.get(src);
  if (hit) return hit;
  // Pages saved from the web indent with non-breaking spaces, which Markdown doesn't count.
  const { meta, body } = frontMatter(src.replace(/\u00a0/g, " "));
  const headings: DocHeading[] = [];
  const used = new Map<string, number>();
  const prev = activeDoc;
  activeDoc = { headings, used };
  let html: string;
  try {
    html = docMarked.parse(body, { async: false }) as string;
  } finally {
    activeDoc = prev;
  }
  const words = body.replace(/```[\s\S]*?```/g, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
  const out = { html, headings, meta, words };
  if (docCache.size > 50) docCache.clear();
  docCache.set(src, out);
  return out;
}
