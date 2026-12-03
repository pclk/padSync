import type { Block } from "./schema";
import type { SectionData } from "./types";
import { ZipReader } from "./zip";

// EPUB import: the book's spine, chapter by chapter, as Markdown sections a screen or so tall, with
// a ruled notes margin on the right. Text and pictures only; the book's own CSS is ignored, so it
// reads in padSync's type. Nothing here touches the DOM, so the tests run the same code.

export const MAX_EPUB_BYTES = 100 * 1024 * 1024;
/** Characters of prose per section: about one landscape screen at the reading size. */
export const CHUNK_CHARS = 3200;
export const MAX_BOOK_SECTIONS = 3000;
/** The notes margin's share of the page width. */
export const READING_MARGIN = 0.32;

export interface Book {
  title: string;
  author?: string;
  chapters: { title: string; blocks: Block[] }[];
  /** The cover picture the package names (EPUB 3 cover-image, else EPUB 2 meta name="cover"). */
  cover?: { bytes: Uint8Array; mime: string };
}

/** Turns a picture in the book into an image block's src (a data: URL), or null to leave it out. */
export type ImageResolver = (bytes: Uint8Array, mime: string, path: string) => Promise<string | null>;

export const epubSignature = (bytes: Uint8Array) => bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 3 && bytes[3] === 4;

// --- XML / XHTML tokens ------------------------------------------------------------------------

type Token = { t: "open"; name: string; attrs: Record<string, string>; self: boolean } | { t: "close"; name: string } | { t: "text"; text: string };

const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", mdash: "—", ndash: "–", hellip: "…", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”",
  laquo: "«", raquo: "»", copy: "©", shy: "", eacute: "é", egrave: "è", agrave: "à", ccedil: "ç", uuml: "ü", ouml: "ö", auml: "ä", thinsp: " ", emsp: " ", ensp: " ",
};

export function decodeEntities(s: string) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

