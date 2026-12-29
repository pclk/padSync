// The geometry of a section's printed content as laid out in this document (native app plan
// §6.2, steps 4.3 and 4.4): heights, each block's top, what a finger can do where (reveals, links,
// folds, sources) and the text line by line. It travels with the section's canonical artifact (the
// vector PDF of the same layout, worker/src/api/artifacts.ts), so a device drawing that PDF knows
// where everything is without laying the page out itself.
//
// Run in the renderer page the producers load (ios/renderer, drawn by the iPad's WebKit until
// Phase 12 and by the Mac app), after the section has rendered and settled. Coordinates are section
// units from the section's top left.

import { measureSpacing } from "./lesson-blocks";

export interface GeometryAction { kind: string; x: number; y: number; w: number; h: number; data?: Record<string, unknown> }
export interface GeometryText { x: number; y: number; w: number; h: number; t: string }
export interface ArtifactGeometry {
  v: 1;
  producer: string;
  width: number;
  contentHeight: number;
  snapshotHeight: number;
  blocks: { i: number; y: number; h: number }[];
  actions: GeometryAction[];
  text: GeometryText[];
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A rect relative to `origin`, rounded to hundredths of a unit (`unit`: pixels to one, on a zoomed page). */
export function rel(r: DOMRect, origin: DOMRect, unit = 1) {
  return { x: round((r.left - origin.left) / unit), y: round((r.top - origin.top) / unit), w: round(r.width / unit), h: round(r.height / unit) };
}

/** Whether an element is inside a closed drop-down, which the page's PDF doesn't draw. Browsers that hide
 *  one with content-visibility still give what's in it a place, over what comes after it. */
export function folded(el: Element): boolean {
  for (let d = el.closest("details:not([open])"); d; d = d.parentElement?.closest("details:not([open])") ?? null) {
    if (!d.querySelector(":scope > summary")?.contains(el)) return true;
  }
  return false;
}

/** Whether a drop-down's line is laid out as a full-height row (globals.css), which draws like a button: no dots after it. */
export const isRow = (summary: Element) => !summary.closest("[data-compact]") && !!summary.parentElement?.matches("details:not([open]):not(.your-questions), details[data-fold]:not(.your-questions)");

export const NOWHERE = { x: 0, y: 0, w: 0, h: 0 };

/** Each text node's lines: the node's words grouped by the line box each one landed on. */
export function textLines(root: Element, origin: DOMRect, out: GeometryText[], limit: number, unit = 1) {
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const range = root.ownerDocument.createRange();
  for (let node = walker.nextNode() as Text | null; node && out.length < limit; node = walker.nextNode() as Text | null) {
    const text = node.data;
    if (!text.trim()) continue;
    const parent = node.parentElement;
    if (!parent || parent.closest("[data-reveal-card], style, script, [aria-hidden='true'] .katex-mathml, .katex-mathml") || folded(parent)) continue;
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
    if (!rects.length) continue;
    if (rects.length === 1) {
      out.push({ ...rel(rects[0], origin, unit), t: text.replace(/\s+/g, " ").trim() });
      continue;
    }
    // Wrapped across lines: put each word on the line box its own rect sits in.
    const lines = rects.map((r) => ({ r, words: [] as string[] }));
    const re = /\S+/g;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      range.setStart(node, m.index);
      range.setEnd(node, m.index + m[0].length);
      const wr = range.getBoundingClientRect();
      const mid = wr.top + wr.height / 2;
      const line = lines.find((l) => mid >= l.r.top && mid <= l.r.bottom) ?? lines[lines.length - 1];
      line.words.push(m[0]);
    }
    for (const l of lines) if (l.words.length) out.push({ ...rel(l.r, origin, unit), t: l.words.join(" ") });
  }
}

/** The data-* attributes of an element, as action data. */
function dataOf(el: Element): Record<string, string> {
  const out: Record<string, string> = {};
  for (const a of [...el.attributes]) if (a.name.startsWith("data-")) out[a.name.slice(5)] = a.value;
  return out;
}

/**
 * Measures the rendered section: `section` is the page element (PAGE_WIDTH wide), `content` the
 * content column, `blocksRoot` the element whose element children are the blocks in order (the
 * header, marked `data-section-header`, is skipped).
 */
