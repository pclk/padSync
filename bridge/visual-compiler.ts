// Figures from the course's own documents, annotated (docs/developer/09-chat-and-voice.md, "Figures
// and callouts"). The AI never writes SVG and never names a file: it names an asset from the course's
// manifest, a box on a page, and typed annotation primitives; this file resolves, crops, compiles and
// rasterises them under fixed limits.
//
// - Assets: only PDFs listed in the active course folder's manifest (`buildAssetManifest`), by id. A
//   path that leaves the folder (`..`, absolute, a symlink pointing out) is refused.
// - Crops: rendered from the PDF's vectors by bridge/extract.py (pypdfium2, already the pipeline's)
//   at up to 300 dpi and 2048 px on the longer side, the pixel count checked before rendering; each
//   PNG is stored under its SHA-256, so the same crop is one file.
// - Annotations: arrows, boxes, highlights and callouts in page fractions, compiled to a static SVG
//   of allowlisted elements only (svg, g, image, path, rect, line, polygon, text, defs, marker), all
//   text XML-escaped. No script, foreignObject, use, animate, set or event handler can come out.
// - The composite is rasterised (@resvg/resvg-js, loaded when first needed) to a PNG the model looks
//   at once to check its arrows and labels landed where it meant.
//
// Erasable TypeScript only (see lib.ts).

import { createHash } from "node:crypto";
import { accessSync, constants as fsConstants } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type AnnotationColor = "accent" | "red" | "blue" | "green";
export type AnnotationPrimitive =
  | { kind: "arrow"; from: [number, number]; to: [number, number]; color: AnnotationColor; label?: string }
  | { kind: "box"; rect: [number, number, number, number]; color: AnnotationColor; label?: string }
  | { kind: "highlight"; rect: [number, number, number, number]; color: "yellow" | "blue" | "green" }
  | { kind: "callout"; point: [number, number]; text: string; color: "accent" | "red" | "blue" };

export interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const MAX_DPI = 300;
export const MAX_LONG_SIDE = 2048;
export const MAX_PIXELS = MAX_LONG_SIDE * MAX_LONG_SIDE;
export const MAX_ANNOTATIONS = 24;
export const MAX_LABEL = 140;
const MAX_ASSETS = 2000;

// ── Assets ──────────────────────────────────────────────────────────────────────────────────

export interface AssetManifest {
  /** The course folder. */
  root: string;
  /** Asset id → path relative to the folder ("/" between parts). */
  assets: Record<string, string>;
}

/** An asset's id: the first 16 hex digits of its relative path's SHA-256 (stable while it stays put). */
export const assetIdOf = (relPath: string) => createHash("sha256").update(relPath).digest("hex").slice(0, 16);

/** The course folder's PDFs (hidden folders and symlinks skipped), at most 2000. */
export async function buildAssetManifest(root: string): Promise<AssetManifest> {
  const assets: Record<string, string> = {};
  let n = 0;
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 8 || n >= MAX_ASSETS) return;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (e.name.startsWith(".") || e.isSymbolicLink()) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && /\.pdf$/i.test(e.name) && n < MAX_ASSETS) {
        const rel = relative(root, full).split(sep).join("/");
        assets[assetIdOf(rel)] = rel;
        n++;
      }
    }
  };
  await walk(root, 0);
  return { root, assets };
}

/** The asset's real path, or an error saying why not: unknown id, a path out of the folder, not a PDF file. */
export async function resolveAsset(m: AssetManifest, assetId: unknown): Promise<string> {
  if (typeof assetId !== "string" || !/^[0-9a-f]{16}$/.test(assetId) || !Object.hasOwn(m.assets, assetId)) throw new Error(`No asset ${JSON.stringify(String(assetId).slice(0, 40))} in this course.`);
  const rel = m.assets[assetId];
  if (isAbsolute(rel) || rel.split(/[\\/]/).some((p) => p === ".." || p === "") || !/\.pdf$/i.test(rel)) throw new Error("That asset's path isn't allowed.");
  const realRoot = await realpath(m.root);
  const full = resolve(realRoot, rel);
  const inside = (p: string) => p === realRoot || p.startsWith(realRoot.endsWith(sep) ? realRoot : realRoot + sep);
  if (!inside(full)) throw new Error("That asset's path isn't allowed.");
  const info = await lstat(full).catch(() => null);
  if (!info || info.isSymbolicLink() || !info.isFile()) throw new Error("That asset isn't a file in the course folder.");
  const real = await realpath(full);
  if (!inside(real)) throw new Error("That asset's path isn't allowed.");
  return real;
}