function* tokens(src: string): Generator<Token> {
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[!?][^>]*>|<\/\s*([\w:.-]+)\s*>|<([\w:.-]+)((?:\s+[^\s=/>]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|[^<]+|</g;
  for (let m; (m = re.exec(src)); ) {
    const s = m[0];
    if (m[1] !== undefined) yield { t: "text", text: m[1] };
    else if (m[2]) yield { t: "close", name: local(m[2]) };
    else if (m[3]) {
      const attrs: Record<string, string> = {};
      for (const a of (m[4] ?? "").matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) attrs[a[1].toLowerCase()] = decodeEntities(a[2] ?? a[3] ?? a[4] ?? "");
      yield { t: "open", name: local(m[3]), attrs, self: m[5] === "/" };
    } else if (s[0] !== "<") yield { t: "text", text: decodeEntities(s) };
    else if (s === "<") yield { t: "text", text: "<" };
  }
}

const local = (name: string) => name.toLowerCase().replace(/^.*:/, "");
const attr = (a: Record<string, string>, name: string) => a[name] ?? Object.entries(a).find(([k]) => k.endsWith(`:${name}`))?.[1];

/** The text of every `name` element, in order (for OPF metadata). */
function elementTexts(xml: string, name: string) {
  const out: string[] = [];
  let depth = 0, buf = "";
  for (const tok of tokens(xml)) {
    if (tok.t === "open" && tok.name === name && !tok.self) {
      if (!depth++) buf = "";
    } else if (tok.t === "close" && tok.name === name && depth) {
      if (!--depth) out.push(buf.replace(/\s+/g, " ").trim());
    } else if (tok.t === "text" && depth) buf += tok.text;
  }
  return out.filter(Boolean);
}

// --- paths -------------------------------------------------------------------------------------

export function resolvePath(base: string, href: string) {
  const clean = (() => {
    try {
      return decodeURIComponent(href.replace(/[#?].*$/, ""));
    } catch {
      return href.replace(/[#?].*$/, "");
    }
  })();
  if (!clean) return "";
  const parts = clean.startsWith("/") ? [] : base.split("/").slice(0, -1);
  for (const p of clean.split("/")) {
    if (p === "..") parts.pop();
    else if (p && p !== ".") parts.push(p);
  }
  return parts.join("/");
}

// --- Markdown ----------------------------------------------------------------------------------

/** Text as Markdown that renders as itself: no stray emphasis, links, maths ($) or HTML. */
export function escapeMd(s: string) {
  return s.replace(/[\\`*_[\]<>$~|{}]/g, "\\$&");
}

/** Escapes what only means something at the start of a paragraph: headings, lists, quotes, rules. */
function escapeStart(s: string) {
  return s.replace(/^(\s*)(#{1,6}(?=\s)|[-+](?=\s)|(\d+)([.)])(?=\s)|=+\s*$|:::)/, (_m, ws: string, mark: string, num?: string, dot?: string) => (num ? `${ws}${num}\\${dot}` : `${ws}\\${mark}`));
}

const BLOCK = new Set(["p", "div", "section", "article", "header", "footer", "aside", "main", "figure", "figcaption", "li", "dd", "dt", "tr", "table", "pre", "center", "address", "body", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "ul", "ol", "dl", "nav"]);
const SKIP = new Set(["head", "script", "style", "title", "noscript", "template", "math"]);

type Piece = { md: string } | { image: string; alt: string };

/** One XHTML document as Markdown paragraphs and picture references, in reading order. */
export function xhtmlPieces(xhtml: string): { pieces: Piece[]; heading?: string } {
  const pieces: Piece[] = [];
  let heading: string | undefined;
  // Inline runs: each open em/strong starts a buffer, closed into its parent with the markers.
  const stack: { name: string; buf: string }[] = [{ name: "", buf: "" }];
  let skip = 0, quote = 0, list = 0, pre = 0, head = 0, hidden = 0;
  const flush = () => {
    while (stack.length > 1) close(stack[stack.length - 1].name);
    const raw = stack[0].buf.replace(/[ \t\r\f ]*\n[ \t\r\f ]*/g, "\n").trim();
    stack[0].buf = "";
    if (!raw.replace(/\\/g, "").trim()) return;
    let md = raw.split("\n").map((l, i) => (i === 0 ? escapeStart(l) : l)).join("  \n");
    if (head) {
      heading ??= raw.replace(/\\(.)/g, "$1").replace(/[*]/g, "").trim();
      md = `${head <= 2 ? "##" : "###"} ${md.replace(/ {2}\n/g, " ")}`;
    } else if (list) md = `- ${md}`;
    if (quote) md = md.split("\n").map((l) => `> ${l}`).join("\n");
    pieces.push({ md });
  };
  const close = (name: string) => {
    const i = stack.map((s) => s.name).lastIndexOf(name);
    if (i <= 0) return;
    while (stack.length > i) {
      const { name: n, buf } = stack.pop()!;
      const mark = n === "b" || n === "strong" ? "**" : "*";
      const core = buf.trim();
      const parent = stack[stack.length - 1];
      // A space before the run is dropped when the text before it already ends in one.
      const lead = /(^|\s)$/.test(parent.buf) ? "" : buf.slice(0, buf.length - buf.trimStart().length), trail = buf.slice(buf.trimEnd().length);
      parent.buf += core && !/^\\?[*]+$/.test(core) ? `${lead}${mark}${core}${mark}${trail}` : buf;
    }
  };
  const text = (s: string) => {
    const top = stack[stack.length - 1];
    // Only ASCII white space collapses: \s would also eat the no-break and zero-width spaces that
    // ebooks put around dashes and in names.
    let t = pre ? s : s.replace(/[ \t\n\r\f]+/g, " ");
    // Collapse a space at the start of a paragraph or after a space already written.
    if (!pre && (/[ \n]$/.test(top.buf) || (!top.buf && stack.length === 1))) t = t.replace(/^ /, "");
    top.buf += escapeMd(t);
  };
  for (const tok of tokens(xhtml)) {
    if (tok.t === "open") {
      const n = tok.name;
      if (SKIP.has(n)) {
        if (!tok.self) skip++;
        continue;
      }
      if (skip) continue;
      if (hidden && !tok.self) {
        hidden++;
        continue;
      }
      if (hidden) continue;
      if (tok.attrs.hidden !== undefined || /display\s*:\s*none/i.test(tok.attrs.style ?? "") || /pagebreak/.test(attr(tok.attrs, "type") ?? "")) {
        if (!tok.self) hidden = 1;
        continue;
      }
      if (n === "img" || n === "image") {
        const src = n === "img" ? tok.attrs.src : (attr(tok.attrs, "href") ?? "");
        if (src && !/^(data:|https?:)/.test(src)) {
          flush();
          pieces.push({ image: src, alt: tok.attrs.alt ?? "" });
        }
        continue;
      }
      if (n === "br") {
        stack[stack.length - 1].buf = stack[stack.length - 1].buf.replace(/ $/, "") + "\n";
        continue;
      }
      if (n === "hr") {
        flush();
        pieces.push({ md: "* * *" });
        continue;
      }
      if (BLOCK.has(n)) flush();
      if (tok.self) continue;
      if (/^h[1-6]$/.test(n)) head = Number(n[1]);
      else if (n === "blockquote") quote++;
      else if (n === "ul" || n === "ol") list++;
      else if (n === "pre") pre++;
      else if (n === "em" || n === "i" || n === "strong" || n === "b" || n === "cite") stack.push({ name: n === "cite" ? "i" : n, buf: "" });
    } else if (tok.t === "close") {
      const n = tok.name;
      if (SKIP.has(n)) {
        skip = Math.max(0, skip - 1);
        continue;
      }
      if (skip) continue;
      if (hidden) {
        hidden--;
        continue;
      }
      if (n === "em" || n === "i" || n === "strong" || n === "b" || n === "cite") close(n === "cite" ? "i" : n);
      else if (BLOCK.has(n)) {
        flush();
        if (/^h[1-6]$/.test(n)) head = 0;
        else if (n === "blockquote") quote = Math.max(0, quote - 1);
        else if (n === "ul" || n === "ol") list = Math.max(0, list - 1);
        else if (n === "pre") pre = Math.max(0, pre - 1);
      }
    } else if (!skip && !hidden) text(tok.text);
  }
  flush();
  return { pieces, heading };
}

// --- the package -------------------------------------------------------------------------------

const FONT_OBFUSCATION = ["http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"];
const IMAGE_MIME: Record<string, string> = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };

export async function parseEpub(bytes: Uint8Array, image: ImageResolver = async () => null): Promise<Book> {
  if (!epubSignature(bytes)) throw new Error("Not an EPUB file.");
  const zip = new ZipReader(bytes);
  // DRM: encrypted content (fonts scrambled for licensing are fine) or an Adobe rights file.
  if (zip.has("META-INF/rights.xml")) throw new Error("This EPUB is DRM-protected. Use a DRM-free copy (Standard Ebooks, Project Gutenberg, or a DRM-free store).");
  if (zip.has("META-INF/encryption.xml")) {
    const enc = await zip.text("META-INF/encryption.xml");
    const algorithms = [...enc.matchAll(/Algorithm\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    const methods = [...enc.matchAll(/<(?:\w+:)?EncryptionMethod[^>]*Algorithm\s*=\s*["']([^"']+)["']/g)].map((m) => m[1]);
    if ((methods.length ? methods : algorithms).some((a) => !FONT_OBFUSCATION.includes(a)))
      throw new Error("This EPUB is DRM-protected. Use a DRM-free copy (Standard Ebooks, Project Gutenberg, or a DRM-free store).");
  }
  const container = await zip.text("META-INF/container.xml").catch(() => {
    throw new Error("Not an EPUB: META-INF/container.xml is missing.");
  });
  let opfPath = "";
  for (const tok of tokens(container)) if (tok.t === "open" && tok.name === "rootfile" && tok.attrs["full-path"]) {
    opfPath = tok.attrs["full-path"];
    break;
  }
  if (!opfPath) throw new Error("Not an EPUB: no package file.");
  const opf = await zip.text(opfPath);

  const manifest = new Map<string, { href: string; type: string; props: string }>();
  const spine: string[] = [];
  let ncxId = "", coverId = "";
  for (const tok of tokens(opf)) {
    if (tok.t !== "open") continue;
    if (tok.name === "meta" && tok.attrs.name === "cover" && tok.attrs.content) coverId = tok.attrs.content;
    if (tok.name === "item" && tok.attrs.id && tok.attrs.href) manifest.set(tok.attrs.id, { href: resolvePath(opfPath, tok.attrs.href), type: tok.attrs["media-type"] ?? "", props: tok.attrs.properties ?? "" });
    else if (tok.name === "itemref" && tok.attrs.idref && tok.attrs.linear !== "no") spine.push(tok.attrs.idref);
    else if (tok.name === "spine") ncxId = tok.attrs.toc ?? "";
  }
  const title = elementTexts(opf, "title")[0] ?? "Untitled book";
  const author = elementTexts(opf, "creator")[0];

  const toc = await tableOfContents(zip, manifest, ncxId);
  const chapters: Book["chapters"] = [];
  const images = new Map<string, Promise<string | null>>();
  for (const [n, id] of spine.entries()) {
    const item = manifest.get(id);
    if (!item || !/x?html/.test(item.type) || !zip.has(item.href)) continue;
    const { pieces, heading } = xhtmlPieces(await zip.text(item.href));
    const blocks: Block[] = [];
    for (const p of pieces) {
      if ("md" in p) {
        blocks.push({ type: "markdown", text: p.md });
        continue;
      }
      const path = resolvePath(item.href, p.image);
      if (!zip.has(path)) continue;
      if (!images.has(path)) {
        const mime = IMAGE_MIME[path.split(".").pop()!.toLowerCase()] ?? "";
        images.set(path, mime && mime !== "image/svg+xml" ? zip.bytesOf(path).then((b) => image(b, mime, path)).catch(() => null) : Promise.resolve(null));
      }
      const src = await images.get(path)!;
      if (src) blocks.push({ type: "image", src, ...(p.alt ? { alt: p.alt.slice(0, 500) } : {}), width: 0.7 });
    }
    if (!blocks.length) continue;
    chapters.push({ title: toc.get(item.href) ?? heading ?? (n === 0 ? title : `Part ${chapters.length + 1}`), blocks });
  }
  if (!chapters.length) throw new Error("This EPUB has no readable chapters.");
  const coverItem = [...manifest.values()].find((m) => m.props.split(/\s+/).includes("cover-image")) ?? manifest.get(coverId);
  const coverMime = coverItem && (IMAGE_MIME[coverItem.href.split(".").pop()!.toLowerCase()] ?? coverItem.type);
  const cover = coverItem && coverMime && coverMime !== "image/svg+xml" && /^image\//.test(coverMime) && zip.has(coverItem.href)
    ? { bytes: await zip.bytesOf(coverItem.href).catch(() => null), mime: coverMime } : null;
  return { title, ...(author ? { author } : {}), chapters, ...(cover?.bytes ? { cover: { bytes: cover.bytes, mime: cover.mime } } : {}) };
}

/** File path → the title the table of contents gives it (its first entry). EPUB 3 nav, else NCX. */
async function tableOfContents(zip: ZipReader, manifest: Map<string, { href: string; type: string; props: string }>, ncxId: string) {
  const out = new Map<string, string>();
  const add = (base: string, href: string | undefined, label: string) => {
    const path = href ? resolvePath(base, href) : "";
    const clean = label.replace(/\s+/g, " ").trim();
    if (path && clean && !out.has(path)) out.set(path, clean.slice(0, 200));
  };
  const nav = [...manifest.values()].find((m) => m.props.split(/\s+/).includes("nav"));
  if (nav && zip.has(nav.href)) {
    const src = await zip.text(nav.href);
    let inToc = false, depth = 0, href: string | undefined, label = "", inA = false;
    for (const tok of tokens(src)) {
      if (tok.t === "open" && tok.name === "nav") {
        if (inToc) depth++;
        else if (/toc/.test(attr(tok.attrs, "type") ?? "") || tok.attrs.id === "toc") inToc = true;
      } else if (tok.t === "close" && tok.name === "nav" && inToc) {
        if (depth) depth--;
        else break;
      } else if (inToc && tok.t === "open" && tok.name === "a") {
        inA = true;
        href = tok.attrs.href;
        label = "";
      } else if (inToc && tok.t === "close" && tok.name === "a") {
        inA = false;
        add(nav.href, href, label);
      } else if (inA && tok.t === "text") label += tok.text;
    }
    if (out.size) return out;
  }
  const ncx = manifest.get(ncxId) ?? [...manifest.values()].find((m) => m.type === "application/x-dtbncx+xml");
  if (ncx && zip.has(ncx.href)) {
    const src = await zip.text(ncx.href);
    let label = "", inText = false;
    for (const tok of tokens(src)) {
      if (tok.t === "open" && tok.name === "navpoint") label = "";
      else if (tok.t === "open" && tok.name === "text") inText = true;
      else if (tok.t === "close" && tok.name === "text") inText = false;
      else if (inText && tok.t === "text") label += tok.text;
      else if (tok.t === "open" && tok.name === "content" && label) {
        add(ncx.href, tok.attrs.src, label);
        label = "";
      }
    }
  }
  return out;
}

// --- sections ----------------------------------------------------------------------------------

/**
 * The book as sections: each chapter split at paragraph breaks into parts of about CHUNK_CHARS,
 * pictures in place, every section with the notes margin. Ink sits beside the text it was written
 * next to, so the split never changes after import.
 */
export function bookSections(book: Book): Omit<SectionData, "order" | "createdAt">[] {
  const out: Omit<SectionData, "order" | "createdAt">[] = [];
  for (const ch of book.chapters) {
    let blocks: Block[] = [], text: string[] = [], chars = 0, part = 0;
    const flushText = () => {
      if (text.length) blocks.push({ type: "markdown", text: text.join("\n\n") });
      text = [];
    };
    const flushSection = () => {
      flushText();
      if (!blocks.length) return;
      out.push({ chapter: ch.title, ...(part ? { part } : {}), blocks, template: "plain", minHeight: 360, margin: { side: "right", width: READING_MARGIN } });
      blocks = [];
      chars = 0;
      part++;
    };
    for (const b of ch.blocks) {
      if (b.type === "markdown") {
        // A heading starts a new part unless the part so far is short.
        if (chars > CHUNK_CHARS / 2 && /^#{2,3} /.test(b.text)) flushSection();
        text.push(b.text);
        chars += b.text.length;
      } else {
        flushText();
        blocks.push(b);
        chars += 600;
      }
      if (chars >= CHUNK_CHARS) flushSection();
    }
    flushSection();
  }
  if (out.length > MAX_BOOK_SECTIONS) throw new Error(`This book is too long to import (over ${MAX_BOOK_SECTIONS} pages).`);
  return out;
}
