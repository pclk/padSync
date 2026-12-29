import type { GeometryAction } from "./artifact-geometry";
import type { Divider } from "./lesson-spacing";
import { foldKeys } from "./page-opening";

/** The direct children of a lesson are the units the writer produced. Keep a question,
 *  its hint and answer, and any image inside a book excerpt together. */
function blocks(root: Element) {
  const body = root.querySelector("[data-html-page] > div");
  if (!body) return [];
  const parent = body.children.length === 1 && body.firstElementChild!.matches("section, article") ? body.firstElementChild! : body;
  return [...parent.children].filter((el): el is HTMLElement => el instanceof HTMLElement && !el.matches("style,script,[data-fold-moved],[data-fold-lead]"));
}

function keys(els: HTMLElement[]) {
  return foldKeys(els.map(el => "space/" + (el.dataset.unit || el.textContent?.trim().slice(0, 160) || el.tagName)));
}

/** Store the cut in the gap, never through content. A heading travels with what it introduces. */
export function measureSpacing(root: Element, origin: DOMRect, unit = 1): GeometryAction[] {
  const els = blocks(root), ids = keys(els), out: GeometryAction[] = [];
  let last = 0, bottom = 0, headed = true;
  els.forEach((el, i) => {
    const box = el.getBoundingClientRect();
    if (!box.height || !box.width) return;
    const top = (box.top - origin.top) / unit, y = Math.round((bottom + top) * 50) / 100;
    if (!headed && top >= bottom && y >= last + 48 && !el.matches(".srcs, .made, [data-study-questions]")) {
      out.push({ kind: "spacing", x: 0, w: 0, h: 0, y, data: { key: ids[i] } });
      last = y;
    }
    bottom = Math.max(bottom, (box.bottom - origin.top) / unit);
    headed = el.matches("h1,h2,h3,h4,h5,h6,.crumbs,.label");
  });
  // Distinguish a measured single block from an older PDF with no measurements.
  if (els.length && !out.length) out.push({ kind: "spacing", x: 0, w: 0, h: 0, y: 0 });
  return out;
}

/** Translate live blocks by the same cumulative distance as PDF slices. Inserting spacer
 *  elements would disturb collapsed margins and author selectors such as :nth-child. */
export function spaceBlocks(root: HTMLElement, dividers: Divider[]) {
  if (!root.hasAttribute("data-spaced") && !dividers.some(d => d.space)) return;
  const els = blocks(root), ids = keys(els), spaces = new Map(dividers.map(d => [d.blockKey ?? d.key, d.space]));
  let dy = 0;
  els.forEach((el, i) => {
    dy += spaces.get(ids[i]) ?? 0;
    if (dy) {
      if (el.dataset.beforeSpacing === undefined) el.dataset.beforeSpacing = el.style.translate;
      el.style.translate = `0 ${dy}px`;
    } else if (el.dataset.beforeSpacing !== undefined) {
      el.style.translate = el.dataset.beforeSpacing;
      delete el.dataset.beforeSpacing;
    }
  });
  root.toggleAttribute("data-spaced", !!dy);
  // The printed column clips overflow, so the extra height must be inside it.
  const column = root.querySelector<HTMLElement>("[data-html-page]");
  if (!column) return;
  if (column.dataset.beforeSpacing !== undefined) {
    column.style.paddingBottom = column.dataset.beforeSpacing;
    delete column.dataset.beforeSpacing;
  }
  if (dy) {
    column.dataset.beforeSpacing = column.style.paddingBottom;
    column.style.paddingBottom = (parseFloat(getComputedStyle(column).paddingBottom) || 0) + dy + "px";
  }
}
