import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { z } from "zod";
import { inline as bridgeInline, markdown as bridgeMarkdown } from "../../bridge/pages.ts";
import { parseEpub } from "@/lib/epub";
import { bookReport, exportReport, htmlReport, type ConversionReport, type IssueKind } from "@/lib/fidelity";
import { htmlText, parseHtmlPage, renderHtmlBody, sanitizeHtml, scopeCss } from "@/lib/html-page";
import { renderMarkdown } from "@/lib/markdown";
import { PAGE_WIDTH, STROKE_STRIDE, type Block, type SectionEntity, type StrokeData, type TextBoxData } from "@/lib/types";

// The reference corpus (FT-012): each fixture in tests/fixtures/corpus/manifest.json goes through
// the code that converts it in production, comes out as pages, and is compared with what a
// reviewer approved: page order, then each page's text, maths, pictures, citations and notes.
// What's missing is reported at its page, never as a bare pass/fail. The same fixtures drive the
// conversion preview (FT-016), whose issues count as missing here too.

export const CORPUS = join(__dirname, "../fixtures/corpus");
export const KINDS = ["text", "math", "illustration", "citation", "annotation"] as const;
export type MissingKind = (typeof KINDS)[number];

const Page = z.object({
  pageIndex: z.number().int().min(0),
  requiredText: z.array(z.string()).default([]),
  requiredMath: z.array(z.string()).default([]),
  requiredIllustrations: z.array(z.string()).default([]),
  requiredCitations: z.array(z.string()).default([]),
  requiredAnnotations: z.array(z.string()).optional(),
});
const Fixture = z.object({
  id: z.string().regex(/^[a-z0-9-]+$/),
  format: z.enum(["epub", "html", "pptx", "study-page", "notebook", "generated"]),
  input: z.string(),
  description: z.string(),
  /** Issues it covers (project-issues.csv). */
  issues: z.array(z.string().regex(/^PS-\d{3}$/)).default([]),
  /** Degraded on purpose: `expectedMissing` is what the checker must find, no more, no less. */
  degraded: z.boolean().default(false),
  expected: z.object({ pageOrder: z.array(z.string()).min(1), perPage: z.array(Page) }),
  expectedMissing: z.array(z.object({ pageIndex: z.number().int(), kind: z.enum(KINDS) })).default([]),
  /** Generated material a reviewer also judges with RUBRIC.md. */
  rubric: z.boolean().default(false),
});
export const Manifest = z.object({
  version: z.number().int(),
  approval: z.object({
    status: z.enum(["pending", "approved"]),
    reviewer: z.string().optional(),
    date: z.string().optional(),
    notes: z.string().optional(),
  }),
  fixtures: z.array(Fixture).min(1),
});
export type CorpusFixture = z.infer<typeof Fixture>;
export type CorpusManifest = z.infer<typeof Manifest>;

export function loadManifest(): CorpusManifest {
  return Manifest.parse(JSON.parse(readFileSync(join(CORPUS, "manifest.json"), "utf8")));
}

/** A converted page as the checker reads it: its label, its text, and what's on it by kind. */
export interface ActualPage {
  label: string;
  text: string;
  math: string[];
  illustrations: string[];
  citations: string;
  annotations: string[];
}
/** `html`: each page as padSync draws it (the production renderers), for scripts/corpus-check.mjs to load in Chromium. */
export interface Converted { pages: ActualPage[]; report?: ConversionReport; html?: string[] }

export interface MissingElement { pageIndex: number; kind: MissingKind; expected: string; detail: string }
export interface StructuralReport {
  fixtureId: string;
  passed: boolean;
  pageOrderMismatch?: { expected: string[]; actual: string[] };
  missingByPage: MissingElement[];
}

// --- Conversions, one per format: the production code, then its pages ---------------------------

const mathIn = (s: string) => [...s.matchAll(/\$\$([\s\S]+?)\$\$|\$([^$\n]+?)\$/g)].map((m) => (m[1] ?? m[2]).trim());
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** A folder of files as a zip (stored, no compression): the EPUB fixtures are kept unzipped, to read in review. */
export function zipFolder(dir: string): Uint8Array {
  const files: [string, Uint8Array][] = [];
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else files.push([relative(dir, p), new Uint8Array(readFileSync(p))]);
    }
  };
  walk(dir);
  // mimetype first, as the EPUB spec asks.
  files.sort(([a], [b]) => (a === "mimetype" ? -1 : b === "mimetype" ? 1 : 0));
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const local: number[] = [], central: number[] = [];
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  for (const [name, data] of files) {
    const nameBytes = new TextEncoder().encode(name), offset = local.length, c = crc(data);
    u32(local, 0x04034b50); u16(local, 20); u16(local, 0); u16(local, 0); u16(local, 0); u16(local, 0);
    u32(local, c); u32(local, data.length); u32(local, data.length); u16(local, nameBytes.length); u16(local, 0);
    local.push(...nameBytes, ...data);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, 0); u16(central, 0); u16(central, 0); u16(central, 0);
    u32(central, c); u32(central, data.length); u32(central, data.length); u16(central, nameBytes.length); u16(central, 0); u16(central, 0);
    u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...nameBytes);
  }
  const end: number[] = [];
  u32(end, 0x06054b50); u16(end, 0); u16(end, 0); u16(end, files.length); u16(end, files.length); u32(end, central.length); u32(end, local.length); u16(end, 0);
  return new Uint8Array([...local, ...central, ...end]);
}

