import { nanoid } from "nanoid";
import { tex } from "./markdown";
import { renderMarkdown } from "./markdown";
import { MARGIN_PX, PAPER, sheetsPdf, type Paper } from "./print-sheets";
import { updateData } from "./store";
import type { FolderData, ReferenceSheetConfig, SheetItem } from "./types";

// A compact exam reference sheet (FT-039): formulas, snippets and lassoed figures from the course,
// laid out in columns on A4 or Letter, within the course's page limit (a double-sided sheet is 2).
// The layout is measured; if it doesn't fit, export refuses rather than spill onto another page —
// Auto-fit tightens the type, adds a column, shrinks figures, never below readable floors. The
// draft is kept on the course (it syncs), to add to over several sessions and to sit a timed
// paper with (FT-023).

export type { ReferenceSheetConfig, SheetItem };
export const FONT_FLOOR_PT = 6.5;
export const FIGURE_FLOOR_PX = 90;

export const newSheet = (courseId: string, title: string, maxPages = 2): ReferenceSheetConfig =>
  ({ courseId, title, paper: "a4", orientation: "portrait", maxPages, columns: 2, fontSizePt: 9, marginMm: 10, figureScale: 1, items: [] });

/** An item before it has an id (each kind keeps its own fields). */
export type NewSheetItem = SheetItem extends infer T ? (T extends SheetItem ? Omit<T, "id"> : never) : never;
export function addItem(c: ReferenceSheetConfig, item: NewSheetItem): ReferenceSheetConfig {
  return { ...c, items: [...c.items, { ...item, id: nanoid(8) } as SheetItem] };
}
export const removeItem = (c: ReferenceSheetConfig, id: string): ReferenceSheetConfig => ({ ...c, items: c.items.filter((i) => i.id !== id) });
export function moveItem(c: ReferenceSheetConfig, id: string, by: number): ReferenceSheetConfig {
  const i = c.items.findIndex((x) => x.id === id), j = Math.max(0, Math.min(c.items.length - 1, i + by));
  if (i < 0 || i === j) return c;
  const items = [...c.items];
  items.splice(j, 0, items.splice(i, 1)[0]);
  return { ...c, items };
}

/** Saves the draft on the course. */
export const saveSheet = (c: ReferenceSheetConfig) => updateData<FolderData>(c.courseId, (d) => ({ ...d, course: d.course ? { ...d.course, referenceSheet: c } : d.course }));

/** A page's size in CSS px, turned for landscape. */
export function pageSize(c: Pick<ReferenceSheetConfig, "paper" | "orientation">) {
  const p = PAPER[c.paper as Paper];
  return c.orientation === "landscape" ? { w: p.h, h: p.w } : { w: p.w, h: p.h };
}
const inner = (c: ReferenceSheetConfig) => { const s = pageSize(c); const m = (c.marginMm / 25.4) * 96; return { w: s.w - 2 * m, h: s.h - 2 * m, margin: m }; };
export const columnWidth = (c: ReferenceSheetConfig) => (inner(c).w - (c.columns - 1) * 10) / c.columns;

/** How tall an item is in a column (px). The builder measures the real rendering; this estimates it. */
export type Measure = (item: SheetItem, c: ReferenceSheetConfig) => number;
export const estimate: Measure = (item, c) => {
  const line = c.fontSizePt * (96 / 72) * 1.3, perLine = Math.max(10, Math.floor(columnWidth(c) / (c.fontSizePt * 0.62)));
  const title = item.title ? line : 0;
  if (item.kind === "formula") return title + line * 2 + 6;
  if (item.kind === "text") return title + Math.ceil(item.markdown.length / perLine + item.markdown.split("\n").length - 1) * line + 6;
  const w = Math.min(columnWidth(c), item.width * c.figureScale);
  return title + Math.max(FIGURE_FLOOR_PX, (item.height * w) / item.width) + (item.caption ? line : 0) + 6;
};

export interface SheetLayout { pages: SheetItem[][][]; overflow: SheetItem[]; fits: boolean }

