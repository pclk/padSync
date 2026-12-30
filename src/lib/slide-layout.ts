import { slideFrame, pdfWidth } from "./pdf-meta";
import { PAGE_WIDTH, STROKE_STRIDE, type Entity, type ImageData, type SectionData, type StrokeData, type TextBoxData } from "./types";

// A slide (a PDF page in a notebook) fills the page or sits on its left half, with the right free to
// write on. Changing that on a page already written on takes its ink along: what's on the slide stays on
// the same words, so it shrinks and grows with it, and everything else keeps its size and moves as one
// piece, beside the slide or under it. Nothing is ever put over something else or off the page.
//
// Ported in ios/Packages/PadModel/Sources/PadModel/SlideLayout.swift (goldens: tests/golden/slides.golden.ts).

const HALF = PAGE_WIDTH / 2;
/** How far ink may run over an edge and still belong inside it. */
const SLOP = 8;

type Row = Pick<Entity, "id" | "kind" | "data">;
/** Where a thing goes: every point p to p·k + (dx, dy). */
export interface SlideMove { k: number; dx: number; dy: number }
interface Box { x0: number; y0: number; x1: number; y1: number }

const r3 = (v: number) => Math.round(v * 1000) / 1000;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** A PDF page whose slide can change size. A book's page can't: it has a notes margin of its own. */
export const isSlide = (d: Pick<SectionData, "pdf" | "margin">) => !!d.pdf && !d.margin;
/** Whether the slide is on the left half of the page. */
export const onLeftHalf = (d: Pick<SectionData, "pdf" | "margin">) => isSlide(d) && pdfWidth(d.pdf!) < PAGE_WIDTH;

/** The sizes of a notebook's slides: this page's (null when it isn't one), and all of theirs when they agree. Undefined without slides. */
export function slideHalves(sections: { data: SectionData }[], current: { data: SectionData }) {
  const sizes = new Set(sections.filter((s) => isSlide(s.data)).map((s) => onLeftHalf(s.data)));
  if (!sizes.size) return undefined;
  return { page: isSlide(current.data) ? onLeftHalf(current.data) : null, all: sizes.size === 1 ? [...sizes][0] : null };
}

function boxOf(row: Row): Box | null {
  if (row.kind === "stroke") {
    const { pts } = row.data as StrokeData;
    if (!pts || pts.length < 2) return null;
    const b = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
    for (let i = 0; i + 1 < pts.length; i += STROKE_STRIDE) {
      b.x0 = Math.min(b.x0, pts[i]); b.x1 = Math.max(b.x1, pts[i]);
      b.y0 = Math.min(b.y0, pts[i + 1]); b.y1 = Math.max(b.y1, pts[i + 1]);
    }
    return b;
  }
  if (row.kind === "image") {
    const d = row.data as ImageData;
    return { x0: d.x, y0: d.y, x1: d.x + d.w, y1: d.y + d.h };
  }
  if (row.kind === "textbox") {
    const d = row.data as TextBoxData;
    return { x0: d.x, y0: d.y, x1: d.x + d.w, y1: d.y + d.fontSize * 1.4 };
  }
  return null;
}

/** On a slide of this size: centred on it, and not running out past its side. */
const isOn = (b: Box, w: number, h: number) => (b.x0 + b.x1) / 2 < w && (b.y0 + b.y1) / 2 < h && b.x1 <= w + SLOP;

/**
 * The page with its slide on the left half, or filling it, and where each of `rows` (the page's live ink,
 * text boxes and pictures) goes. Null when there's nothing to change.
 */
export function slideChange(data: SectionData, rows: Row[], half: boolean): { data: SectionData; moves: Map<string, SlideMove> } | null {
  if (!isSlide(data) || onLeftHalf(data) === half) return null;
  const { width: _w, notesShift, ...pdf } = data.pdf!;
  void _w;
  const w0 = pdfWidth(data.pdf!), h0 = pdf.height;
  const to = slideFrame(w0, h0, half), k = to.width / w0;
  const boxes = rows.flatMap((r) => { const b = boxOf(r); return b ? [{ id: r.id, b }] : []; });
  const off = boxes.filter(({ b }) => !isOn(b, w0, h0));
  let dx = 0, dy = 0;
  if (off.length && !half) {
    // Notes beside the slide go under it, from the left edge. Ones already under it stay under it.
    const beside = off.some(({ b }) => b.y0 < h0);
    dx = beside ? -clamp(Math.floor(Math.min(...off.map(({ b }) => b.x0))), 0, HALF) : 0;
    dy = beside ? to.height : to.height - h0;
  } else if (off.length) {
    // Back where they were beside the slide, if they still fit; else beside it when they're narrow
    // enough, or under it.
    const fits = (x: number, y: number) => off.every(({ b }) => {
      const s = { x0: b.x0 + x, y0: b.y0 + y, x1: b.x1 + x, y1: b.y1 + y };
      return s.x0 >= -SLOP && s.x1 <= PAGE_WIDTH + SLOP && s.y0 >= -SLOP && !isOn(s, to.width, to.height);
    });
    if (notesShift && fits(-notesShift[0], -notesShift[1])) [dx, dy] = [-notesShift[0], -notesShift[1]];
    else if (off.every(({ b }) => b.x1 <= HALF + SLOP)) [dx, dy] = [HALF, -h0];
    else dy = to.height - h0;
  }
  const outside = new Set(off.map(({ id }) => id));
  const moves = new Map(boxes.map(({ id }) => [id, outside.has(id) ? { k: 1, dx, dy } : { k, dx: 0, dy: 0 }]));
  return {
    data: {
      ...data, minHeight: to.minHeight,
      pdf: { ...pdf, height: to.height, ...(half ? { width: to.width } : {}), ...(!half && off.length ? { notesShift: [dx, dy] as [number, number] } : {}) },
    },
    moves,
  };
}

/** A stroke, text box or picture at its new place and size. */
export function movedBy<D extends StrokeData | TextBoxData | ImageData>(kind: Entity["kind"], data: D, { k, dx, dy }: SlideMove): D {
  const x = (v: number) => r3(v * k + dx), y = (v: number) => r3(v * k + dy);
  if (kind === "stroke") {
    const d = data as StrokeData, pts = d.pts.slice();
    for (let i = 0; i + 1 < pts.length; i += STROKE_STRIDE) { pts[i] = x(pts[i]); pts[i + 1] = y(pts[i + 1]); }
    if (k === 1) return { ...d, pts } as D;
    // The iPad's own copy of the stroke stays as it was drawn, with how much it's been scaled since.
    const { pkScale = 1, ...rest } = d, scale = r3(pkScale * k);
    return { ...rest, pts, size: r3(d.size * k), ...(d.pk && scale !== 1 ? { pkScale: scale } : {}) } as D;
  }
  const at = { ...data, x: x((data as ImageData).x), y: y((data as ImageData).y) };
  if (k === 1) return at;
  if (kind === "image") return { ...at, w: r3((data as ImageData).w * k), h: r3((data as ImageData).h * k) };
  return { ...at, w: r3((data as TextBoxData).w * k), fontSize: r3((data as TextBoxData).fontSize * k) };
}