// ── Crops ───────────────────────────────────────────────────────────────────────────────────

const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** A crop box clamped to the page; an error when it isn't numbers or is (nearly) empty. */
export function clampCropBox(b: unknown): CropBox {
  const o = b as Partial<CropBox> | null;
  if (!o || !finite(o.x) || !finite(o.y) || !finite(o.w) || !finite(o.h)) throw new Error("cropBox must be { x, y, w, h } numbers from 0 to 1.");
  const x = clamp01(o.x), y = clamp01(o.y);
  const w = Math.min(clamp01(o.w), 1 - x), h = Math.min(clamp01(o.h), 1 - y);
  if (w < 0.005 || h < 0.005) throw new Error("cropBox is empty once kept on the page.");
  return { x, y, w, h };
}

/** The render's size and scale for a box on a page (points), within the dpi, side and pixel limits. */
export function planRaster(pageW: number, pageH: number, box: CropBox, dpi = MAX_DPI, maxLongSidePx = MAX_LONG_SIDE): { scale: number; width: number; height: number } {
  if (!finite(pageW) || !finite(pageH) || pageW <= 0 || pageH <= 0) throw new Error("bad page size");
  const d = Math.min(MAX_DPI, Math.max(36, finite(dpi) ? dpi : MAX_DPI));
  const side = Math.min(MAX_LONG_SIDE, Math.max(64, finite(maxLongSidePx) ? Math.floor(maxLongSidePx) : MAX_LONG_SIDE));
  const cw = box.w * pageW, ch = box.h * pageH;
  let scale = d / 72;
  if (Math.max(cw, ch) * scale > side) scale = side / Math.max(cw, ch);
  const width = Math.ceil(cw * scale), height = Math.ceil(ch * scale);
  if (width * height > MAX_PIXELS) throw new Error("That crop would be too many pixels.");
  return { scale, width, height };
}

export type ExtractRun = (args: string[]) => Promise<string>;

interface CropCacheEntry {
  path: string;
  sha256: string;
  width: number;
  height: number;
  pageWidth: number;
  pageHeight: number;
}
const cropCache = new Map<string, CropCacheEntry>();
const MAX_CROP_CACHE = 64;

/**
 * A box of a PDF page as a PNG in `outDir`, named by its SHA-256 (the same crop is one file).
 * `run` runs bridge/extract.py (pipeline.ts runExtract); it enforces the same limits.
 */
