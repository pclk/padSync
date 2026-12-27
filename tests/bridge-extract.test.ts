import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OFFICE_BATCH, PY_PACKAGES, extractPages, renderPdfPages, renderFigure, extractOfficeBatch, runPipeline, type AgentTask, type BatchExtracted, type PipelineRequest } from "../bridge/pipeline.ts";

// bridge/extract.py on real Office files: slides in the order the deck shows them (PS-037), and many
// files read by one process (PS-100). Text needs only Python's standard library; figures need Pillow
// (through uv, when this machine has it).

const EXTRACT = join(__dirname, "../bridge/extract.py");
const hasUv = spawnSync("uv", ["--version"]).status === 0;

// Builds the fixtures with Python's zipfile: a deck whose slide files were made in another order
// than it shows them, with a slide it no longer shows, each shown slide with its own picture.
const BUILD = String.raw`
import struct, sys, zipfile, zlib
def png(w, h, rgb):
    raw = b"".join(b"\x00" + bytes(rgb) * w for _ in range(h))
    chunk = lambda t, d: struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(raw, 0)) + chunk(b"IEND", b"")
open(sys.argv[1] + "/sample.png", "wb").write(png(120, 60, (0, 120, 240)))
P = 'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"'
REL = 'xmlns="http://schemas.openxmlformats.org/package/2006/relationships"'
slide = lambda text: f'<p:sld {P}><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>{text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>'
pic = lambda target: f'<Relationships {REL}><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="{target}"/></Relationships>'
out = sys.argv[1]
with zipfile.ZipFile(f"{out}/deck.pptx", "w") as z:
    z.writestr("ppt/presentation.xml", f'<p:presentation {P}><p:sldIdLst><p:sldId id="256" r:id="rId7"/><p:sldId id="257" r:id="rId3"/></p:sldIdLst></p:presentation>')
    z.writestr("ppt/_rels/presentation.xml.rels", f'<Relationships {REL}><Relationship Id="rId3" Type="slide" Target="slides/slide1.xml"/><Relationship Id="rId7" Type="slide" Target="/ppt/slides/slide2.xml"/><Relationship Id="rId9" Type="slide" Target="slides/slide3.xml"/></Relationships>')
    z.writestr("ppt/slides/slide1.xml", slide("Made first, shown second"))
    z.writestr("ppt/slides/slide2.xml", slide("Made second, shown first"))
    z.writestr("ppt/slides/slide3.xml", slide("Orphaned slide"))
    z.writestr("ppt/slides/_rels/slide1.xml.rels", pic("../media/pic1.png"))
    z.writestr("ppt/slides/_rels/slide2.xml.rels", pic("../media/pic2.png"))
    z.writestr("ppt/slides/_rels/slide3.xml.rels", pic("../media/pic1.png"))
    z.writestr("ppt/media/pic1.png", png(100, 50, (200, 0, 0)))
    z.writestr("ppt/media/pic2.png", png(60, 120, (0, 0, 200)))
with zipfile.ZipFile(f"{out}/old.pptx", "w") as z:
    for n in (10, 2, 1):
        z.writestr(f"ppt/slides/slide{n}.xml", slide(f"Slide file {n}"))
with zipfile.ZipFile(f"{out}/notes.docx", "w") as z:
    z.writestr("word/document.xml", '<w:document xmlns:w="w"><w:body><w:p><w:r><w:t>Week 5 &amp; relations</w:t></w:r></w:p><w:p><w:r><w:t>Second paragraph</w:t></w:r></w:p></w:body></w:document>')
open(f"{out}/broken.pptx", "wb").write(b"not a zip")
`;

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "padsync-extract-"));
  execFileSync("python3", ["-c", BUILD, dir]);
});
afterAll(() => rm(dir, { recursive: true, force: true }));

const py = (...args: string[]) => JSON.parse(execFileSync("python3", [EXTRACT, ...args], { encoding: "utf8" }));