/** Fills columns top to bottom, pages in turn; what doesn't fit in `maxPages` is the overflow. */
export function layoutSheet(c: ReferenceSheetConfig, measure: Measure = estimate): SheetLayout {
  const h = inner(c).h;
  const pages: SheetItem[][][] = [];
  const overflow: SheetItem[] = [];
  let col: SheetItem[] | null = null, used = 0;
  for (const item of c.items) {
    const ih = Math.min(h, measure(item, c));
    if (!col || used + ih > h) {
      const page = pages.at(-1);
      if (!page || page.length === c.columns) { if (pages.length === c.maxPages) { overflow.push(item); continue; } pages.push([]); }
      col = [];
      pages.at(-1)!.push(col);
      used = 0;
    }
    col.push(item);
    used += ih;
  }
  return { pages, overflow, fits: !overflow.length };
}

/** The densest readable settings that fit, tried gently first; null if none do (trim it). */
export function computeAutoFit(c: ReferenceSheetConfig, measure: Measure = estimate): ReferenceSheetConfig | null {
  if (layoutSheet(c, measure).fits) return c;
  for (let font = c.fontSizePt; font >= FONT_FLOOR_PT; font -= 0.5) {
    for (let columns = c.columns as number; columns <= 4; columns++) {
      for (const figureScale of [c.figureScale, 0.8, 0.65, 0.5].filter((x) => x <= c.figureScale)) {
        const next = { ...c, fontSizePt: font, columns: columns as ReferenceSheetConfig["columns"], figureScale };
        if (layoutSheet(next, measure).fits) return next;
      }
    }
  }
  return null;
}

/** A formula KaTeX can't read (flagged before export). */
export function formulaError(latex: string): string | null {
  const html = tex(latex, true);
  return html.includes("katex-error") ? (/title="([^"]*)"/.exec(html)?.[1] ?? "Can't read this formula") : null;
}

export class SheetOverflow extends Error {
  constructor(readonly overflow: SheetItem[]) { super(`${overflow.length} item${overflow.length === 1 ? " doesn't" : "s don't"} fit: Auto-fit, or remove some.`); }
}

const itemHtml = (i: SheetItem) => `<div class="rs-item">${i.title ? `<b>${i.title}</b>` : ""}${i.kind === "formula" ? tex(i.latex, true) + (i.note ? `<div class="rs-note">${i.note}</div>` : "") : i.kind === "text" ? renderMarkdown(i.markdown) : `<img src="${i.src}" style="width:100%">${i.caption ? `<div class="rs-note">${i.caption}</div>` : ""}`}</div>`;

/** The sheet's pages as HTML (columns side by side). */
export function sheetPagesHtml(c: ReferenceSheetConfig, layout: SheetLayout): string[] {
  return layout.pages.map((page, n) => `${n === 0 ? `<div class="rs-title">${c.title}</div>` : ""}<div class="rs-cols" style="grid-template-columns:repeat(${c.columns},1fr);font-size:${c.fontSizePt}pt">${page.map((col) => `<div>${col.map(itemHtml).join("")}</div>`).join("")}</div>`);
}

export const SHEET_CSS = ".print-sheet{font-family:system-ui,sans-serif;color:#111}.rs-title{font-weight:600;font-size:10pt;margin-bottom:4px}.rs-cols{display:grid;gap:10px}.rs-item{border-bottom:1px solid #e2e8f0;padding:2px 0 4px;break-inside:avoid}.rs-item img{display:block}.rs-note{color:#475569;font-size:.9em}.rs-item p{margin:2px 0}";

/** The PDF: never more pages than allowed (throws SheetOverflow instead). */
export async function exportReferenceSheetPdf(c: ReferenceSheetConfig, measure: Measure = estimate, capture?: Parameters<typeof sheetsPdf>[3], control?: Parameters<typeof sheetsPdf>[4]): Promise<Blob> {
  const layout = layoutSheet(c, measure);
  if (!layout.fits) throw new SheetOverflow(layout.overflow);
  if (layout.pages.length > c.maxPages) throw new SheetOverflow([]);
  void MARGIN_PX;
  return sheetsPdf(sheetPagesHtml(c, layout), c.paper as Paper, SHEET_CSS, capture, control);
}
