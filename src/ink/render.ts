import { getStroke, type StrokeOptions } from "perfect-freehand";
import { STROKE_STRIDE, type StrokeData, type StrokeEntity } from "@/lib/types";
import { dropBacktracks, hookTrim, interpolateGaps, smoothPositions, smoothPressure, tailTrim, tapDot, collapseStops, withoutLiftOff } from "./filters";
import { DEFAULT_PEN, EASINGS, strokePen, type PenParams } from "./pen-feel";

// Stroke geometry lives in section-local coordinates (1 unit = 1 CSS px at zoom 1).
// The outline polygon is computed once per (id, hlc) and cached as a Path2D.

type PenFields = Pick<StrokeData, "tool" | "size" | "input" | "smoothing" | "sensitivity" | "pen" | "pk">;

/** A stroke from the iPad app. PencilKit has already smoothed it, and older ones carry only a few
 *  points per curve, so the web's Pencil clean-up (trims, stop collapsing, streamline lag, tap
 *  dots) would shorten it: an "=" drew as ":". It is drawn as recorded instead. */
export const isNativeStroke = (d: Pick<StrokeData, "pk">) => typeof d.pk === "string" && d.pk.length > 0;

export function strokeOptions(d: PenFields, last: boolean): StrokeOptions {
  if (d.tool === "highlighter") {
    return { size: d.size, thinning: 0, smoothing: 0.5, streamline: 0.4, simulatePressure: false, last, start: { cap: false }, end: { cap: false } };
  }
  if (d.input === "pen") {
    // Pencil pressure arrives smoothed (smoothPressure). With linear easing `size` is the line
    // width at mid pressure; sine easing draws pen lines ~1.4× the chosen size.
    const p = strokePen(d);
    return {
      size: d.size,
      streamline: isNativeStroke(d) ? 0 : p.streamline,
      smoothing: p.smoothing,
      thinning: p.thinning,
      easing: EASINGS[p.easing],
      simulatePressure: p.simulatePressure,
      start: { cap: p.capStart, taper: p.taperStart },
      end: { cap: p.capEnd, taper: p.taperEnd },
      last,
    };
  }
  // Mouse and trackpad keep their simulated pressure; only the line smoothing settings apply.
  const feel = d.pen || d.smoothing !== undefined ? strokePen(d) : { streamline: 0.32, smoothing: 0.5 };
  return {
    size: d.size,
    thinning: 0.55,
    smoothing: feel.smoothing,
    streamline: feel.streamline,
    simulatePressure: true,
    easing: (t) => Math.sin((t * Math.PI) / 2),
    last,
  };
}

/**
 * perfect-freehand input. Pencil input is cleaned here, at render time, never in storage, so
 * existing strokes improve too: the optional lift-off hook, hook and tail trims (withoutLiftOff,
 * hookTrim, tailTrim), re-sent samples that step backwards are dropped (dropBacktracks), sparse
 * samples are joined by curves (interpolateGaps), and positions are smoothed along the stroke
 * (smoothPositions), each by the stroke's own pen parameters.
 */
/** perfect-freehand input for any stroke: an iPad app stroke as recorded (gaps joined by curves),
 *  anything else through toInput. */
export function strokeInput(d: StrokeData): number[][] {
  if (!isNativeStroke(d)) return toInput(d.pts, d.input, strokePen(d));
  const out: number[][] = [];
  for (let i = 0; i < d.pts.length; i += STROKE_STRIDE) out.push([d.pts[i], d.pts[i + 1], d.pts[i + 2]]);
  return interpolateGaps(out, strokePen(d).maxPointGap);
}

export function toInput(pts: number[], input?: string, p: PenParams = DEFAULT_PEN): number[][] {
  const pen = input === "pen";
  if (pen && p.dropLiftOff) pts = withoutLiftOff(pts);
  const pressure = pen ? smoothPressure(pts, p) : null;
  const out: number[][] = [];
  const times: number[] = [];
  const raw: number[] = [];
  for (let i = 0, j = 0; i < pts.length; i += STROKE_STRIDE, j++) {
    out.push([pts[i], pts[i + 1], pressure ? pressure[j] : pts[i + 2]]);
    times.push(pts[i + 5]);
    raw.push(pts[i + 2]);
  }
  if (!pen) return out;
  let [start, end] = hookTrim(out, raw, p.hookPressure, p.hookMaxLength);
  const [t0, t1] = tailTrim(out.slice(start, end), raw.slice(start, end), times.slice(start, end), p.tailMaxLength, p.tailMinTurn);
  [start, end] = [start + t0, start + t1];
  const kept = collapseStops(dropBacktracks(out.slice(start, end), times.slice(start, end), p.backtrackMax), p.stopRadius);
  return smoothPositions(interpolateGaps(kept, p.maxPointGap), p.positionSigma);
}

export function outlineToPath(outline: number[][]): Path2D {
  const path = new Path2D();
  const n = outline.length;
  if (n < 2) return path;
  // Quadratic curves through midpoints give a smooth closed outline.
  path.moveTo(outline[0][0], outline[0][1]);
  for (let i = 1; i < n; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % n];
    path.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2);
  }
  path.closePath();
  return path;
}

/**
 * Radius of a tap drawn as a dot. A Pencil dot is as wide as the line would be at the tap's
 * firmest (smoothed) pressure, by the same pressure curve, so dots match the writing around them.
 */