describe("PowerPoint slides in the deck's order (PS-037)", () => {
  it("reads the slides the deck shows, in its order, with each one's own pictures", () => {
    const out = py(join(dir, "deck.pptx"));
    expect(out.pages.map((p: string) => p.trim())).toEqual(["Made second, shown first", "Made first, shown second"]);
    expect(out.figures).toEqual([1, 1]);
  });

  it("falls back to the slide files' numbers in a deck without presentation.xml", () => {
    expect(py(join(dir, "old.pptx")).pages.map((p: string) => p.trim())).toEqual(["Slide file 1", "Slide file 2", "Slide file 10"]);
  });

  it.skipIf(!hasUv)("crops each slide's own picture, and refuses a slide past the end", () => {
    const base = ["run", "--no-project", "--quiet", "--python", "3.12", ...PY_PACKAGES.filter((p) => p.startsWith("pillow")).flatMap((p) => ["--with", p]), "python", EXTRACT];
    const uv = (...args: string[]) => {
      const r = spawnSync("uv", ["run", "--offline", ...base.slice(1), ...args], { encoding: "utf8" });
      if (r.status !== 0 && /offline|cache|No solution found|not found in/i.test(r.stderr)) {
        return spawnSync("uv", [...base, ...args], { encoding: "utf8" });
      }
      return r;
    };
    const first = uv("figure", join(dir, "deck.pptx"), "1", join(dir, "1.jpg"));
    expect(first.status, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ width: 60, height: 120 });
    expect(JSON.parse(uv("figure", join(dir, "deck.pptx"), "2", join(dir, "2.jpg")).stdout)).toMatchObject({ width: 100, height: 50 });
    const past = uv("figure", join(dir, "deck.pptx"), "3", join(dir, "3.jpg"));
    expect(past.status).not.toBe(0);
    expect(past.stderr).toContain("slide 3 out of range");
  }, 120_000);
});

