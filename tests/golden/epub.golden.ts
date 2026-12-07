import { existsSync, readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { it } from "vitest";
import { bookSections, escapeMd, parseEpub, resolvePath, sanitizeSvg, xhtmlPieces } from "@/lib/epub";
import { mathFallback, mathmlToLatex } from "@/lib/mathml";
import { CORPUS, zipFolder } from "../helpers/corpus";
import { writeGolden } from "./write";
import { join } from "node:path";

// EPUB import (src/lib/epub.ts, zip.ts, mathml.ts), ported in ios/Packages/PadModel/Sources/PadModel/
// Epub.swift, Zip.swift and MathML.swift. Pictures resolve to a fingerprint of the bytes the
// resolver was given (so sanitised SVG bytes are compared too).

const fingerprint = (b: Uint8Array, mime: string) => {
  let s = 0;
  for (const x of b) s = (s * 31 + x) >>> 0;
  return `data:${mime};n=${b.length};h=${s}`;
};

/** zlib's output differs by CPU (arm64 Macs vs x64 CI), so an entry reuses the compressed bytes
 *  already committed in epub.json whenever they still inflate to the same text, and only new or
 *  changed entries are freshly deflated. The goldens then come out the same on every machine. */
const pinned = (() => {
  const pins = new Map<string, Buffer>();
  const committed = join(__dirname, "../../ios/Packages/PadModel/Tests/PadModelTests/Golden/epub.json");
  if (!existsSync(committed)) return pins;
  for (const c of JSON.parse(readFileSync(committed, "utf8")).cases as { input: { epub?: string } }[]) {
    if (!c.input.epub) continue;
    const b = Buffer.from(c.input.epub, "base64");
    for (let o = 0; b.length >= o + 30 && b.readUInt32LE(o) === 0x04034b50;) {
      const size = b.readUInt32LE(o + 18), data = o + 30 + b.readUInt16LE(o + 26) + b.readUInt16LE(o + 28);
      if (b.readUInt16LE(o + 8) === 8) {
        const packed = b.subarray(data, data + size);
        try { pins.set(inflateRawSync(packed).toString("latin1"), Buffer.from(packed)); } catch { /* not ours */ }
      }
      o = data + size;
    }
  }
  return pins;
})();
const deflate = (data: Uint8Array) => pinned.get(Buffer.from(data).toString("latin1")) ?? deflateRawSync(data);

/** A ZIP with every entry deflated (the corpus helper stores them). */
function deflatedZip(files: [string, string][]): Uint8Array {
  const local: number[] = [], central: number[] = [];
  const u16 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff);
  const u32 = (a: number[], v: number) => a.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  for (const [name, text] of files) {
    const data = new TextEncoder().encode(text), packed = deflate(data), nameBytes = new TextEncoder().encode(name), offset = local.length;
    u32(local, 0x04034b50); u16(local, 20); u16(local, 0); u16(local, 8); u16(local, 0); u16(local, 0);
    u32(local, 0); u32(local, packed.length); u32(local, data.length); u16(local, nameBytes.length); u16(local, 0);
    local.push(...nameBytes, ...packed);
    u32(central, 0x02014b50); u16(central, 20); u16(central, 20); u16(central, 0); u16(central, 8); u16(central, 0); u16(central, 0);
    u32(central, 0); u32(central, packed.length); u32(central, data.length); u16(central, nameBytes.length); u16(central, 0); u16(central, 0);
    u16(central, 0); u16(central, 0); u32(central, 0); u32(central, offset);
    central.push(...nameBytes);
  }
  const end: number[] = [];
  u32(end, 0x06054b50); u16(end, 0); u16(end, 0); u16(end, files.length); u16(end, files.length); u32(end, central.length); u32(end, local.length); u16(end, 0);
  return new Uint8Array([...local, ...central, ...end]);
}