async function epubPages(f: CorpusFixture): Promise<Converted> {
  // Pictures become data: URLs in the app (encodeImage, which also rasterises SVG); here as they are.
  const book = await parseEpub(zipFolder(join(CORPUS, f.input)), async (b, mime) => `data:${mime};base64,${Buffer.from(b).toString("base64")}`);
  const pages = book.chapters.map((c) => {
    const md = c.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n");
    return {
      label: c.title,
      text: norm(md),
      math: mathIn(md),
      illustrations: c.blocks.flatMap((b) => (b.type === "image" && b.alt ? [b.alt] : [])),
      citations: norm(md),
      annotations: [],
    };
  });
  return { pages, report: bookReport(f.input, book), html: book.chapters.map((c) => blocksHtml(c.blocks)) };
}

function htmlPages(f: CorpusFixture): Converted {
  const parsed = parseHtmlPage(readFileSync(join(CORPUS, f.input), "utf8"), f.input);
  const pages = parsed.sections.map((s, i) => {
    const body = sanitizeHtml(s.html?.body ?? "");
    const tpl = document.createElement("template");
    tpl.innerHTML = body;
    const text = htmlText(body);
    return {
      label: s.title ?? `Section ${i + 1}`,
      text: norm(text),
      math: [...tpl.content.querySelectorAll("[data-math]")].map((e) => norm(e.textContent ?? "")).concat([...text.matchAll(/\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g)].map((m) => norm(m[1] ?? m[2]))),
      illustrations: [...tpl.content.querySelectorAll("img")].filter((img) => /^(https:|data:image\/)/i.test(img.getAttribute("src") ?? "")).map((img) => img.getAttribute("alt") ?? ""),
      citations: [...tpl.content.querySelectorAll("[data-source]")].map((e) => `[source:${e.getAttribute("data-source")}]`).join(" ") + " " + norm(text),
      annotations: [],
    };
  });
  return { pages, report: htmlReport(f.input, parsed), html: parsed.sections.map((s) => htmlSide(s.html!)) };
}

