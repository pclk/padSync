import { cachedPath, hasCachedPath, seedPath } from "@/ink/render";
import { dataBox, unionBox } from "@/ink/geometry";
import { pageOf, type InkBox, type PageOpening } from "./page-opening";
import { STROKE_STRIDE, type ImageEntity, type StrokeEntity, type TextBoxEntity } from "./types";

// What's written and placed on a page, between where it's kept (on the closed page, or on what one of its
// lines opened) and where it shows with these lines open (page-opening.ts). Everything that draws or edits
// it works on rows as they show, whose parent is the page, and gives them back through `stored` to save
// them. OpenedPage.swift is the same for the iPad and the Mac app.

export type PageRow = StrokeEntity | TextBoxEntity | ImageEntity;

const round = (n: number) => Math.round(n * 100) / 100;
const startX = (r: PageRow) => r.kind === "stroke" ? r.data.pts[0] : r.data.x;
const startOf = (r: PageRow) => (r.kind === "stroke" ? r.data.pts[1] ?? 0 : r.data.y);

/** The row with everything in it `dx`, `dy` further on. */
export function shiftRow<T extends PageRow>(row: T, dx: number, dy: number): T {
  if (!dx && !dy) return row;
  if (row.kind !== "stroke") return { ...row, data: { ...row.data, x: round(row.data.x + dx), y: round(row.data.y + dy) } };
  const pts = row.data.pts.slice();
  for (let i = 0; i < pts.length; i += STROKE_STRIDE) { pts[i] = round(pts[i] + dx); pts[i + 1] = round(pts[i + 1] + dy); }
  return { ...row, data: { ...row.data, pts } };
}

// Rows as shown, by version and how far they moved: a new stroke doesn't move the thousand others again,
// and each keeps its own drawn outline (ink/render.ts goes by id and hlc, so `hlc|dy` is one more version).
const moved = new Map<string, PageRow>();

export class PageInk {
  constructor(readonly section: string, readonly opening: PageOpening | null) {}

  /** The row where it shows, or null when it's folded away. */
  shown<T extends PageRow>(row: T): T | null {
    const own = row.parentId === this.section;
    if (!own && pageOf(row.parentId) !== this.section) return row;
    if (!this.opening) return own ? row : null;
    if (!own && !this.opening.has(row.parentId)) return null;
    const y = startOf(row), at = this.opening.place(own ? "" : row.parentId, y, row.id, undefined, startX(row));
    if (at === null) return null;
    if (own && Math.abs(at - y) < 0.011) return row;
    const dy = round(at - y);
    const version = `${row.hlc}|${dy}`, key = `${row.id}:${version}`, known = moved.get(key);
    if (known) return known as T;
    const out = { ...shiftRow(row, 0, dy), parentId: this.section, hlc: version };
    if (out.kind === "stroke" && row.kind === "stroke" && hasCachedPath(row)) {
      const path = new Path2D();
      path.addPath(cachedPath(row), { f: dy });
      seedPath(out, path);
    }
    if (moved.size > 20000) moved.clear();
    moved.set(key, out);
    return out;
  }

  /** The rows that show, the same array when nothing is open or folded away. */
  all<T extends PageRow>(rows: T[]): T[] {
    if (!this.opening?.isOpen && rows.every((r) => r.parentId === this.section)) return rows;
    return rows.flatMap((r) => this.shown(r) ?? []);
  }

  /** A row as edited where it shows, as it's kept. */
  stored<T extends PageRow>(row: T): T {
    if (row.parentId !== this.section) return row;
    const kept = { ...row, hlc: row.hlc.split("|")[0] };
    if (!this.opening) return kept;
    const y = startOf(row), at = this.opening.locate(y, row.id, startX(row));
    const dy = Math.abs(at.y - y) < 0.011 ? 0 : round(at.y - y);
    return { ...shiftRow(kept, 0, dy), ...(at.owner ? { parentId: at.owner } : {}) };
  }
}

/** Where rows are as they show, for PageOpening's `toggled`. `heights`: text boxes' as laid out. */
export function inkBoxes(rows: PageRow[], heights?: Map<string, number>): InkBox[] {
  return rows.map((r) => {
    if (r.kind === "stroke") {
      const b = dataBox(r.data);
      return { id: r.id, x0: b.minX, y0: b.minY, x1: b.maxX, y1: b.maxY, start: startOf(r) };
    }
    const h = r.kind === "image" ? r.data.h : heights?.get(r.id) ?? r.data.fontSize * 1.6;
    return { id: r.id, x0: r.data.x, y0: r.data.y, x1: r.data.x + r.data.w, y1: r.data.y + h, start: r.data.y };
  });
}

/** A page's strokes for a picture of the handwriting alone: the page's own, then what's written on each of
 *  the things its lines opened, one under the other. */
export function stackedInk(sectionId: string, strokes: StrokeEntity[]): StrokeEntity[] {
  const own = strokes.filter((s) => s.parentId === sectionId);
  if (own.length === strokes.length) return strokes;
  const out = [...own];
  for (const parent of [...new Set(strokes.map((s) => s.parentId))].filter((p) => p !== sectionId).sort()) {
    const ink = strokes.filter((s) => s.parentId === parent);
    const bottom = unionBox(out.map((s) => dataBox(s.data)))?.maxY, top = unionBox(ink.map((s) => dataBox(s.data)))?.minY ?? 0;
    out.push(...ink.map((s) => { const dy = bottom === undefined ? 0 : round(bottom + 80 - top); return { ...shiftRow(s, 0, dy), hlc: `${s.hlc}|${dy}` }; }));
  }
  return out;
}

// Which of a page's lines are open in an element that shows it, for a picture of that element (export.ts).
const onElement = new WeakMap<Element, PageInk>();
export const setPageInk = (el: Element, ink: PageInk) => void onElement.set(el, ink);
export const pageInkOf = (el: Element) => onElement.get(el);
