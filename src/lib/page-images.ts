import { pointInPolygon, type Box, type LassoMode } from "@/ink/geometry";
import { PAGE_WIDTH, type ImageData, type ImageEntity } from "./types";

// Pictures placed on a page (kind "image"): pasted on the web or the iPad, moved, resized and
// deleted with the lasso like ink. The picture rides in the row as a data: URL, so it is kept
// small: at most MAX_IMAGE_PX on its longer side and about MAX_IMAGE_SRC characters.

export const MAX_IMAGE_PX = 2400;
export const MAX_IMAGE_SRC = 1_100_000;
/** A pasted picture is at most this wide on the page, so there is room to write beside it. */
export const PASTE_MAX_W = 900;

export const imageBox = (d: Pick<ImageData, "x" | "y" | "w" | "h">): Box => ({ minX: d.x, minY: d.y, maxX: d.x + d.w, maxY: d.y + d.h });

/** Where a picture of `width` x `height` pixels goes when pasted centred on (x, y): at half its
 *  pixel size (a 2x screenshot keeps its on-screen size), at most PASTE_MAX_W wide, on the page. */
export function placeImage(width: number, height: number, x: number, y: number): Pick<ImageData, "x" | "y" | "w" | "h"> {
  const w = Math.max(24, Math.min(PASTE_MAX_W, width / 2));
  const h = (w * height) / Math.max(1, width);
  return { x: Math.round(Math.min(Math.max(0, x - w / 2), PAGE_WIDTH - w)), y: Math.round(Math.max(0, y - h / 2)), w: Math.round(w), h: Math.round(h) };
}

/** Where a picture lassoed from a padSync HTML page goes: on the pad beside the page (which starts
 *  at `padLeft`), level with what was taken, and no wider than the pad. Returns the picture sized
 *  for `placeImage` and the centre to place it at. */
export function besidePage<P extends { width: number; height: number }>(picture: P, padLeft: number, top: number, gap = 32) {
  const w = Math.max(24, Math.min(PASTE_MAX_W, PAGE_WIDTH - padLeft - 2 * gap, picture.width / 2));
  const h = (w * picture.height) / Math.max(1, picture.width);
  return { picture: { ...picture, width: 2 * w, height: 2 * h }, x: padLeft + gap + w / 2, y: top + h / 2 };
}

/** The pictures a lasso picks: "touch" takes any it crosses or that holds it, "enclose" those
 *  whose centre it circles. */
export function lassoImages(images: ImageEntity[], poly: number[][], mode: LassoMode): ImageEntity[] {
  if (poly.length < 3) return [];
  return images.filter(({ data: d }) => {
    if (pointInPolygon(d.x + d.w / 2, d.y + d.h / 2, poly)) return true;
    if (mode === "enclose") return false;
    const corners = [[d.x, d.y], [d.x + d.w, d.y], [d.x + d.w, d.y + d.h], [d.x, d.y + d.h]];
    return corners.some(([x, y]) => pointInPolygon(x, y, poly)) || poly.some(([x, y]) => x >= d.x && x <= d.x + d.w && y >= d.y && y <= d.y + d.h);
  });
}

/** Pixels on the long side an SVG is drawn at, at least (it scales, so small drawings stay sharp). */
const SVG_MIN_PX = 1200;

/**
 * An SVG with a definite size in pixels, for drawing: its width and height (px or unitless),
 * else its viewBox, else 800×600, scaled up to SVG_MIN_PX on the long side and capped at
 * MAX_IMAGE_PX. The size is written on the root, with a viewBox so the drawing scales with it.
 */