function pptxPages(f: CorpusFixture): Converted {
  const dir = mkdtempSync(join(tmpdir(), "padsync-corpus-"));
  try {
    const build = String.raw`
import json, sys, zipfile
spec = json.load(open(sys.argv[1]))
P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
REL = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
with zipfile.ZipFile(sys.argv[2], "w") as z:
    ids = "".join(f'<p:sldId id="{256 + n}" r:id="{r}"/>' for n, r in enumerate(spec["show"]))
    z.writestr("ppt/presentation.xml", f'<p:presentation {P}><p:sldIdLst>{ids}</p:sldIdLst></p:presentation>')
    rels = "".join(f'<Relationship Id="{r}" Type="slide" Target="{t}"/>' for r, t in spec["rels"].items())
    z.writestr("ppt/_rels/presentation.xml.rels", f'<Relationships {REL}>{rels}</Relationships>')
    for name, text in spec["slides"].items():
        z.writestr(f"ppt/slides/{name}", f'<p:sld {P}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
`;
    const deck = join(dir, "deck.pptx");
    execFileSync("python3", ["-c", build, join(CORPUS, f.input), deck]);
    const out = JSON.parse(execFileSync("python3", [join(__dirname, "../../bridge/extract.py"), deck], { encoding: "utf8" })) as { pages: string[] };
    const pages = out.pages.map((t, i) => ({ label: `Slide ${i + 1}`, text: norm(t), math: [], illustrations: [], citations: norm(t), annotations: [] }));
    return { pages, html: out.pages.map((t) => `<p>${escHtml(t)}</p>`) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function studyPage(f: CorpusFixture): Converted {
  const md = readFileSync(join(CORPUS, f.input), "utf8");
  const html = bridgeMarkdown(md);
  // The page's KaTeX reads the maths as it is in the HTML: it must come through unescaped by emphasis.
  const text = norm(html.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"'));
  const title = /^#\s+(.*)$/m.exec(md)?.[1] ?? f.input;
  const math = [...text.matchAll(/\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]/g)].map((m) => norm(m[1] ?? m[2]));
  return { pages: [{ label: bridgeInline(title).replace(/<[^>]*>/g, ""), text, math, illustrations: [], citations: text, annotations: [] }], html: [`<div class="html-page">${renderHtmlBody(html)}</div>`] };
}

interface NotebookFixture { sections: SectionEntity[]; children: { kind: string; parentId: string; id: string; data: unknown }[]; hidden: string[] }

function notebookPages(f: CorpusFixture): Converted {
  const nb = JSON.parse(readFileSync(join(CORPUS, f.input), "utf8")) as NotebookFixture;
  const textboxes = new Map<string, TextBoxData[]>();
  for (const c of nb.children) if (c.kind === "textbox") textboxes.set(c.parentId, [...(textboxes.get(c.parentId) ?? []), c.data as TextBoxData]);
  const report = exportReport(f.input, nb.sections, { hidden: new Set(nb.hidden), textboxes });
  const html = nb.sections.map((s) => {
    const kids = nb.children.filter((c) => c.parentId === s.id);
    const ink = kids.filter((c) => c.kind === "stroke").map((c) => {
      const pts = (c.data as StrokeData).pts, xy: string[] = [];
      for (let k = 0; k < pts.length; k += STROKE_STRIDE) xy.push(`${pts[k]},${pts[k + 1]}`);
      return `<polyline data-stroke="${c.id}" points="${xy.join(" ")}" fill="none" stroke="#111" stroke-width="2"/>`;
    });
    // Typed notes where the editor puts them: at x, y, w wide, wrapping, as tall as their text.
    const notes = kids.filter((c) => c.kind === "textbox").map((c) => {
      const t = c.data as TextBoxData;
      return `<div data-note="${escHtml(t.text.split("\n")[0])}" style="position:absolute;left:${t.x}px;top:${t.y}px;width:${t.w}px;font-size:${t.fontSize}px;line-height:1.35;white-space:pre-wrap;color:${t.color}">${escHtml(t.text)}</div>`;
    });
    const body = s.data.html ? htmlSide(s.data.html) : blocksHtml(s.data.blocks);
    return `<div data-sheet style="position:relative;width:${PAGE_WIDTH}px;min-height:900px">${body}<svg style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none">${ink.join("")}</svg>${notes.join("")}</div>`;
  });
  const pages = nb.sections.map((s) => {
    const md = s.data.blocks.map((b) => ("text" in b ? b.text : "")).join("\n\n");
    const html = s.data.html ? htmlText(s.data.html.body) : "";
    const text = norm(`${md} ${html}`);
    return {
      label: s.data.title ?? s.id,
      text,
      math: mathIn(`${md} ${html}`),
      illustrations: [],
      citations: text,
      // What the PDF carries for this page: its strokes by id, its typed notes by first line.
      annotations: nb.children.filter((c) => c.parentId === s.id).map((c) => (c.kind === "textbox" ? (c.data as TextBoxData).text.split("\n")[0] : `stroke:${c.id}`)),
    };
  });
  return { pages, report, html };
}

function generatedPages(f: CorpusFixture): Converted {
  const g = JSON.parse(readFileSync(join(CORPUS, f.input), "utf8")) as { explanations: { concept: string; text: string; sources: string[] }[]; cards: { front: string; back: string; sources: string[] }[] };
  const page = (label: string, md: string, sources: string[]) => {
    // Maths must render: a KaTeX error is maths lost on the page.
    const html = renderMarkdown(md);
    const math = html.includes("katex-error") ? [] : mathIn(md);
    return { label, text: norm(md), math, illustrations: [], citations: sources.map((s) => `[source:${s}]`).join(" ") + " " + norm(md), annotations: [] };
  };
  const all = [...g.explanations.map((e) => [e.concept, e.text, e.sources] as const), ...g.cards.map((c, i) => [`Card ${i + 1}`, `${c.front}\n\n${c.back}`, c.sources] as const)];
  return { pages: all.map(([l, md, src]) => page(l, md, [...src])), html: all.map(([, md]) => renderMarkdown(md)) };
}

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** A section's blocks as the notebook shows them: Markdown rendered, pictures as images. */
const blocksHtml = (blocks: Block[]) => blocks.map((b) => (b.type === "image" ? `<img src="${b.src}" alt="${escHtml(b.alt ?? "")}" style="max-width:70%">` : "text" in b ? renderMarkdown(b.text) : "")).join("");
/** An HTML page section as SectionContent draws it: its CSS scoped, the body sanitised and its maths rendered. */
const htmlSide = (h: { body: string; css: string }) => `<style>${scopeCss(h.css)}</style><div class="html-page">${renderHtmlBody(h.body)}</div>`;

/** Every page of every fixture, as drawn, in one HTML file for Chromium: each page marked with its fixture and index. */
export function renderedCorpus(items: { fixture: CorpusFixture; got: Converted }[], katexCss: string): string {
  const pages = items.flatMap(({ fixture, got }) => (got.html ?? []).map((h, i) => `<section data-corpus-page="${fixture.id}:${i}" data-degraded="${fixture.degraded}"><h6>${escHtml(fixture.id)} · page ${i + 1}</h6>${h}</section>`));
  return `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="${katexCss}"><style>body{font:16px/1.5 system-ui;margin:0;padding:16px}section{border:1px solid #ccc;margin:0 0 16px;padding:12px;width:max-content;min-width:600px;max-width:${PAGE_WIDTH + 40}px}h6{margin:0 0 8px;color:#888}</style></head><body>${pages.join("\n")}</body></html>`;
}

export async function convert(f: CorpusFixture): Promise<Converted> {
  switch (f.format) {
    case "epub": return epubPages(f);
    case "html": return htmlPages(f);
    case "pptx": return pptxPages(f);
    case "study-page": return studyPage(f);
    case "notebook": return notebookPages(f);
    case "generated": return generatedPages(f);
  }
}

// --- The check --------------------------------------------------------------------------------

/** What the conversion preview flags, as the corpus counts it: a picture or equation it lost, a note cut off. */
// A page folded away on screen (Questions only) is still exported: a difference the preview shows,
// not a loss. A page split to fit keeps all of it.
const ISSUE_KIND: Record<IssueKind, MissingKind | null> = {
  "missing-math": "math",
  "unsupported-math": "math",
  "missing-illustration": "illustration",
  "svg-fallback": "illustration",
  "cropped-annotation": "annotation",
  "collapsed-page": null,
  "omitted-html": "text",
  "oversized-section": null,
};

const has = (hay: string, needle: string) => norm(hay).toLowerCase().includes(norm(needle).toLowerCase());

export function checkFixture(f: CorpusFixture, got: Converted): StructuralReport {
  const missing: MissingElement[] = [];
  const actualOrder = got.pages.map((p) => p.label);
  const orderOk = f.expected.pageOrder.length === actualOrder.length && f.expected.pageOrder.every((l, i) => has(actualOrder[i], l));
  for (const want of f.expected.perPage) {
    const page = got.pages[want.pageIndex];
    const miss = (kind: MissingKind, expected: string, detail: string) => missing.push({ pageIndex: want.pageIndex, kind, expected, detail });
    if (!page) {
      miss("text", f.expected.pageOrder[want.pageIndex] ?? `page ${want.pageIndex + 1}`, "the page is missing");
      continue;
    }
    for (const t of want.requiredText) if (!has(page.text, t)) miss("text", t, `not in "${page.label}"`);
    for (const m of want.requiredMath) if (!page.math.some((x) => has(x, m))) miss("math", m, page.math.length ? `maths on the page: ${page.math.join(" · ")}` : "no maths on the page");
    for (const a of want.requiredIllustrations) if (!page.illustrations.some((x) => has(x, a))) miss("illustration", a, page.illustrations.length ? `pictures on the page: ${page.illustrations.join(" · ")}` : "no pictures on the page");
    for (const c of want.requiredCitations) if (!has(page.citations, c)) miss("citation", c, `not cited on "${page.label}"`);
    for (const n of want.requiredAnnotations ?? []) if (!page.annotations.some((x) => has(x, n))) miss("annotation", n, "not carried with the page");
  }
  // The preview's findings are losses too, at their page (a note cut off at the edge is still "there").
  for (const i of got.report?.issues ?? []) {
    const kind = ISSUE_KIND[i.kind];
    if (kind && !missing.some((m) => m.pageIndex === i.pageIndex && m.kind === kind)) missing.push({ pageIndex: i.pageIndex, kind, expected: i.kind, detail: `${i.locationLabel}: ${i.detail}` });
  }
  missing.sort((a, b) => a.pageIndex - b.pageIndex || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
  return {
    fixtureId: f.id,
    passed: orderOk && !missing.length,
    ...(orderOk ? {} : { pageOrderMismatch: { expected: f.expected.pageOrder, actual: actualOrder } }),
    missingByPage: missing,
  };
}

/** Whether a degraded fixture's report found exactly what it should (each expected page and kind, nothing else). */
export function matchesExpectedMissing(f: CorpusFixture, r: StructuralReport) {
  const key = (m: { pageIndex: number; kind: string }) => `${m.pageIndex}:${m.kind}`;
  const found = new Set(r.missingByPage.map(key)), want = new Set(f.expectedMissing.map(key));
  return { ok: found.size === want.size && [...want].every((k) => found.has(k)), found: [...found].sort(), want: [...want].sort() };
}