describe("Office files read together (PS-100)", () => {
  it("reads several files in one process, the same as one at a time, and isolates a broken one", () => {
    const files = ["deck.pptx", "notes.docx", "broken.pptx", "old.pptx"].map((f) => join(dir, f));
    const batch = py("batch-office", ...files) as { path: string; ok: boolean; pages?: string[]; figures?: number[]; error?: string }[];
    expect(batch.map((r) => [r.path, r.ok])).toEqual(files.map((f) => [f, !f.endsWith("broken.pptx")]));
    for (const r of batch.filter((r) => r.ok)) {
      const { pages, figures } = py(r.path);
      expect({ pages: r.pages, figures: r.figures }).toEqual({ pages, figures });
    }
    expect(batch[1].pages?.[0]).toContain("Week 5 & relations\nSecond paragraph");
    expect(batch[2].error).toMatch(/BadZipFile/);
  });

  it("is cancelled with its signal", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(extractOfficeBatch([join(dir, "deck.pptx")], "uv", abort.signal)).rejects.toThrow("cancelled");
  });

  it("reads a course's uncached decks in one batch, and a file the batch couldn't read on its own", async () => {
    const root = await mkdtemp(join(tmpdir(), "padsync-batch-"));
    try {
      const course = join(root, "CS1231S");
      await mkdir(course, { recursive: true });
      const files: Record<string, string> = { "Admin/schedule.txt": "CS1231S schedule", "L1.pptx": "deck one", "L2.pptx": "deck two", "Notes.docx": "notes", "Bad.pptx": "bad" };
      const sources: PipelineRequest["sources"] = [];
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(course, path, ".."), { recursive: true });
        await writeFile(join(course, path), text);
        sources.push({ id: path, path, name: path, fingerprint: createHash("sha256").update(text).digest("hex"), class: path.startsWith("Admin") ? "admin" : "readable", state: "new", modifiedAt: 1 });
      }
      const batches: string[][] = [];
      const single: string[] = [];
      const extractBatch = async (list: string[]) => {
        batches.push(list.map((f) => f.slice(course.length + 1)));
        return new Map<string, BatchExtracted>(list.map((f) => [f, f.endsWith("Bad.pptx") ? { ok: false, error: "couldn't read the file: BadZipFile" } : { ok: true, data: { pages: [`batch: ${f.slice(course.length + 1)}`], figures: [0] } }]));
      };
      const extract = async (file: string) => {
        single.push(file.slice(course.length + 1));
        if (file.endsWith("Bad.pptx")) throw new Error("couldn't read the file: BadZipFile");
        return [await readFile(file, "utf8")];
      };
      const seen: Record<string, string> = {};
      const agent: AgentTask = async ({ files: given }) => {
        Object.assign(seen, given);
        return { concepts: [{ id: "C1", label: "Sets" }], weeks: [] };
      };
      const r = await runPipeline({ version: 1, course: "CS1231S", step: "concepts", concepts: [], weeks: [], sources }, { root, agent, extract, extractBatch, progress: () => {} });
      expect(batches).toEqual([["L1.pptx", "L2.pptx", "Notes.docx", "Bad.pptx"]]);
      expect(single).toEqual(["Admin/schedule.txt", "Bad.pptx"]);
      expect(seen["outline.txt"]).toContain("batch: L1.pptx");
      expect(r.warnings).toEqual(["Bad.pptx: couldn't read the file: BadZipFile"]);
      // Cached now: a second run reads no deck again.
      batches.length = 0;
      await runPipeline({ version: 1, course: "CS1231S", step: "concepts", concepts: [], weeks: [], sources }, { root, agent, extract, extractBatch, progress: () => {} });
      expect(batches).toEqual([["Bad.pptx"]]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("splits a long list into bounded batches, one process each", async () => {
    // A stand-in for uv: logs each run and answers for the files after "batch-office".
    const log = join(dir, "runs.log");
    const fake = join(dir, "fake-uv.sh");
    await writeFile(fake, `#!/bin/sh\necho run >> "${log}"\nwhile [ "$1" != "batch-office" ]; do shift; done; shift\nprintf '['; sep=''; for f in "$@"; do printf '%s{"path":"%s","ok":true,"pages":["  text  of  %s "]}' "$sep" "$f" "$f"; sep=','; done; printf ']'\n`, { mode: 0o755 });
    const files = Array.from({ length: OFFICE_BATCH * 2 + 3 }, (_, i) => `/c/deck${i}.pptx`);
    const got = await extractOfficeBatch([...files, "/c/notes.pdf"], fake);
    expect((await readFile(log, "utf8")).trim().split("\n")).toHaveLength(3);
    const first = got.get("/c/deck0.pptx");
    expect(first?.ok && first.data.pages[0]).toContain("/c/deck0.pptx");
    expect([...got.values()].filter((r) => r.ok)).toHaveLength(files.length);
    expect(got.get("/c/notes.pdf")).toMatchObject({ ok: false });
  });
});

it.skipIf(!hasUv)("ingests a standalone image and renders a single JPEG for the model and the study page", async () => {
  const path = join(dir, "sample.png");
  const jpg = join(dir, "standalone.jpg");
  const extracted = await extractPages(path);
  const images = await renderPdfPages(path, [1]);
  expect(extracted.pages).toHaveLength(1);
  expect(extracted.figures).toEqual([1]);
  expect([...images["page-1.jpg"].slice(0, 2)]).toEqual([255, 216]);
  await renderFigure(path, 1, jpg);
  expect((await extractPages(jpg)).pages).toHaveLength(1);
  await expect(renderPdfPages(path, [2])).rejects.toThrow("only one page");
}, 120_000);

// A textbook part that runs over a page break is cropped to the page's edge (bridge/textbook.ts partBoxes).
it.skipIf(!hasUv)("trims the blank over and under a clip but not its width, a scan's specks being no print", () => {
  const got = python([
    "from extract import trim_blank_rows",
    "im = Image.new('RGB', (400, 800), 'white')",
    "im.paste((0, 0, 0), (200, 304, 230, 306))", // a minus sign on its own
    "im.paste((0, 0, 0), (100, 340, 180, 360))",
    "im.paste((120, 120, 120), (50, 700, 52, 702))", // a speck
    "print(trim_blank_rows(im).size, trim_blank_rows(Image.new('RGB', (40, 80), 'white')).size)",
  ]);
  expect(got).toBe("(400, 88) (40, 80)");
}, 120_000);

it.skipIf(!hasUv)("whites out a neighbour's sliver at a clip's edge, and names each part's pictures on its sheet", () => {
  const got = python([
    "import json, tempfile, os",
    "from extract import without_slivers, sheets",
    "im = Image.new('RGB', (400, 300), 'white')",
    "im.paste((0, 0, 0), (100, 0, 200, 4))", // the last pixels of the line above
    "im.paste((0, 0, 0), (100, 40, 300, 60))",
    "im.paste((0, 0, 0), (50, 200, 54, 300))", // a bracket that runs on past the edge
    "out = without_slivers(im, 12)",
    "print(out.getpixel((150, 1)), out.getpixel((150, 50)), out.getpixel((52, 299)))",
    "d = tempfile.mkdtemp(); im.save(os.path.join(d, 'a'), 'PNG'); plan = os.path.join(d, 'plan.json')",
    "open(plan, 'w').write(json.dumps([{'label': 'p1', 'pictures': [{'label': n, 'file': os.path.join(d, 'a')} for n in ['1', '2', 'A1']]}]))",
    "sheets(d, plan)",
    "print(Image.open(os.path.join(d, '0.jpg')).size)",
  ]);
  expect(got).toBe("(255, 255, 255) (0, 0, 0) (0, 0, 0)\n(1840, 1452)");
}, 120_000);

// Exercise 13(c) on p. 222 of Anton & Busby: the scan's text ends the matrix above its last row.
it.skipIf(!hasUv)("lets the rest of a matrix into a clip whose edge would slice it, but not a neighbour", () => {
  const got = python([
    "from extract import clear_of_ink",
    "im = Image.new('RGB', (600, 2000), 'white')",
    "im.paste((0, 0, 0), (100, 400, 104, 520))", // its bracket, 400–519
    "im.paste((0, 0, 0), (100, 530, 500, 550))", // the next line, 530–549
    "clip = lambda top, bottom: clear_of_ink(im, top, bottom, 0, 600)",
    "print(clip(380, 505), clip(415, 525), clip(380, 460), clip(545, 600), clip(380, 535))",
  ]);
  // Its last row, its first one, too far to be a slip, and a neighbour's sliver left as they are.
  expect(got).toBe("(380, 520) (400, 525) (380, 460) (545, 600) (380, 535)");
}, 120_000);

// The cube and the axes beside it on p. 21 of Anton & Busby, under the text of an example.
it.skipIf(!hasUv)("finds a page's drawings with their labels, and shows a clip's own one whole without its neighbours", () => {
  const got = python([
    "from PIL import ImageDraw",
    "from extract import drawings_in, with_drawings",
    "page = Image.new('RGB', (1200, 1600), 'white'); g = ImageDraw.Draw(page)",
    "g.rectangle((300, 800, 500, 1000), outline='black', width=4); g.line((300, 1000, 500, 800), fill='black', width=4)", // a drawing
    "g.rectangle((516, 890, 530, 910), fill='black')", // a label the scan's text doesn't have
    "g.rectangle((700, 820, 1100, 840), fill='black')", // a sentence beside it
    "g.rectangle((100, 300, 110, 420), fill='black')", // a bracket
    "lines = [{'t': 'A sentence beside the drawing', 'x0': 700/1200, 'y0': 820/1600, 'x1': 1100/1200, 'y1': 840/1600}, {'t': 'Side', 'x0': 240/1200, 'y0': 890/1600, 'x1': 290/1200, 'y1': 910/1600}]",
    "found = drawings_in(page, lines); d = found[0]",
    "at = [round(d['x0']*1200), round(d['y0']*1600), round(d['x1']*1200), round(d['y1']*1600)]",
    "print(len(found), [abs(a - b) <= 4 for a, b in zip(at, (240, 800, 530, 1002))])",
    "clip = with_drawings(page, (0, 700, 1200, 810), [(240, 800, 530, 1002)])",
    // Its foot is there, 192 rows under the clip; the sentence level with it isn't.
    "print(clip.size, clip.getpixel((400, 299)) == (0, 0, 0), clip.getpixel((900, 130)))",
    "print(with_drawings(page, (0, 100, 1200, 200), [(240, 800, 530, 1002)]).height)",
  ]);
  expect(got.split("\n")).toEqual(["1 [True, True, True, True]", "(1200, 302) True (255, 255, 255)", "315"]);
}, 120_000);

// Slides 7 and 10 of CS2030S L03: each word of the code is printed on its own, with no space between, and
// pypdf reads "booleancontains(int[]arr,intx){" with every line at the margin.
const CODE_PDF = String.raw`
import re, sys
def pdf(path, pages):
    n = len(pages)
    objs = ["<</Type/Catalog/Pages 2 0 R>>", f"<</Type/Pages/Kids[{' '.join(f'{5 + 2 * i} 0 R' for i in range(n))}]/Count {n}>>",
            "<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>",
            f"<</Type/Font/Subtype/TrueType/BaseFont/AAAAAI+mononoki-Regular/Encoding/MacRomanEncoding/FirstChar 32/LastChar 126/Widths[{' '.join(['562'] * 95)}]>>"]
    for i, body in enumerate(pages):
        objs += [f"<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Resources<</Font<</F1 3 0 R/F2 4 0 R>>>>/Contents {6 + 2 * i} 0 R>>", f"<</Length {len(body)}>>stream\n{body}\nendstream"]
    out, at = "%PDF-1.4\n", []
    for i, o in enumerate(objs):
        at.append(len(out)); out += f"{i + 1} 0 obj{o}endobj\n"
    end = len(out)
    out += f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n" + "".join(f"{a:010d} 00000 n \n" for a in at)
    open(path, "wb").write((out + f"trailer<</Size {len(objs) + 1}/Root 1 0 R>>\nstartxref\n{end}\n%%EOF").encode("latin1"))
quoted = lambda s: re.sub(r"([()\\])", r"\\\1", s)
prose = lambda x, y, s: f"BT /F1 12 Tf 1 0 0 1 {x} {y} Tm ({quoted(s)})Tj ET\n"
code = lambda x, y, s: "".join(f"q 12 0 0 12 {x + m.start() * 6.744:.3f} {y} cm BT 1 0 0 1 0 0 Tm /F2 1 Tf ({quoted(m.group())})Tj ET Q\n" for m in re.finditer(r"\S+", s))
program = ["boolean contains(int[] arr, int x) {", "    for (int a : arr) {", "        if (a == x)", "            return true;", "    }", "", "    return false;", "}"]
lines = lambda x, y, rows: "".join(code(x, y - 15 * i, r) for i, r in enumerate(rows))
pdf(sys.argv[1], [
    prose(72, 720, "A loop looks at each element in turn:") + lines(90, 690, program) + prose(72, 540, "It stops at the first match."),
    prose(72, 720, "Call") + code(100, 720, "new Point(1, 2)") + prose(210, 720, "to make one.") + lines(60, 690, ["1", "2"]) + lines(90, 690, ["int x = 1;", "int y = x  +  2;"]),
    prose(72, 720, "Without a program,") + prose(72, 700, "nothing is code."),
])
`;
it.skipIf(!hasUv)("reads a PDF's code with the spaces, indents and line breaks it prints, and says which lines are code", async () => {
  const path = join(dir, "code.pdf");
  execFileSync("python3", ["-c", CODE_PDF, path]);
  const { pages, code } = await extractPages(path);
  const program = "boolean contains(int[] arr, int x) {\n    for (int a : arr) {\n        if (a == x)\n            return true;\n    }\n    return false;\n}";
  expect(pages[0]).toBe(`A loop looks at each element in turn:\n${program}\nIt stops at the first match.`);
  // Code inside a sentence gets its spaces too. The numbers down the side of a program aren't part of it.
  expect(pages[1]).toBe("Call new Point(1, 2) to make one.\n1\n2\nint x = 1;\nint y = x  +  2;");
  expect(pages[2]).toBe("Without a program,\nnothing is code.");
  expect(code).toEqual([[[1, 7]], [[3, 4]], []]);
}, 120_000);

function python(lines: string[]) {
  const code = ["import sys; sys.path.insert(0, sys.argv[1])", "from PIL import Image", ...lines].join("\n");
  const r = spawnSync("uv", ["run", "--no-project", "--quiet", "--python", "3.12", "--with", PY_PACKAGES.find((p) => p.startsWith("pillow"))!, "python", "-B", "-c", code, join(__dirname, "../bridge")], { encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}