export function measureGeometry(opts: {
  producer: string;
  section: Element;
  content: Element;
  blocksRoot: Element;
  snapshotHeight: number;
  textLimit?: number;
}): ArtifactGeometry {
  const origin = opts.section.getBoundingClientRect();
  const blocks: ArtifactGeometry["blocks"] = [];
  const blockEls = [...opts.blocksRoot.children].filter((el) => !el.hasAttribute("data-section-header") && el.tagName !== "STYLE");
  blockEls.forEach((el, i) => {
    const r = rel(el.getBoundingClientRect(), origin);
    blocks.push({ i, y: r.y, h: r.h });
  });
  const blockOf = (el: Element) => blockEls.findIndex((b) => b.contains(el));
  const actions: GeometryAction[] = [];
  const nth = new Map<number, number>();
  for (const el of opts.section.querySelectorAll("[data-reveal]")) {
    const block = blockOf(el);
    const n = nth.get(block) ?? 0;
    nth.set(block, n + 1);
    actions.push({ kind: "reveal", ...rel(el.getBoundingClientRect(), origin), data: { block, n, label: (el.textContent ?? "").replace(/^(Show|Hide)\s+/, "") } });
  }
  for (const el of opts.section.querySelectorAll("a[href]")) {
    const href = el.getAttribute("href") ?? "";
    if (!href || href.startsWith("javascript:") || folded(el)) continue;
    for (const r of el.getClientRects()) actions.push({ kind: "link", ...rel(r, origin), data: { href, ...dataOf(el), block: blockOf(el) } });
  }
  // HTML pages: folds, sources, clips and other marked controls keep their data for the device. One in
  // a closed drop-down is kept without a size, so the nth fold here is the page's nth (page-opening.ts).
  for (const el of opts.section.querySelectorAll("summary, [data-source], [data-clip], [data-cite], [data-sheet], [data-concept]")) {
    const kind = el.tagName === "SUMMARY" ? "fold" : el.hasAttribute("data-clip") ? "clip" : el.hasAttribute("data-cite") || el.hasAttribute("data-source") ? "source" : el.hasAttribute("data-sheet") ? "sheet" : "concept";
    // A fold's hidden part isn't in the PDF (it's drawn closed): its text travels with the action.
    const details = el.tagName === "SUMMARY" ? el.parentElement : null;
    const hidden = details ? [...details.childNodes].filter((n) => n !== el).map((n) => n.textContent ?? "").join(" ").replace(/\s+/g, " ").trim().slice(0, 4000) : undefined;
    actions.push({ kind, ...(folded(el) ? NOWHERE : rel(el.getBoundingClientRect(), origin)), data: { ...dataOf(el), text: (el.textContent ?? "").trim().slice(0, 300), block: blockOf(el), ...(hidden ? { body: hidden } : {}), ...(details && isRow(el) ? { row: true } : {}) } });
  }
  // A Reference page's problems (FT-036): each device finds its sheet page by the wording and puts
  // "Work on it on its sheet" in the problem's corner (src/lib/reference-practice.ts).
  for (const el of opts.section.querySelectorAll<HTMLElement>(".problem[data-unit]")) {
    if (folded(el)) continue;
    const question = [...el.querySelectorAll(":scope > blockquote, :scope > figure blockquote, :scope > p:not(.qtitle):not(.cite)")].map((x) => x.textContent ?? "").join("\n").trim();
    actions.push({ kind: "problem", ...rel(el.getBoundingClientRect(), origin), data: { unit: el.dataset.unit, title: el.querySelector(".qtitle")?.textContent?.trim() ?? "", text: question.slice(0, 4000), block: blockOf(el) } });
  }
  actions.push(...measureSpacing(opts.content, origin).slice(0, Math.max(0, 5000 - actions.length)));
  const text: GeometryText[] = [];
  textLines(opts.content, origin, text, opts.textLimit ?? 20_000);
  return {
    v: 1,
    producer: opts.producer,
    width: round(origin.width),
    contentHeight: round((opts.content as HTMLElement).offsetHeight),
    snapshotHeight: Math.ceil(opts.snapshotHeight),
    blocks,
    actions,
    text,
  };
}