export function sizedSvg(svg: string): { svg: string; width: number; height: number } {
  const root = svg.match(/<(?:[\w.-]+:)?svg\b[^>]*>/i);
  if (!root) return { svg, width: 800, height: 600 };
  const tag = root[0];
  const length = (name: string) => {
    const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)\\s*(?:px)?\\s*["']`));
    return m ? Number(m[1]) : NaN;
  };
  const box = tag.match(/\sviewBox\s*=\s*["']\s*(-?[\d.]+)[\s,]+(-?[\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/);
  const [vw, vh] = box ? [Number(box[3]), Number(box[4])] : [NaN, NaN];
  const ratio = vw > 0 && vh > 0 ? vw / vh : 4 / 3;
  let w = length("width"), h = length("height");
  if (!(w > 0) && !(h > 0)) [w, h] = vw > 0 && vh > 0 ? [vw, vh] : [800, 600];
  else if (!(w > 0)) w = h * ratio;
  else if (!(h > 0)) h = w / ratio;
  const viewBox = box ? "" : ` viewBox="0 0 ${w} ${h}"`;
  const k = Math.min(MAX_IMAGE_PX, Math.max(SVG_MIN_PX, Math.max(w, h))) / Math.max(w, h);
  const width = Math.max(1, Math.round(w * k)), height = Math.max(1, Math.round(h * k));
  const sizedTag = tag
    .replace(/\s(width|height)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g, "")
    .replace(/^<([\w.:-]+)/, `<$1 width="${width}" height="${height}"${viewBox}`);
  return { svg: svg.replace(tag, () => sizedTag), width, height };
}

/** A clipboard picture as a data: URL small enough to sync (PNG for sharp text when it fits,
 *  else JPEG), with its size in pixels; null when it can't be read or made small enough. */
export async function encodeImage(blob: Blob): Promise<{ src: string; width: number; height: number } | null> {
  let source: CanvasImageSource, width: number, height: number, done = () => {};
  try {
    if (blob.type === "image/svg+xml") {
      // createImageBitmap can't read SVG everywhere: an <img> draws it (no scripts, no loads).
      const sized = sizedSvg(await blob.text());
      const url = URL.createObjectURL(new Blob([sized.svg], { type: "image/svg+xml" }));
      const img = new Image();
      img.src = url;
      try {
        await img.decode();
      } finally {
        URL.revokeObjectURL(url);
      }
      [source, width, height] = [img, sized.width, sized.height];
    } else {
      const bmp = await createImageBitmap(blob);
      [source, width, height, done] = [bmp, bmp.width, bmp.height, () => bmp.close()];
    }
  } catch {
    return null;
  }
  const k = Math.min(1, MAX_IMAGE_PX / Math.max(width, height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width * k));
  canvas.height = Math.max(1, Math.round(height * k));
  const ctx = canvas.getContext("2d")!;
  if (blob.type === "image/svg+xml") {
    // Drawings are usually transparent: on paper, like the page they came from.
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
  }
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  done();
  const tries: [string, number?][] = [["image/png"], ["image/jpeg", 0.85], ["image/jpeg", 0.7], ["image/jpeg", 0.5]];
  for (const [type, q] of tries) {
    const src = canvas.toDataURL(type, q);
    if (src.length <= MAX_IMAGE_SRC) return { src, width: canvas.width, height: canvas.height };
  }
  return null;
}

/** Decoded pictures by src, for drawing them on a canvas (the drag preview, exports). */
const decoded = new Map<string, HTMLImageElement>();
export function imageElement(src: string): HTMLImageElement {
  let img = decoded.get(src);
  if (!img) {
    img = new Image();
    img.src = src;
    decoded.set(src, img);
    if (decoded.size > 64) decoded.delete(decoded.keys().next().value!);
  }
  return img;
}

/** The part of a picture inside `keep` (page units), as a data: URL small enough to sync. */
export async function cropImage(d: Pick<ImageData, "x" | "y" | "w" | "h" | "src">, keep: Box): Promise<string | null> {
  const img = imageElement(d.src);
  try {
    await img.decode();
  } catch {
    return null;
  }
  const sx = img.naturalWidth / d.w, sy = img.naturalHeight / d.h;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round((keep.maxX - keep.minX) * sx));
  canvas.height = Math.max(1, Math.round((keep.maxY - keep.minY) * sy));
  canvas.getContext("2d")!.drawImage(img, (keep.minX - d.x) * sx, (keep.minY - d.y) * sy, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, "image/png"));
  return blob ? ((await encodeImage(blob))?.src ?? null) : null;
}

/** A book cover small enough to keep on the notebook row: at most 360 px tall, JPEG. */
export async function encodeCover(blob: Blob): Promise<string | null> {
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob);
  } catch {
    return null;
  }
  const k = Math.min(1, 360 / bmp.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bmp.width * k));
  canvas.height = Math.max(1, Math.round(bmp.height * k));
  canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const src = canvas.toDataURL("image/jpeg", 0.8);
  return src.length <= 120_000 ? src : null;
}
