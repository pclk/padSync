import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertSafeSvg, assetIdOf, buildAssetManifest, buildFigure, clampCropBox, compileAnnotationSvg, parseAnnotations, planRaster, rasterizeSvg, resolveAsset, xmlText,
} from "../bridge/visual-compiler";

// Figures from the course's documents (bridge/visual-compiler.ts): manifest-only assets, bounded
// crops, and a declarative annotation compiler whose SVG can't carry script.

const PNG_1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

function course() {
  const root = mkdtempSync(join(tmpdir(), "padsync-course-"));
  mkdirSync(join(root, "Lectures"));
  writeFileSync(join(root, "Lectures", "week1.pdf"), "%PDF-1.4 fake");
  writeFileSync(join(root, "notes.txt"), "not a pdf");
  mkdirSync(join(root, ".hidden"));
  writeFileSync(join(root, ".hidden", "secret.pdf"), "%PDF");
  const outside = mkdtempSync(join(tmpdir(), "padsync-outside-"));
  writeFileSync(join(outside, "private.pdf"), "%PDF private");
  symlinkSync(join(outside, "private.pdf"), join(root, "Lectures", "link.pdf"));
  return { root, outside };
}

describe("assets", () => {
  it("lists only the course folder's own PDFs, by id", async () => {
    const { root } = course();
    const m = await buildAssetManifest(root);
    expect(Object.values(m.assets)).toEqual(["Lectures/week1.pdf"]);
    expect(await resolveAsset(m, assetIdOf("Lectures/week1.pdf"))).toMatch(/Lectures\/week1\.pdf$/);
  });

  it("refuses unknown ids, traversal, absolute paths and symlinks out of the folder", async () => {
    const { root, outside } = course();
    const m = await buildAssetManifest(root);
    await expect(resolveAsset(m, "../../etc/passwd")).rejects.toThrow(/No asset/);
    await expect(resolveAsset(m, "0123456789abcdef")).rejects.toThrow(/No asset/);
    await expect(resolveAsset(m, undefined)).rejects.toThrow(/No asset/);
    // A manifest tampered to point out of the folder is still refused.
    const bad = { root, assets: { aaaaaaaaaaaaaaaa: "../" + outside.split("/").pop() + "/private.pdf", bbbbbbbbbbbbbbbb: join(outside, "private.pdf"), cccccccccccccccc: "Lectures/link.pdf", dddddddddddddddd: "notes.txt" } };
    await expect(resolveAsset(bad, "aaaaaaaaaaaaaaaa")).rejects.toThrow(/isn't allowed/);
    await expect(resolveAsset(bad, "bbbbbbbbbbbbbbbb")).rejects.toThrow(/isn't allowed/);
    await expect(resolveAsset(bad, "cccccccccccccccc")).rejects.toThrow(/isn't a file|isn't allowed/);
    await expect(resolveAsset(bad, "dddddddddddddddd")).rejects.toThrow(/isn't allowed/);
  });
});

describe("crops", () => {
  it("clamps boxes to the page and rejects nonsense", () => {
    expect(clampCropBox({ x: -0.5, y: 0.9, w: 3, h: 3 })).toEqual({ x: 0, y: 0.9, w: 1, h: expect.closeTo(0.1, 9) });
    expect(() => clampCropBox({ x: 0.5, y: 0.5, w: 0, h: 0.2 })).toThrow(/empty/);
    expect(() => clampCropBox({ x: Number.NaN, y: 0, w: 1, h: 1 })).toThrow(/numbers/);
    expect(() => clampCropBox({ x: "0", y: 0, w: 1, h: 1 })).toThrow(/numbers/);
    expect(() => clampCropBox(null)).toThrow();
  });

  it("keeps renders within 300 dpi, 2048 px and the pixel budget", () => {
    const whole = { x: 0, y: 0, w: 1, h: 1 };
    const r = planRaster(595, 842, whole, 300, 2048);
    expect(Math.max(r.width, r.height)).toBeLessThanOrEqual(2048);
    expect(planRaster(595, 842, whole, 10_000, 99_999).height).toBeLessThanOrEqual(2048);
    expect(planRaster(595, 842, { x: 0, y: 0, w: 0.1, h: 0.1 }, 300).width).toBe(Math.ceil(59.5 * (300 / 72)));
    expect(() => planRaster(Number.POSITIVE_INFINITY, 842, whole)).toThrow();
    expect(() => planRaster(0, 842, whole)).toThrow();
  });
});

describe("the annotation compiler", () => {
  it("escapes hostile label text: no script, foreignObject, handler or animation gets through", () => {
    const evil = [
      "<script>alert(1)</script>", '"><foreignObject><body onload="x()"/></foreignObject>', "<animate attributeName='href' to='javascript:x'/>",
      "<set attributeName='onload'/>", "<use href='#x'/>", "onload=alert(1)", "]]><!ENTITY x>",
    ];
    const annotations = parseAnnotations([
      ...evil.map((t, i) => ({ kind: "callout", point: [0.1 * i, 0.5], text: t, color: "red" })),
      { kind: "box", rect: [0.1, 0.1, 0.3, 0.2], color: "blue", label: evil[1] },
      { kind: "arrow", from: [0.9, 0.9], to: [0.5, 0.5], color: "green", label: evil[0] },
    ]);
    const svg = compileAnnotationSvg({ width: 400, height: 300, href: "a".repeat(64) + ".png", annotations });
    expect(() => assertSafeSvg(svg)).not.toThrow();
    const tags = [...svg.matchAll(/<\s*\/?\s*([A-Za-z][\w:-]*)/g)].map((m) => m[1]);
    expect(new Set(tags)).toEqual(new Set(["svg", "defs", "marker", "polygon", "g", "image", "path", "text", "rect", "line"]));
    expect(svg).not.toMatch(/<script|<foreignObject|<animate|<set|<use|<!ENTITY/i);
    // No attribute anywhere is an event handler (the escaped text may say "onload=", as text).
    for (const tag of svg.match(/<[^>]*>/g)!) expect(tag).not.toMatch(/\son[a-z]+\s*=/i);
    expect(svg).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(xmlText("a\u0000b<&>")).toBe("ab&lt;&amp;&gt;");
  });

  it("accepts only typed primitives, never raw SVG", () => {
    expect(() => parseAnnotations([{ kind: "svg", markup: "<svg onload=x>" }])).toThrow(/kind must be/);
    expect(() => parseAnnotations([{ kind: "arrow", from: [0, 0], to: [1, 1], color: "url(javascript:x)" }])).toThrow(/colour/);
    expect(() => parseAnnotations([{ kind: "box", rect: [0, 0, 1], color: "red" }])).toThrow(/rect/);
    expect(() => parseAnnotations(Array.from({ length: 30 }, () => ({ kind: "highlight", rect: [0, 0, 1, 1], color: "yellow" })))).toThrow(/At most/);
    expect(() => compileAnnotationSvg({ width: 10, height: 10, href: "javascript:alert(1)", annotations: [] })).toThrow(/image reference/);
    expect(() => compileAnnotationSvg({ width: 10, height: 10, href: "https://evil.example/x.png", annotations: [] })).toThrow(/image reference/);
    expect(() => compileAnnotationSvg({ width: 99_999, height: 10, href: "a".repeat(64) + ".png", annotations: [] })).toThrow(/size/);
    expect(() => assertSafeSvg('<svg><script>x</script></svg>')).toThrow(/script/);
    expect(() => assertSafeSvg('<svg><g onclick="x"/></svg>')).toThrow(/unsafe/);
    expect(() => assertSafeSvg('<svg><image href="javascript:x"/></svg>')).toThrow(/unsafe/);
    expect(() => assertSafeSvg('<!DOCTYPE svg><svg/>')).toThrow(/unsafe/);
  });
});

describe("rendering", () => {
  it.runIf(process.platform === "darwin")("keeps row labels and math symbols distinct in diagram reviews", async () => {
    // The last character is unassigned and renders as the missing-glyph box.
    const glyphs = ["₁", "₂", "ⱼ", "⋯", "∗", "\u0378"];
    const previews = await Promise.all(glyphs.map(async glyph => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><text x="4" y="26" font-family="Arial, sans-serif" font-size="20">${glyph}</text></svg>`;
      return Buffer.from((await rasterizeSvg(svg))!.png).toString("base64");
    }));
    expect(new Set(previews).size).toBe(glyphs.length);
  });

  it("compiles a crop with an arrow, a box and a callout, and rasterises it to a PNG", async () => {
    const annotations = parseAnnotations([
      { kind: "arrow", from: [0.8, 0.8], to: [0.4, 0.4], color: "red", label: "this term" },
      { kind: "box", rect: [0.1, 0.1, 0.3, 0.2], color: "blue", label: "eigenvector" },
      { kind: "callout", point: [0.6, 0.3], text: "λ = 2", color: "accent" },
      { kind: "highlight", rect: [0.2, 0.6, 0.5, 0.1], color: "yellow" },
    ]);
    const svg = compileAnnotationSvg({ width: 320, height: 200, href: `data:image/png;base64,${PNG_1x1.toString("base64")}`, annotations });
    const r = await rasterizeSvg(svg);
    expect(r).not.toBeNull();
    expect([r!.width, r!.height]).toEqual([320, 200]);
    expect(Buffer.from(r!.png.subarray(1, 4)).toString()).toBe("PNG");
    expect(r!.png.length).toBeGreaterThan(500);
  });

  it("builds a figure end to end: crop (stubbed extract), composite, visual-annotation.json, the chat payload", async () => {
    const { root } = course();
    const m = await buildAssetManifest(root);
    const outDir = join(mkdtempSync(join(tmpdir(), "padsync-out-")), "visual");
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      writeFileSync(args[args.length - 1], PNG_1x1);
      return JSON.stringify({ width: 1, height: 1, pageWidth: 595, pageHeight: 842 });
    };
    const f = await buildFigure({ manifest: m, assetId: assetIdOf("Lectures/week1.pdf"), page: 2, cropBox: { x: 0.1, y: 0.2, w: 0.5, h: 0.3 }, title: "Figure 3 <b>", annotations: [{ kind: "box", rect: [0, 0, 1, 1], color: "red" }], anchorCite: "c1", outDir, run });
    expect(calls[0].slice(0, 9)).toEqual(["crop", expect.stringMatching(/week1\.pdf$/), "2", "0.1", "0.2", "0.5", "0.3", "300", "2048"]);
    expect(f.payload).toMatchObject({ title: "Figure 3 <b>", cite: "c1", image: `visual/${f.pngSha256}.png`, source: { page: 2 } });
    const saved = JSON.parse(readFileSync(join(outDir, "visual-annotation.json"), "utf8"));
    expect(saved.annotations).toHaveLength(1);
    expect(() => assertSafeSvg(readFileSync(f.svgPath, "utf8"))).not.toThrow();
    await expect(buildFigure({ manifest: m, assetId: "../x", page: 1, cropBox: { x: 0, y: 0, w: 1, h: 1 }, title: "x", annotations: [], outDir, run })).rejects.toThrow(/No asset/);
    await expect(buildFigure({ manifest: m, assetId: assetIdOf("Lectures/week1.pdf"), page: 0, cropBox: { x: 0, y: 0, w: 1, h: 1 }, title: "x", annotations: [], outDir, run })).rejects.toThrow(/page/);
  });

  // The real thing, when this Mac has uv (pypdfium2 renders the PDF's vectors).
  const hasUv = spawnSync("uv", ["--version"]).status === 0 && !process.env.CI;
  it.skipIf(!hasUv)("crops a real PDF page with extract.py", async () => {
    const { runExtract } = await import("../bridge/pipeline");
    const dir = mkdtempSync(join(tmpdir(), "padsync-realpdf-"));
    const pdf = "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R>>endobj\n4 0 obj<</Length 35>>stream\n0 0 1 rg 20 20 160 60 re f\nendstream endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n";
    mkdirSync(join(dir, "c"));
    writeFileSync(join(dir, "c", "slide.pdf"), pdf);
    const m = await buildAssetManifest(join(dir, "c"));
    const f = await buildFigure({ manifest: m, assetId: assetIdOf("slide.pdf"), page: 1, cropBox: { x: 0, y: 0, w: 1, h: 1 }, title: "t", annotations: [{ kind: "arrow", from: [0.1, 0.1], to: [0.5, 0.5], color: "red" }], outDir: join(dir, "out"), run: (a) => runExtract(a, "uv") });
    expect(f.width).toBe(Math.ceil(200 * (300 / 72)));
    expect(readFileSync(f.pngPath).subarray(1, 4).toString()).toBe("PNG");
  }, 120_000);
});