export function dotRadius(d: StrokeData): number {
  if (d.tool === "highlighter") return Math.max(d.size / 2, 0.8);
  if (d.input !== "pen") return Math.max((d.size * 0.6) / 2, 0.8);
  const p = strokePen(d);
  const pressure = p.simulatePressure ? 0.5 : Math.max(...smoothPressure(d.pts, p));
  return Math.max(d.size * EASINGS[p.easing](Math.min(1, Math.max(0, 0.5 - p.thinning * (0.5 - pressure)))), 0.8);
}

/** Centre of a stroke drawn as a dot: a single point, or a short Pencil tap (tapDotSize). */
export function dotCentre(d: StrokeData): [number, number] | null {
  if (d.pts.length === STROKE_STRIDE) return [d.pts[0], d.pts[1]];
  if (d.tool === "highlighter" || d.input !== "pen" || isNativeStroke(d)) return null;
  const p = strokePen(d);
  return tapDot(p.dropLiftOff ? withoutLiftOff(d.pts) : d.pts, p.tapDotSize);
}

export function strokePath(d: StrokeData, last = true): Path2D {
  const dot = dotCentre(d);
  if (dot) {
    const p = new Path2D();
    p.arc(dot[0], dot[1], dotRadius(d), 0, Math.PI * 2);
    return p;
  }
  return outlineToPath(getStroke(strokeInput(d), strokeOptions(d, last)));
}

const r1 = (n: number) => Math.round(n * 10) / 10;

/** The same outline as strokePath, as an SVG path `d` (for library thumbnails, no canvas needed). */
export function strokeSvgPath(d: StrokeData): string {
  const dot = dotCentre(d);
  if (dot) {
    const [x, y, r] = [dot[0], dot[1], dotRadius(d)].map(r1);
    return `M${r1(x - r)} ${y}a${r} ${r} 0 1 0 ${r1(2 * r)} 0a${r} ${r} 0 1 0 ${r1(-2 * r)} 0Z`;
  }
  const outline = getStroke(strokeInput(d), strokeOptions(d, true));
  const n = outline.length;
  if (n < 2) return "";
  // Quadratic curves through midpoints, exactly as outlineToPath.
  let out = `M${r1(outline[0][0])} ${r1(outline[0][1])}`;
  for (let i = 1; i < n; i++) {
    const [x0, y0] = outline[i];
    const [x1, y1] = outline[(i + 1) % n];
    out += `Q${r1(x0)} ${r1(y0)} ${r1((x0 + x1) / 2)} ${r1((y0 + y1) / 2)}`;
  }
  return out + "Z";
}

// Outlines by stroke version, least recently used first (a Map keeps insertion order). Past the
// cap the oldest go, down to PATH_CACHE_KEEP: emptying it all would throw away the tile being warmed.
const pathCache = new Map<string, Path2D>();
export const PATH_CACHE_MAX = 20000;
const PATH_CACHE_KEEP = 18000;
const pathKey = (s: Pick<StrokeEntity, "id" | "hlc">) => `${s.id}:${s.hlc}`;

function remember(key: string, p: Path2D) {
  pathCache.delete(key);
  pathCache.set(key, p);
  if (pathCache.size <= PATH_CACHE_MAX) return;
  for (const old of pathCache.keys()) {
    if (pathCache.size <= PATH_CACHE_KEEP) break;
    pathCache.delete(old);
  }
}

export function cachedPath(s: StrokeEntity): Path2D {
  const key = pathKey(s);
  const p = pathCache.get(key) ?? strokePath(s.data);
  remember(key, p);
  return p;
}

/** Whether this version's outline is ready, so painting it costs only the fill. */
export const hasCachedPath = (s: Pick<StrokeEntity, "id" | "hlc">) => pathCache.has(pathKey(s));

/**
 * Computes missing outlines from `start` on until `deadline` (performance.now()); returns where it
 * stopped (strokes.length once all are cached). The one stroke under way finishes past the deadline.
 */
export function warmStrokePaths(strokes: StrokeEntity[], start: number, deadline: number): number {
  let i = start;
  for (; i < strokes.length; i++) {
    if (performance.now() >= deadline) break;
    if (!pathCache.has(pathKey(strokes[i]))) cachedPath(strokes[i]);
  }
  return i;
}

/** Hands the cache an outline already computed for this exact version (e.g. at commit). */
export function seedPath(s: Pick<StrokeEntity, "id" | "hlc">, path: Path2D) {
  remember(pathKey(s), path);
}

/** How many outlines are cached (tests and the debug probe). */
export const pathCacheSize = () => pathCache.size;

export function paintStroke(ctx: CanvasRenderingContext2D, d: StrokeData, path: Path2D) {
  if (d.tool === "highlighter") {
    ctx.globalAlpha = 0.32;
    ctx.globalCompositeOperation = "multiply";
  } else {
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }
  ctx.fillStyle = d.color;
  ctx.fill(path);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
}

/** Draws highlighter strokes first so pen ink stays crisp on top. */
export function paintStrokes(ctx: CanvasRenderingContext2D, strokes: StrokeEntity[], offset?: { ids: Set<string>; dx: number; dy: number }) {
  const ordered = [...strokes].sort((a, b) => (a.data.tool === b.data.tool ? a.data.t0 - b.data.t0 : a.data.tool === "highlighter" ? -1 : 1));
  for (const s of ordered) {
    const moved = offset?.ids.has(s.id);
    if (moved) {
      ctx.save();
      ctx.translate(offset!.dx, offset!.dy);
    }
    paintStroke(ctx, s.data, cachedPath(s));
    if (moved) ctx.restore();
  }
}
