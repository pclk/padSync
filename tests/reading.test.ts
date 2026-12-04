import { describe, expect, it } from "vitest";
import { buildBundlePrompt } from "../bridge/lib.ts";
import { DEFAULT_CONTEXT, buildBundle, type ContextOptions, type SectionInput } from "@/lib/context";
import { CHUNK_CHARS, READING_MARGIN, bookSections, escapeMd, parseEpub, resolvePath, sanitizeSvg, xhtmlPieces, type Book } from "@/lib/epub";
import { renderMarkdown } from "@/lib/markdown";
import { pdfSections } from "@/lib/pdf-meta";
import { advanceReached, bookProgress, onShelf, readingContext, READING_PROMPTS } from "@/lib/reading";
import type { SectionData } from "@/lib/types";
import { ZipReader } from "@/lib/zip";

// --- a ZIP writer for fixtures: stored entries, or deflated ones through CompressionStream -------

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff;
  for (const x of b) c = CRC_TABLE[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
async function deflate(b: Uint8Array) {
  return new Uint8Array(await new Response(new Blob([b as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}
async function zip(files: Record<string, string | Uint8Array>, deflated = true) {
  const enc = new TextEncoder();
  const local: number[] = [], central: number[] = [];
  let count = 0;
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  for (const [name, content] of Object.entries(files)) {
    const raw = typeof content === "string" ? enc.encode(content) : content;
    // mimetype is stored, as the EPUB spec asks.
    const method = deflated && name !== "mimetype" ? 8 : 0;
    const data = method ? await deflate(raw) : raw;
    const nameBytes = enc.encode(name);
    const offset = local.length;
    u32(local, 0x04034b50); u16(local, 20); u16(local, 0); u16(local, method); u16(local, 0); u16(local, 0);
    u32(local, crc32(raw)); u32(local, data.length); u32(local, raw.length); u16(local, nameBytes.length); u16(local, 0);
    local.push(...nameBytes, ...data);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, 0); u16(central, method); u16(central, 0); u16(central, 0);
    u32(central, crc32(raw)); u32(central, data.length); u32(central, raw.length); u16(central, nameBytes.length); u16(central, 0); u16(central, 0);
    u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...nameBytes);
    count++;
  }
  const end: number[] = [];
  u32(end, 0x06054b50); u16(end, 0); u16(end, 0); u16(end, count); u16(end, count); u32(end, central.length); u32(end, local.length); u16(end, 0);
  return new Uint8Array([...local, ...central, ...end]);
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const xhtml = (body: string) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title><style>p{color:red}</style></head><body>${body}</body></html>`;

function epubFiles(extra: Record<string, string | Uint8Array> = {}): Record<string, string | Uint8Array> {
  return {
    mimetype: "application/epub+zip",
    "META-INF/container.xml": `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    "OEBPS/content.opf": `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>The Great Gatsby</dc:title><dc:creator id="a">F. Scott Fitzgerald</dc:creator></metadata>
      <manifest>
        <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
        <item id="cover" href="text/cover.xhtml" media-type="application/xhtml+xml"/>
        <item id="c1" href="text/chapter-1.xhtml" media-type="application/xhtml+xml"/>
        <item id="c2" href="text/chapter%202.xhtml" media-type="application/xhtml+xml"/>
        <item id="img" href="images/eyes.png" media-type="image/png"/>
      </manifest>
      <spine><itemref idref="nav" linear="no"/><itemref idref="cover"/><itemref idref="c1"/><itemref idref="c2"/></spine></package>`,
    "OEBPS/nav.xhtml": xhtml(`<nav epub:type="toc"><ol><li><a href="text/chapter-1.xhtml">Chapter I</a></li><li><a href="text/chapter%202.xhtml#start">Chapter II</a></li></ol></nav><nav epub:type="landmarks"><ol><li><a href="text/cover.xhtml">Cover</a></li></ol></nav>`),
    "OEBPS/text/cover.xhtml": xhtml(`<section><img src="../images/eyes.png" alt="Eyes over Queens"/></section>`),
    "OEBPS/text/chapter-1.xhtml": xhtml(`<section epub:type="chapter"><h2>I</h2>
      <p>In my younger and more vulnerable years my father gave me some advice that I’ve been turning over in my mind <i>ever since</i>.</p>
      <p>“Whenever you feel like criticizing anyone,” he told me, “just remember that all the people in this world haven’t had the advantages that you’ve had.”</p>
      <span epub:type="pagebreak" id="p2" title="2"></span>
      <p>It cost $5 and *not* $10 &amp; that was <b> that</b>.</p>
      <p>1984. A year, not a list.</p>
      <blockquote><p>So we beat on, boats against the current,<br/>borne back ceaselessly into the past.</p></blockquote>
      <hr/>
      <p>Last line.</p></section>`),
    "OEBPS/text/chapter 2.xhtml": xhtml(`<h2 id="start">II</h2><p>About half way between West Egg and New York…</p>`),
    "OEBPS/images/eyes.png": PNG,
    ...extra,
  };
}

describe("ZIP reader", () => {
  it("reads stored and deflated entries", async () => {
    for (const deflated of [false, true]) {
      const z = new ZipReader(await zip({ "a.txt": "hello", "dir/b.txt": "world ".repeat(200) }, deflated));
      expect(await z.text("a.txt")).toBe("hello");
      expect(await z.text("dir/b.txt")).toBe("world ".repeat(200));
    }
  });
  it("rejects what isn't a ZIP", () => {
    expect(() => new ZipReader(new Uint8Array(100))).toThrow(/Not a ZIP/);
  });
});

describe("EPUB import", () => {
  it("reads the title, author and chapters in spine order, with the table of contents' names", async () => {
    const seen: string[] = [];
    const book = await parseEpub(await zip(epubFiles()), async (_b, mime, path) => (seen.push(`${mime} ${path}`), "data:image/png;base64,AAAA"));
    expect(book.title).toBe("The Great Gatsby");
    expect(book.author).toBe("F. Scott Fitzgerald");
    // The nav document is linear="no"; the cover has only a picture, named after the book.
    expect(book.chapters.map((c) => c.title)).toEqual(["The Great Gatsby", "Chapter I", "Chapter II"]);
    expect(seen).toEqual(["image/png OEBPS/images/eyes.png"]);
    expect(book.chapters[0].blocks).toEqual([{ type: "image", src: "data:image/png;base64,AAAA", alt: "Eyes over Queens", width: 0.7 }]);
  });

  it("turns XHTML into Markdown that renders as the text", async () => {
    // Without a picture handler the cover (only a picture) drops out.
    const book = await parseEpub(await zip(epubFiles()));
    expect(book.chapters.map((c) => c.title)).toEqual(["Chapter I", "Chapter II"]);
    const md = book.chapters[0].blocks.map((b) => (b.type === "markdown" ? b.text : "")).join("\n\n");
    expect(md).toContain("## I");
    expect(md).toContain("over in my mind *ever since*.");
    expect(md).toContain("It cost \\$5 and \\*not\\* \\$10 & that was **that**.");
    expect(md).toContain("1984\\. A year");
    expect(md).toContain("> So we beat on, boats against the current,  \n> borne back ceaselessly into the past.");
    expect(md).toContain("* * *");
    expect(md).not.toContain("p{color");
    const html = renderMarkdown(md);
    expect(html).not.toContain("katex");
    expect(html).toContain("$5");
    expect(html).toContain("*not*");
    expect(html).not.toMatch(/<ol/);
    expect(html).toContain("<em>ever since</em>");
    expect(html).toContain("<blockquote>");
  });

  it("refuses DRM but allows font obfuscation", async () => {
    const adobe = `<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/><enc:CipherData><enc:CipherReference URI="OEBPS/text/chapter-1.xhtml"/></enc:CipherData></enc:EncryptedData></encryption>`;
    await expect(parseEpub(await zip(epubFiles({ "META-INF/encryption.xml": adobe })))).rejects.toThrow(/DRM/);
    await expect(parseEpub(await zip(epubFiles({ "META-INF/rights.xml": "<rights/>" })))).rejects.toThrow(/DRM/);
    const fonts = adobe.replace("http://www.w3.org/2001/04/xmlenc#aes128-cbc", "http://www.idpf.org/2008/embedding");
    expect((await parseEpub(await zip(epubFiles({ "META-INF/encryption.xml": fonts })))).chapters).toHaveLength(2);
  });

  it("rejects files that aren't EPUBs", async () => {
    await expect(parseEpub(new TextEncoder().encode("%PDF-1.7"))).rejects.toThrow(/Not an EPUB/);
    await expect(parseEpub(await zip({ mimetype: "application/epub+zip" }))).rejects.toThrow(/container/);
  });

  it("resolves relative and encoded paths", () => {
    expect(resolvePath("OEBPS/text/c1.xhtml", "../images/a%20b.png#x")).toBe("OEBPS/images/a b.png");
    expect(resolvePath("OEBPS/content.opf", "text/c1.xhtml")).toBe("OEBPS/text/c1.xhtml");
    expect(escapeMd("a_b [c] <d>")).toBe("a\\_b \\[c\\] \\<d\\>");
  });

  it("keeps no-break and zero-width spaces, collapsing only ordinary white space", () => {
    const { pieces } = xhtmlPieces(xhtml(`<p>unsought\ufeff—\u2060frequently   Mr.\u00a0Gatsby\n  smiled</p>`));
    expect(pieces).toEqual([{ md: "unsought\ufeff—\u2060frequently Mr.\u00a0Gatsby smiled" }]);
  });

  it("skips hidden elements and keeps a heading for an untitled chapter", () => {
    const { pieces, heading } = xhtmlPieces(xhtml(`<h1>The <em>Valley</em> of Ashes</h1><div hidden="hidden"><p>secret</p></div><p style="display: none">gone</p><p>Shown</p>`));
    expect(heading).toBe("The Valley of Ashes");
    expect(pieces).toEqual([{ md: "## The *Valley* of Ashes" }, { md: "Shown" }]);
  });
});

describe("book sections", () => {
  const para = (n: number) => ({ type: "markdown" as const, text: `Paragraph ${n} `.padEnd(400, "x") });
  const book: Book = { title: "B", chapters: [{ title: "One", blocks: Array.from({ length: 20 }, (_, i) => para(i)) }, { title: "Two", blocks: [para(99)] }] };

  it("splits chapters at paragraph breaks into parts of about a screen, each with the notes margin", () => {
    const secs = bookSections(book);
    const one = secs.filter((s) => s.chapter === "One");
    expect(one.length).toBe(Math.ceil((20 * 400) / CHUNK_CHARS));
    expect(one.map((s) => s.part ?? 0)).toEqual(one.map((_, i) => i));
    for (const s of secs) {
      expect(s.margin).toEqual({ side: "right", width: READING_MARGIN });
      expect(s.title).toBeUndefined();
      expect(s.blocks.every((b) => b.type !== "markdown" || b.text.length <= CHUNK_CHARS + 400)).toBe(true);
    }
    // Every paragraph once, in order.
    const text = secs.flatMap((s) => s.blocks.map((b) => (b.type === "markdown" ? b.text : ""))).join("\n\n");
    expect(text.match(/Paragraph \d+/g)).toEqual([...Array.from({ length: 20 }, (_, i) => `Paragraph ${i}`), "Paragraph 99"]);
    expect(secs.at(-1)).toMatchObject({ chapter: "Two" });
    expect(secs.at(-1)!.part).toBeUndefined();
  });
});

describe("PDF read as a book", () => {
  it("narrows the page to leave the notes margin", () => {
    const [s] = pdfSections("d", "a.pdf", [{ width: 600, height: 800, text: "" }], READING_MARGIN);
    const width = 1376 - Math.round(1376 * READING_MARGIN);
    expect(s.pdf).toMatchObject({ width, height: Math.ceil((width * 800) / 600) });
    expect(s.margin).toEqual({ side: "right", width: READING_MARGIN });
    const [plain] = pdfSections("d", "a.pdf", [{ width: 600, height: 800, text: "" }]);
    expect(plain.pdf!.width).toBeUndefined();
    expect(plain.margin).toBeUndefined();
  });
});

describe("reading companion", () => {
  const data = (i: number, chapter = "Chapter I"): SectionData => ({ chapter, ...(i ? { part: i } : {}), blocks: [{ type: "markdown", text: `Text of part ${i}` }], template: "plain", minHeight: 0, order: i + 1, createdAt: 0 });
  const sections: SectionInput[] = Array.from({ length: 5 }, (_, i) => ({ id: `s${i}`, data: data(i), notes: [], lastActivity: 0, inked: i === 1, render: { base64: "AAAA", width: 10, height: 10 } }));
  const reading = readingContext("The Great Gatsby", { format: "epub", companion: true, reached: 1, author: "F. Scott Fitzgerald" }, sections, 2);

  it("moves the spoiler line on to the page on screen, never back", () => {
    expect(reading).toMatchObject({ reached: 2, total: 5, place: "Chapter I (part 3)" });
    expect(readingContext("B", { format: "epub", companion: true, reached: 3 }, sections, 0).reached).toBe(3);
    expect(advanceReached({ format: "epub", companion: true, reached: 3 }, 2)).toBeNull();
    expect(advanceReached({ format: "epub", companion: true, reached: 3 }, 4)).toBe(4);
    expect(advanceReached({ format: "epub", companion: true }, 0)).toBe(0);
  });

  it("sends nothing past the spoiler line, renders only pages with ink, and says how to help", () => {
    const o: ContextOptions = { ...DEFAULT_CONTEXT, scope: "all", reading };
    const b = buildBundle({ title: "The Great Gatsby", sections }, o);
    expect(b.sectionIds).toEqual(["s0", "s1", "s2"]);
    const md = b.files.find((f) => f.path === "notebook.md")!.text!;
    expect(md).toContain("Text of part 2");
    expect(md).not.toContain("Text of part 3");
    expect(md).toContain("## 3. Chapter I (part 3)");
    expect(b.files.filter((f) => f.path.startsWith("renders/")).map((f) => f.path)).toEqual(["renders/02-section.png"]);
    expect(b.skipped).toEqual([]);
    const guide = b.files.find((f) => f.path === "reading.md")!.text!;
    expect(guide).toContain("*The Great Gatsby* by F. Scott Fitzgerald");
    expect(guide).toContain("Section 3 of 5: Chapter I (part 3)");
    expect(guide).toMatch(/Do not reveal/);
    expect(b.files.find((f) => f.path === "README.md")!.text).toContain("reading.md");

    // A page past the line, chosen directly, is still not sent.
    expect(buildBundle({ title: "B", sections }, { ...o, scope: "sections", sectionIds: ["s4"] }).error).toMatch(/past where you've read/);
    // A selection carries the guide too.
    const sel = buildBundle({ title: "B", sections, selection: { sectionId: "s1", text: "boats" } }, { ...o, scope: "selection" });
    expect(sel.files.map((f) => f.path)).toContain("reading.md");
  });

  it("leaves a notebook without reading mode as it was", () => {
    const b = buildBundle({ title: "B", sections }, { ...DEFAULT_CONTEXT, scope: "all" });
    expect(b.sectionIds).toHaveLength(5);
    expect(b.files.some((f) => f.path === "reading.md")).toBe(false);
  });

  it("has a voice retell prompt and fits the prompt menu", () => {
    expect(READING_PROMPTS.length).toBeLessThanOrEqual(8);
    expect(READING_PROMPTS.find((p) => p.id === "r-retell")).toMatchObject({ voice: true, send: true });
    expect(new Set(READING_PROMPTS.map((p) => p.id)).size).toBe(READING_PROMPTS.length);
  });

  it("makes the bridge a reading companion when the bundle has reading.md", () => {
    const files = [{ path: "reading.md", mime: "text/markdown" as const, text: "# Reading companion" }];
    expect(buildBundlePrompt("Why?", { dir: "/tmp/job", files, out: undefined }, "claude")).toMatch(/^You are my reading companion/);
    expect(buildBundlePrompt("Why?", { dir: "/tmp/job", files: [], out: undefined }, "claude")).toMatch(/university student/);
  });
});

describe("the Books shelf", () => {
  it("puts EPUBs on the shelf and leaves PDFs read as books where they were unless moved", () => {
    expect(onShelf({ reading: { format: "epub", companion: true } })).toBe(true);
    expect(onShelf({ reading: { format: "pdf", companion: true } })).toBe(false);
    expect(onShelf({ reading: { format: "pdf", companion: true, shelf: true } })).toBe(true);
    expect(onShelf({ reading: { format: "epub", companion: true, shelf: false } })).toBe(false);
    expect(onShelf({})).toBe(false);
  });

  it("tells unread, reading and finished apart", () => {
    expect(bookProgress({ format: "epub", companion: true, reached: 0 }, 11)).toEqual({ fraction: 0, state: "unread" });
    expect(bookProgress({ format: "epub", companion: true, reached: 0 }, 11, true).state).toBe("reading");
    expect(bookProgress({ format: "epub", companion: true, reached: 5 }, 11)).toEqual({ fraction: 0.5, state: "reading" });
    expect(bookProgress({ format: "epub", companion: true, reached: 2, finishedAt: 1 }, 11)).toEqual({ fraction: 1, state: "finished" });
  });

  it("finds the cover the package names", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const files = epubFiles({ "OEBPS/images/eyes.png": png });
    files["OEBPS/content.opf"] = (files["OEBPS/content.opf"] as string).replace('<item id="img" href="images/eyes.png" media-type="image/png"/>', '<item id="img" href="images/eyes.png" media-type="image/png" properties="cover-image"/>');
    const book = await parseEpub(await zip(files));
    expect(book.cover?.mime).toBe("image/png");
    expect([...book.cover!.bytes]).toEqual([...png]);
    expect((await parseEpub(await zip(epubFiles()))).cover).toBeUndefined();
  });
});

describe("built-in prompts match the native app's (PS-074)", () => {
  it("has the same id, label, text, send, voice, context and icon on both", async () => {
    const { readFileSync } = await import("node:fs");
    const { DEFAULT_PROMPTS } = await import("@/lib/prompts");
    const { READING_PROMPTS } = await import("@/lib/reading");
    const swift = readFileSync(new URL("../ios/PadSync/Controls/DeviceSettings.swift", import.meta.url), "utf8");
    const str = String.raw`"((?:[^"\\]|\\.)*)"`;
    const re = new RegExp(String.raw`ChatPrompt\(id: ${str}, label: ${str}, text: ${str}, send: (true|false), voice: (true|false), context: \.(\w+), icon: ${str}\)`, "g");
    const native = [...swift.matchAll(re)].map((m) => ({ id: m[1], label: m[2], text: m[3].replace(/\\"/g, '"'), send: m[4] === "true", voice: m[5] === "true", context: m[6], icon: m[7] }));
    const web = [...DEFAULT_PROMPTS, ...READING_PROMPTS].map(({ id, label, text, send, voice, context, icon }) => ({ id, label, text, send, voice, context, icon }));
    expect(native).toHaveLength(web.length);
    expect(native).toEqual(web);
    expect(native.find((p) => p.id === "r-retell")?.context).toBe("section");
  });
});

describe("EPUB maths (PS-028)", () => {
  const md = (body: string) => xhtmlPieces(xhtml(body)).pieces.map((p) => ("md" in p ? p.md : "")).join("\n\n");
  const renders = (text: string) => {
    const html = renderMarkdown(text);
    expect(html).toContain("katex");
    expect(html).not.toContain("katex-error");
    return html;
  };

  it("keeps inline equations in their sentence as LaTeX the notebook renders", () => {
    const text = md(`<p>Einstein wrote <math><mi>E</mi><mo>=</mo><mi>m</mi><msup><mi>c</mi><mn>2</mn></msup></math> in 1905.</p>`);
    expect(text).toBe("Einstein wrote $E=m{c}^{2}$ in 1905.");
    const html = renders(text);
    expect(html).toContain("Einstein wrote");
    expect(html).toContain("in 1905.");
    for (const ch of ["E", "m", "c", "2"]) expect(html).toContain(`>${ch}<`);
  });

  it("puts display equations in their own block", () => {
    const text = md(`<p>Before</p><math display="block"><mfrac><mn>1</mn><msqrt><mi>x</mi></msqrt></mfrac></math><p>After</p>`);
    expect(text).toBe("Before\n\n$$\n\\frac{1}{\\sqrt{x}}\n$$\n\nAfter");
    expect(renders(text)).toContain("math-block");
  });

  it("prefers the publisher's TeX annotation", () => {
    const text = md(`<p><math><semantics><mrow><mo>∫</mo><mi>x</mi></mrow><annotation encoding="application/x-tex">\\int_0^1 x^2\\,dx</annotation></semantics></math></p>`);
    expect(text).toBe("$\\int_0^1 x^2\\,dx$");
    renders(text);
    expect(md(`<p><math><semantics><mi>y</mi><annotation encoding="TeX">$y^2$</annotation></semantics></math></p>`)).toBe("$y^2$");
  });

  it("converts sums, accents, functions, Greek letters, fences and matrices", () => {
    const cases: [string, string][] = [
      [`<munderover><mo>∑</mo><mrow><mi>i</mi><mo>=</mo><mn>1</mn></mrow><mi>n</mi></munderover><msub><mi>a</mi><mi>i</mi></msub>`, "\\sum_{i=1}^{n}{a}_{i}"],
      [`<mover><mi>x</mi><mo>¯</mo></mover><mo>≤</mo><mover><mi>v</mi><mo>→</mo></mover>`, "\\overline{x}\\le\\vec{v}"],
      [`<mi>sin</mi><mi>θ</mi><mi>x</mi>`, "\\sin\\theta x"],
      [`<mfenced><mi>a</mi><mi>b</mi></mfenced>`, "(a,b)"],
      [`<mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>0</mn></mtd></mtr><mtr><mtd><mn>0</mn></mtd><mtd><mn>1</mn></mtd></mtr></mtable>`, "\\begin{matrix}1 & 0 \\\\ 0 & 1\\end{matrix}"],
      [`<mroot><mi>x</mi><mn>3</mn></mroot><mtext>if $ &amp; </mtext>`, "\\sqrt[3]{x}\\text{if \\$ \\& }"],
    ];
    for (const [mathml, latex] of cases) {
      const text = md(`<p><math>${mathml}</math></p>`);
      expect(text).toBe(`$${latex}$`);
      renders(text);
    }
  });

  it("falls back to readable text and a warning for MathML it can't convert", async () => {
    expect(md(`<p>Let <math alttext="f(x)"><apply><ci>f</ci><ci>x</ci></apply></math> be smooth.</p>`)).toBe("Let f(x) be smooth.");
    expect(md(`<math display="block"><apply><ci>g</ci><ci>y</ci></apply></math>`)).toBe("g y");
    // Wrong arity is unsupported too, not invented.
    expect(md(`<p><math><msup><mi>a</mi></msup></math></p>`)).toBe("a");
    const book = await parseEpub(await zip(epubFiles({ "OEBPS/text/chapter 2.xhtml": xhtml(`<p>Let <math alttext="f(x)"><apply><ci>f</ci><ci>x</ci></apply></math> and <math><mi>y</mi></math>.</p>`) })));
    expect(book.chapters[1].blocks).toEqual([{ type: "markdown", text: "Let f(x) and $y$." }]);
    expect(book.warnings).toEqual(["1 equation couldn't be converted and is shown as plain text."]);
    expect((await parseEpub(await zip(epubFiles()))).warnings).toBeUndefined();
  });
});

describe("EPUB drawings (PS-029)", () => {
  const FIG = `<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 50" onload="alert(1)"><script>alert(2)</script><circle cx="5" cy="5" r="4"/></svg>`;
  const chapter = (body: string, extra: Record<string, string | Uint8Array> = {}) => epubFiles({ "OEBPS/text/chapter 2.xhtml": xhtml(body), ...extra });
  const resolver = (seen: { mime: string; path: string; text: string }[]) => async (b: Uint8Array, mime: string, path: string) => {
    seen.push({ mime, path, text: new TextDecoder().decode(b) });
    return "data:image/png;base64,AAAA";
  };

  it("converts an SVG file with its description, cleaned before conversion", async () => {
    const seen: { mime: string; path: string; text: string }[] = [];
    const book = await parseEpub(await zip(chapter(`<p>See:</p><img src="../images/fig.svg" alt="Phase diagram"/>`, { "OEBPS/images/fig.svg": FIG })), resolver(seen));
    const svg = seen.find((s) => s.mime === "image/svg+xml")!;
    expect(svg.path).toBe("OEBPS/images/fig.svg");
    expect(svg.text).toContain("<circle");
    expect(svg.text).not.toMatch(/script|onload|alert/);
    expect(book.chapters[2].blocks).toEqual([{ type: "markdown", text: "See:" }, { type: "image", src: "data:image/png;base64,AAAA", alt: "Phase diagram", width: 0.7 }]);
    expect(book.warnings).toBeUndefined();
  });

  it("keeps the description and warns when a drawing can't be converted", async () => {
    const book = await parseEpub(await zip(chapter(`<p>See:</p><img src="../images/fig.svg" alt="Phase diagram"/>`, { "OEBPS/images/fig.svg": FIG })));
    expect(book.chapters[1].blocks[1]).toEqual({ type: "markdown", text: "*Illustration: Phase diagram*" });
    expect(renderMarkdown("*Illustration: Phase diagram*")).toContain("<em>Illustration: Phase diagram</em>");
    expect(book.warnings).toEqual(["1 illustration couldn't be converted; its description is kept in place."]);
  });

  it("reads an inline drawing's title or label, and keeps a chapter that is only a drawing", async () => {
    const inline = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 10"><title>Supply and demand</title><desc>Two lines</desc><path d="M0 0L10 10"/><use xlink:href="#a"/><image xlink:href="https://evil.example/x.png"/></svg>`;
    const { pieces } = xhtmlPieces(xhtml(`<p>Text</p>${inline}`));
    expect(pieces[1]).toEqual({ svg: inline, alt: "Supply and demand" });
    expect(xhtmlPieces(xhtml(`<svg aria-label="Graph"><title>T</title><rect/></svg>`)).pieces).toEqual([{ svg: `<svg aria-label="Graph"><title>T</title><rect/></svg>`, alt: "Graph" }]);
    expect(xhtmlPieces(xhtml(`<svg><desc>Only a desc</desc><rect/></svg>`)).pieces[0]).toMatchObject({ alt: "Only a desc" });

    const seen: { mime: string; path: string; text: string }[] = [];
    const converted = await parseEpub(await zip(chapter(inline)), resolver(seen));
    expect(converted.chapters.map((c) => c.title)).toEqual(["The Great Gatsby", "Chapter I", "Chapter II"]);
    expect(converted.chapters[2].blocks).toEqual([{ type: "image", src: "data:image/png;base64,AAAA", alt: "Supply and demand", width: 0.7 }]);
    const sent = seen.find((s) => s.mime === "image/svg+xml")!;
    expect(sent.path).toBe("OEBPS/text/chapter 2.xhtml#svg-0");
    expect(sent.text).toContain(`xlink:href="#a"`);
    expect(sent.text).not.toContain("evil.example");

    const fallback = await parseEpub(await zip(chapter(inline)));
    expect(fallback.chapters.map((c) => c.title)).toEqual(["Chapter I", "Chapter II"]);
    expect(fallback.chapters[1].blocks).toEqual([{ type: "markdown", text: "*Illustration: Supply and demand*" }]);
  });

  it("keeps a picture in an <svg> frame as that picture", async () => {
    const seen: { mime: string; path: string; text: string }[] = [];
    const wrapper = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 600 800" aria-label="Cover"><image width="600" height="800" xlink:href="../images/eyes.png"/></svg>`;
    expect(xhtmlPieces(xhtml(wrapper)).pieces).toEqual([{ image: "../images/eyes.png", alt: "Cover" }]);
    const book = await parseEpub(await zip(chapter(wrapper)), resolver(seen));
    expect(book.chapters[2].blocks).toEqual([{ type: "image", src: "data:image/png;base64,AAAA", alt: "Cover", width: 0.7 }]);
    expect(seen.every((s) => s.mime === "image/png")).toBe(true);
  });

  it("strips what could run or reach out from an SVG", () => {
    const dirty = `<svg viewBox="0 0 1 1" xmlns:xlink="http://www.w3.org/1999/xlink"><!DOCTYPE x [<!ENTITY a "aaaa">]><style>@import url(https://x.example/a.css); .a{fill:url(#g);background:url(http://x.example/b.png)}</style><foreignObject><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject><a href="javascript:alert(1)"><rect onclick="alert(1)" fill="url(#g)"/></a><set attributeName="href" to="javascript:alert(1)"/><use href="other.svg#x"/><image href="data:image/png;base64,AAAA"/><scr<script>x</script>ipt>alert(1)</script></svg>`;
    const clean = sanitizeSvg(dirty);
    expect(clean).not.toMatch(/javascript|onclick|foreignObject|<set|ENTITY|@import|x\.example|other\.svg|<script/i);
    expect(clean).toContain(`fill="url(#g)"`);
    expect(clean).toContain("fill:url(#g)");
    expect(clean).toContain(`href="data:image/png;base64,AAAA"`);
    expect(clean.startsWith(`<svg xmlns="http://www.w3.org/2000/svg" viewBox`)).toBe(true);
    expect(sanitizeSvg(`<svg xmlns="http://www.w3.org/2000/svg"><use xlink:href="#a"/></svg>`)).toBe(`<svg xmlns:xlink="http://www.w3.org/1999/xlink" xmlns="http://www.w3.org/2000/svg"><use xlink:href="#a"/></svg>`);
  });
});