export async function cropPdf(file: string, page: number, box: CropBox, o: { outDir: string; run: ExtractRun; dpi?: number; maxLongSidePx?: number }): Promise<{ path: string; sha256: string; width: number; height: number; pageWidth: number; pageHeight: number; bytes?: Buffer }> {
  if (!Number.isInteger(page) || page < 1 || page > 10_000) throw new Error("page must be a page number.");
  const dpi = Math.min(MAX_DPI, Math.max(36, o.dpi ?? MAX_DPI));
  const side = Math.min(MAX_LONG_SIDE, Math.max(64, Math.floor(o.maxLongSidePx ?? MAX_LONG_SIDE)));
  const srcStat = await stat(file).catch(() => null);
  const cacheKey = srcStat ? `${file}\0${srcStat.mtimeMs}\0${srcStat.size}\0${page}\0${box.x},${box.y},${box.w},${box.h}\0${dpi}\0${side}\0${o.outDir}` : null;
  if (cacheKey) {
    const hit = cropCache.get(cacheKey);
    if (hit && (await stat(hit.path).then(() => true, () => false))) {
      return hit;
    }
  }
  await mkdir(o.outDir, { recursive: true, mode: 0o700 });
  const tmp = join(o.outDir, `crop-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.png`);
  try {
    const out = JSON.parse(await o.run(["crop", file, String(page), String(box.x), String(box.y), String(box.w), String(box.h), String(dpi), String(side), tmp])) as { width: number; height: number; pageWidth: number; pageHeight: number };
    if (!(out.width * out.height <= MAX_PIXELS) || Math.max(out.width, out.height) > MAX_LONG_SIDE) throw new Error("the crop came back too large");
    const bytes = await readFile(tmp);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const path = join(o.outDir, `${sha256}.png`);
    if (await stat(path).then(() => true, () => false)) await rm(tmp, { force: true });
    else await rename(tmp, path);
    const entry: CropCacheEntry = { path, sha256, width: out.width, height: out.height, pageWidth: out.pageWidth, pageHeight: out.pageHeight };
    if (cacheKey) {
      if (cropCache.size >= MAX_CROP_CACHE) cropCache.delete(cropCache.keys().next().value!);
      cropCache.set(cacheKey, entry);
    }
    return { ...entry, bytes };
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

// ── Annotations → SVG ──────────────────────────────────────────────────────────────────────

const COLORS: Record<string, string> = { accent: "#7c3aed", red: "#dc2626", blue: "#2563eb", green: "#16a34a", yellow: "#facc15" };
const LINE_COLORS = new Set(["accent", "red", "blue", "green"]);
const HIGHLIGHT_COLORS = new Set(["yellow", "blue", "green"]);
const CALLOUT_COLORS = new Set(["accent", "red", "blue"]);

/** Text as SVG character data: every markup character escaped, controls dropped, capped. */
export function xmlText(s: unknown, max = MAX_LABEL): string {
  const t = String(s ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f￾￿]/g, "").slice(0, max);
  return t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const pt = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(finite);
const rect4 = (v: unknown): v is [number, number, number, number] => Array.isArray(v) && v.length === 4 && v.every(finite);

/** The primitives the model sent, checked: an unknown kind, colour or shape is an error, not dropped silently. */
export function parseAnnotations(raw: unknown): AnnotationPrimitive[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("annotations must be a list.");
  if (raw.length > MAX_ANNOTATIONS) throw new Error(`At most ${MAX_ANNOTATIONS} annotations.`);
  return raw.map((a, i): AnnotationPrimitive => {
    const o = a as Record<string, unknown>;
    const bad = (why: string) => new Error(`annotations[${i}]: ${why}`);
    const label = o.label === undefined ? {} : { label: String(o.label).slice(0, MAX_LABEL) };
    switch (o?.kind) {
      case "arrow":
        if (!pt(o.from) || !pt(o.to)) throw bad("arrow needs from and to as [x, y]");
        if (!LINE_COLORS.has(String(o.color))) throw bad("colour must be accent, red, blue or green");
        return { kind: "arrow", from: o.from, to: o.to, color: o.color as AnnotationColor, ...label };
      case "box":
        if (!rect4(o.rect)) throw bad("box needs rect as [x, y, w, h]");
        if (!LINE_COLORS.has(String(o.color))) throw bad("colour must be accent, red, blue or green");
        return { kind: "box", rect: o.rect, color: o.color as AnnotationColor, ...label };
      case "highlight":
        if (!rect4(o.rect)) throw bad("highlight needs rect as [x, y, w, h]");
        if (!HIGHLIGHT_COLORS.has(String(o.color))) throw bad("colour must be yellow, blue or green");
        return { kind: "highlight", rect: o.rect, color: o.color as "yellow" };
      case "callout":
        if (!pt(o.point) || typeof o.text !== "string" || !o.text.trim()) throw bad("callout needs point [x, y] and text");
        if (!CALLOUT_COLORS.has(String(o.color))) throw bad("colour must be accent, red or blue");
        return { kind: "callout", point: o.point, text: o.text.slice(0, MAX_LABEL), color: o.color as "accent" };
      default:
        throw bad("kind must be arrow, box, highlight or callout");
    }
  });
}

const n2 = (v: number) => (Math.round(v * 10) / 10).toString();

/**
 * The static SVG: the crop (an image) with the annotations over it, coordinates as fractions of the
 * crop (0..1, from the top left). `href` is a data URI (to rasterise) or the crop's file name.
 */
export function compileAnnotationSvg(o: { width: number; height: number; href: string; annotations: AnnotationPrimitive[]; title?: string }): string {
  const W = Math.round(o.width), H = Math.round(o.height);
  if (!(W > 0 && H > 0 && W <= MAX_LONG_SIDE && H <= MAX_LONG_SIDE)) throw new Error("bad figure size");
  if (!/^(data:image\/png;base64,[A-Za-z0-9+/=]+|[0-9a-f]{64}\.png)$/.test(o.href)) throw new Error("bad image reference");
  const X = (v: number) => n2(clamp01(v) * W), Y = (v: number) => n2(clamp01(v) * H);
  const stroke = Math.max(2, Math.round(Math.max(W, H) / 400));
  const font = Math.max(12, Math.round(Math.max(W, H) / 60));
  const label = (x: number, y: number, text: string, color: string) =>
    `<text x="${X(x)}" y="${Y(y)}" font-family="Helvetica, Arial, sans-serif" font-size="${font}" font-weight="bold" fill="${color}" stroke="#ffffff" stroke-width="${Math.max(2, stroke)}" paint-order="stroke">${xmlText(text)}</text>`;
  const parts: string[] = [];
  const markers = new Set<string>();
  for (const a of o.annotations) {
    if (a.kind === "highlight") {
      const [x, y, w, h] = a.rect;
      parts.push(`<rect x="${X(x)}" y="${Y(y)}" width="${n2(clamp01(w) * W)}" height="${n2(clamp01(h) * H)}" fill="${COLORS[a.color]}" fill-opacity="0.35"/>`);
    } else if (a.kind === "box") {
      const [x, y, w, h] = a.rect;
      parts.push(`<rect x="${X(x)}" y="${Y(y)}" width="${n2(clamp01(w) * W)}" height="${n2(clamp01(h) * H)}" fill="none" stroke="${COLORS[a.color]}" stroke-width="${stroke}"/>`);
      if (a.label) parts.push(label(x, Math.max(0.03, y - 0.01), a.label, COLORS[a.color]));
    } else if (a.kind === "arrow") {
      markers.add(a.color);
      parts.push(`<line x1="${X(a.from[0])}" y1="${Y(a.from[1])}" x2="${X(a.to[0])}" y2="${Y(a.to[1])}" stroke="${COLORS[a.color]}" stroke-width="${stroke}" marker-end="url(#head-${a.color})"/>`);
      if (a.label) parts.push(label(a.from[0], a.from[1], a.label, COLORS[a.color]));
    } else {
      const [x, y] = a.point;
      parts.push(`<path d="M ${X(x)} ${Y(y)} m -${stroke * 3} 0 a ${stroke * 3} ${stroke * 3} 0 1 0 ${stroke * 6} 0 a ${stroke * 3} ${stroke * 3} 0 1 0 -${stroke * 6} 0" fill="${COLORS[a.color]}"/>`);
      parts.push(label(Math.min(0.95, x + 0.02), Math.max(0.03, y - 0.015), a.text, COLORS[a.color]));
    }
  }
  const defs = markers.size
    ? `<defs>${[...markers].sort().map((c) => `<marker id="head-${c}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><polygon points="0,0 10,5 0,10" fill="${COLORS[c]}"/></marker>`).join("")}</defs>`
    : "";
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    defs,
    `<g><image href="${o.href}" x="0" y="0" width="${W}" height="${H}"/></g>`,
    `<g>${parts.join("")}</g>`,
    "</svg>",
  ].join("");
}

const ALLOWED = new Set(["svg", "g", "image", "path", "rect", "line", "polygon", "text", "defs", "marker"]);

/** Defence in depth: every element allowlisted, no event handler or script-ish URL anywhere. */
export function assertSafeSvg(svg: string): void {
  if (/<!|<\?/.test(svg)) throw new Error("unsafe SVG");
  // Only what's inside tags: text between them is escaped character data.
  for (const m of svg.matchAll(/<\s*\/?\s*([A-Za-z][\w:-]*)([^>]*)>/g)) {
    if (!ALLOWED.has(m[1].toLowerCase())) throw new Error(`element <${m[1]}> isn't allowed`);
    if (/\son[a-z]+\s*=/i.test(m[2]) || /javascript:|vbscript:|data:(?!image\/png;base64,)/i.test(m[2])) throw new Error("unsafe SVG");
  }
}

// ── Raster ─────────────────────────────────────────────────────────────────────────────────

type Resvg = new (svg: string, opts?: unknown) => { render(): { asPng(): Uint8Array; width: number; height: number } };
let resvg: Promise<Resvg | null> | null = null;

/** Load just the faces needed for annotation and Lesson previews. A full system font scan
 *  on every render is expensive. Fall back to it when none of the primary faces exists. */
let cachedFontOpts: Record<string, unknown> | undefined;
function resvgFontOpts(): Record<string, unknown> {
  if (cachedFontOpts) return cachedFontOpts;
  const candidates = [
    ["/System/Library/Fonts/Supplemental/Arial Bold.ttf", "/System/Library/Fonts/Supplemental/Arial.ttf"],
    ["/System/Library/Fonts/Helvetica.ttc"],
    ["/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"],
  ];
  const readable = (file: string) => {
    try {
      accessSync(file, fsConstants.R_OK);
      return true;
    } catch {
      return false;
    }
  };
  for (const group of candidates) {
    const found = group.filter(readable);
    if (found.length) {
      // Arial lacks mathematical ellipses, operators and most subscripts. Without
      // these fallbacks reviewers see identical boxes for different row indices.
      if (process.platform === "darwin") {
        found.push(...["/System/Library/Fonts/Supplemental/STIXTwoMath.otf", "/System/Library/Fonts/Menlo.ttc"].filter(readable));
      }
      cachedFontOpts = { loadSystemFonts: false, fontFiles: found, defaultFontFamily: found[0].includes("Arial") ? "Arial" : found[0].includes("Helvetica") ? "Helvetica" : "DejaVu Sans" };
      return cachedFontOpts;
    }
  }
  cachedFontOpts = { loadSystemFonts: true };
  return cachedFontOpts;
}

/** @resvg/resvg-js, when installed (it's optional: without it a figure is checked as its crop only). */
export function loadResvg(): Promise<Resvg | null> {
  resvg ??= import("@resvg/resvg-js").then((m) => (m as unknown as { Resvg: Resvg }).Resvg ?? null).catch(() => null);
  return resvg;
}

/** The SVG rasterised to a PNG (null without resvg). External resources are never loaded. */
export async function rasterizeSvg(svg: string, opts?: { trusted?: boolean }): Promise<{ png: Uint8Array; width: number; height: number } | null> {
  if (!opts?.trusted) assertSafeSvg(svg);
  const R = await loadResvg();
  if (!R) return null;
  const img = new R(svg, { font: resvgFontOpts(), imageRendering: 0, shapeRendering: 2, textRendering: 1 }).render();
  const png = img.asPng();
  if (Math.max(img.width, img.height) > MAX_LONG_SIDE) throw new Error("rendered figure too large");
  return { png, width: img.width, height: img.height };
}

// ── The figure ─────────────────────────────────────────────────────────────────────────────

export interface FigureResult {
  /** The composite PNG (or, without resvg, the crop), under `outDir`, named by its SHA-256. */
  pngPath: string;
  pngSha256: string;
  svgPath: string;
  width: number;
  height: number;
  /** The chat's figure card: a ```padsync-figure block's JSON. */
  payload: { title: string; image: string; svg: string; width: number; height: number; cite?: string; source: { assetId: string; page: number } };
}

/** Crop, compile, rasterise and write `visual-annotation.json` beside them. */
export async function buildFigure(o: {
  manifest: AssetManifest;
  assetId: unknown;
  page: unknown;
  cropBox: unknown;
  title: unknown;
  annotations: unknown;
  anchorCite?: unknown;
  outDir: string;
  run: ExtractRun;
  dpi?: number;
  maxLongSidePx?: number;
}): Promise<FigureResult> {
  const annotations = parseAnnotations(o.annotations);
  const box = clampCropBox(o.cropBox);
  const page = Number(o.page ?? 1);
  // Plain text for the chat card (shown as text, never as markup).
  const title = String(o.title ?? "Figure").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 120) || "Figure";
  const file = await resolveAsset(o.manifest, o.assetId);
  const crop = await cropPdf(file, page, box, { outDir: o.outDir, run: o.run, dpi: o.dpi, maxLongSidePx: o.maxLongSidePx });
  const cropBytes = crop.bytes ?? (await readFile(crop.path));
  const linked = compileAnnotationSvg({ width: crop.width, height: crop.height, href: `${crop.sha256}.png`, annotations });
  // Validate the small linked SVG before inlining the trusted base64 crop, avoiding regex scans over multi-MB data URIs.
  assertSafeSvg(linked);
  const inline = compileAnnotationSvg({ width: crop.width, height: crop.height, href: `data:image/png;base64,${cropBytes.toString("base64")}`, annotations });
  const raster = await rasterizeSvg(inline, { trusted: true });
  let pngPath = crop.path, pngSha256 = crop.sha256;
  const writes: Promise<void>[] = [];
  if (raster) {
    pngSha256 = createHash("sha256").update(raster.png).digest("hex");
    pngPath = join(o.outDir, `${pngSha256}.png`);
    writes.push(writeFile(pngPath, raster.png, { mode: 0o600 }));
  }
  const svgSha = createHash("sha256").update(linked).digest("hex");
  const svgPath = join(o.outDir, `${svgSha}.svg`);
  writes.push(writeFile(svgPath, linked, { mode: 0o600 }));
  const cite = typeof o.anchorCite === "string" && /^[A-Za-z0-9_-]{1,32}$/.test(o.anchorCite) ? o.anchorCite : undefined;
  const payload: FigureResult["payload"] = { title, image: `visual/${pngSha256}.png`, svg: `visual/${svgSha}.svg`, width: crop.width, height: crop.height, ...(cite ? { cite } : {}), source: { assetId: String(o.assetId), page } };
  writes.push(writeFile(join(o.outDir, "visual-annotation.json"), JSON.stringify({ ...payload, cropBox: box, annotations }, null, 1), { mode: 0o600 }));
  await Promise.all(writes);
  return { pngPath, pngSha256, svgPath, width: crop.width, height: crop.height, payload };
}