const container = `<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;
const chapter = (body: string) => `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>x</title><style>p{}</style></head><body>${body}</body></html>`;
const long = Array.from({ length: 30 }, (_, i) => `<p>Paragraph ${i} with <em>emphasis</em>, <strong>bold</strong> and a [bracket] $5 cost_under*star, long enough to fill a part of a section: ${"lorem ipsum dolor sit amet ".repeat(8)}</p>`).join("");

const xhtmlCases = [
  "<h1>Title  <em>one</em></h1><p>  Leading   spaces\n and\tnewlines </p><p>1. Not a list</p><p># not heading</p><p>- dash</p><p>==</p>",
  "<blockquote><p>Quoted <i>text</i><br/>second line</p></blockquote><ul><li>one</li><li>two <b>bold </b>x</li></ul>",
  "<p>Inline <math><mi>x</mi><mo>=</mo><mfrac><mn>1</mn><msqrt><mi>y</mi></msqrt></mfrac></math> maths</p><math display=\"block\"><msubsup><mo>∑</mo><mi>i</mi><mi>n</mi></msubsup><msup><mi>α</mi><mn>2</mn></msup></math>",
  "<p>Unsupported <math alttext=\"a over b\"><mfoo/></math> and <math display=\"block\"><mi>x</mi><mlongdiv/></math></p>",
  "<p>Pic <img src=\"../img/a.png\" alt=\"An apple\"/> and remote <img src=\"https://x/y.png\"/></p><svg><image xlink:href=\"../img/b.jpg\"/></svg><svg aria-label=\"Graph\"><title>t</title><path d=\"M0 0\"/></svg>",
  "<div hidden=\"\"><p>hidden</p></div><p style=\"display: none\">gone</p><span epub:type=\"pagebreak\" title=\"12\"/><p>kept &amp; &#x2014; &#8212; &nbsp;x &bogus;</p><pre>  code\n   kept  </pre><hr/>",
  "<p><em>  </em><strong>*</strong> <cite>Book</cite><em>a<strong>b</strong>c</em></p><h3>Sub &lt;heading&gt;</h3><table><tr><td>a</td><td>b</td></tr></table>",
  "<p>Unclosed <em>emphasis <p>next</p><![CDATA[raw <text>]]> <!-- comment --> < lone</p>",
  "<math><semantics><mrow><mi>a</mi></mrow><annotation encoding=\"application/x-tex\">$\\frac{a}{b}$</annotation></semantics></math><math><mover><mi>x</mi><mo>^</mo></mover><munder><mo>lim</mo><mi>n</mi></munder><mfenced open=\"[\" separators=\";\"><mi>a</mi><mi>b</mi><mi>c</mi></mfenced><mtable><mtr><mtd><mn>1</mn></mtd><mtd><mn>2</mn></mtd></mtr></mtable><mi>sin</mi><mi>xy</mi><mtext> text_1 </mtext><menclose notation=\"box\"><mi>z</mi></menclose><mmultiscripts><mi>F</mi><mi>a</mi><none/><mprescripts/><mi>b</mi><mi>c</mi></mmultiscripts></math>",
];

const svgCases = [
  `<svg viewBox="0 0 10 10"><script>alert(1)</script><a href="http://x" onclick="x()"><rect width="1" height="1" style="fill:url(http://evil)"/></a><use xlink:href="#a"/><image href="data:image/png;base64,AA"/></svg>`,
  `<svg:svg><svg:foreignObject><p>x</p></svg:foreignObject><animate attributeName="x"/><style>@import "x.css"; a{b:url(#ok)}</style></svg:svg>`,
  `<!DOCTYPE svg [<!ENTITY x "y">]><svg xmlns="http://www.w3.org/2000/svg"><a href="javascript:alert(1)">z</a></svg>`,
];

it("writes epub goldens", async () => {
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
  const book = async (name: string, bytes: Uint8Array) => {
    try {
      const b = await parseEpub(bytes, async (x, mime) => fingerprint(x, mime));
      let sections: unknown;
      try { sections = bookSections(b); } catch (e) { sections = { error: (e as Error).message }; }
      cases.push({ name, input: { op: "book", epub: b64(bytes) }, output: { title: b.title, author: b.author ?? null, chapters: b.chapters, cover: b.cover ? { mime: b.cover.mime, n: b.cover.bytes.length } : null, warnings: b.warnings ?? [], diagnostics: b.diagnostics ?? [], sections } });
    } catch (e) {
      cases.push({ name, input: { op: "book", epub: b64(bytes) }, output: { error: (e as Error).message } });
    }
  };
  await book("corpus-clean", zipFolder(join(CORPUS, "epub-clean")));
  await book("corpus-degraded", zipFolder(join(CORPUS, "epub-degraded")));
  const opf = (spine: string, extra = "") => `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title> A  Deflated
 Book </dc:title><dc:creator>Ann Author</dc:creator><meta name="cover" content="cov"/></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="c1" href="text/c1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="text/c%202.xhtml" media-type="application/xhtml+xml"/><item id="c3" href="text/c3.xhtml" media-type="application/xhtml+xml"/><item id="cov" href="img/cover.png" media-type="image/png"/>${extra}</manifest><spine toc="ncx">${spine}</spine></package>`;
  const nav = `<html><body><nav epub:type="toc"><ol><li><a href="text/c1.xhtml#start">Chapter  One</a></li><li><a href="text/c%202.xhtml">Two</a></li></ol></nav></body></html>`;
  await book("deflated", deflatedZip([
    ["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["OPS/book.opf", opf(`<itemref idref="c1"/><itemref idref="c2"/><itemref idref="c3" linear="no"/><itemref idref="missing"/>`)],
    ["OPS/nav.xhtml", nav], ["OPS/text/c1.xhtml", chapter(`<h2>Start</h2>${long}<img src="../img/cover.png" alt="Cover"/><img src="../img/none.png" alt="gone"/>`)],
    ["OPS/text/c 2.xhtml", chapter(`<h2>Heading two</h2><p>Short.</p><svg><circle r="1"/></svg>`)], ["OPS/text/c3.xhtml", chapter("<p>Not linear</p>")],
    ["OPS/img/cover.png", "PNGDATA"],
  ]));
  await book("drm", deflatedZip([["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["META-INF/rights.xml", "<rights/>"]]));
  await book("obfuscated-fonts-ok", deflatedZip([["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["META-INF/encryption.xml", `<encryption><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/></enc:EncryptedData></encryption>`], ["OPS/book.opf", opf(`<itemref idref="c1"/>`)], ["OPS/text/c1.xhtml", chapter("<p>Hello</p>")]]));
  await book("no-chapters", deflatedZip([["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["OPS/book.opf", opf(`<itemref idref="c1"/>`)]]));
  await book("no-container", deflatedZip([["mimetype", "application/epub+zip"]]));
  const ncxOpf = `<package><metadata></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="a" href="a.html" media-type="text/html"/></manifest><spine toc="ncx"><itemref idref="a"/></spine></package>`;
  await book("ncx", deflatedZip([["mimetype", "application/epub+zip"], ["META-INF/container.xml", container], ["OPS/book.opf", ncxOpf], ["OPS/toc.ncx", `<ncx><navMap><navPoint><navLabel><text>From NCX</text></navLabel><content src="a.html"/></navPoint></navMap></ncx>`], ["OPS/a.html", "<html><body><p>Body</p></body></html>"]]));

  for (const [i, x] of xhtmlCases.entries()) {
    const r = xhtmlPieces(x);
    cases.push({ name: `pieces-${i}`, input: { op: "pieces", xhtml: x }, output: { pieces: r.pieces, heading: r.heading ?? null, mathFallbacks: r.mathFallbacks } });
  }
  for (const [i, s] of svgCases.entries()) cases.push({ name: `svg-${i}`, input: { op: "svg", svg: s }, output: sanitizeSvg(s) });
  for (const [base, href] of [["OPS/text/a.xhtml", "../img/b%20c.png#x"], ["a.opf", "/abs/x.html?q"], ["OPS/a.opf", "./t/../u.html"], ["x/y.opf", "%E0%A4%A"]]) cases.push({ name: `path-${base}-${href}`, input: { op: "path", base, href }, output: resolvePath(base, href) });
  cases.push({ name: "escape", input: { op: "escape", text: "a\\b`c*d_e[f]g<h>i$j~k|l{m}n" }, output: escapeMd("a\\b`c*d_e[f]g<h>i$j~k|l{m}n") });
  void mathmlToLatex; void mathFallback;
  writeGolden("epub", { source: "src/lib/epub.ts, src/lib/zip.ts, src/lib/mathml.ts" }, cases);
});
