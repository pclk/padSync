import { folded, isRow, NOWHERE, rel, textLines, type ArtifactGeometry, type GeometryText } from "./artifact-geometry";
import { measureSpacing, spaceBlocks } from "./lesson-blocks";
import { foldKeys, type SheetFold } from "./page-opening";

// A page's drop-downs opened in the page (page-opening.ts). `wrapFolds` puts what each one holds in one
// box, so it's the same height wherever the page is laid out, and `openSheet` lays the page out with all
// of them open: the fold sheet, printed to one PDF beside the page's own, which the iPad and the Mac app
// cut what a line holds out of. The browser opens the lines of the page it shows (SectionView.tsx).

/** How far in from the page's edge a book's pages start when they take its whole width (globals.css). */
const WIDE_X = 38;

const summaryOf = (d: Element) => d.querySelector<HTMLElement>(":scope > summary");
const foldsUnder = (root: ParentNode) => [...root.querySelectorAll("summary")].map((s) => s.parentElement).filter((d): d is HTMLDetailsElement => d?.tagName === "DETAILS");
const movedAround = (d: Element) => d.closest("[data-fold-moved]");
/** The page's drop-downs, in the closed page's order: what one holds follows it, wherever that is now. */
export function pageFolds(root: Element): HTMLDetailsElement[] {
  const all = foldsUnder(root);
  if (!root.querySelector("[data-fold-moved]")) return all;
  const within = (box: Element | null): HTMLDetailsElement[] => all.filter((d) => movedAround(d) === box).flatMap((d) => {
    const key = d.getAttribute("data-fold"), body = key && bodyOf(root, key);
    return [d, ...(body && body.hasAttribute("data-fold-moved") ? within(body) : [])];
  });
  return within(null);
}
export const foldTitle = (d: Element) => (summaryOf(d)?.textContent ?? "").trim().slice(0, 300);
const isWide = (d: Element) => d.matches(".book-pages");
const isGold = (d: Element) => isWide(d) || !!d.closest(".book");

/**
 * Puts what each drop-down holds in a box of its own (`[data-fold-body]`), beside its summary. One in a
 * row of columns has its box after the row instead: what it holds then has the page's width to itself
 * and nothing beside it moves. Closed, the page is laid out exactly as before. One that starts open is
 * part of the page and left as it is.
 */
export function wrapFolds(root: Element) {
  // What a drop-down that's gone (a refilled "Your questions" slot's) had moved after its row.
  for (const b of root.querySelectorAll("[data-fold-moved]")) if (!root.querySelector(`details[data-fold="${CSS.escape(b.getAttribute("data-fold-body")!)}"]`)) b.remove();
  const all = pageFolds(root), keys = foldKeys(all.map(foldTitle));
  all.forEach((d, n) => {
    if (d.hasAttribute("data-fold") || d.open) return;
    d.setAttribute("data-fold", keys[n]);
    const body = d.ownerDocument.createElement("div");
    body.setAttribute("data-fold-body", keys[n]);
    if (isWide(d)) body.setAttribute("data-wide", "");
    if (isGold(d)) body.setAttribute("data-gold", "");
    const summary = summaryOf(d);
    body.append(...[...d.childNodes].filter((c) => c !== summary));
    d.append(body);
  });
}

/** The row of columns a drop-down is in, whose other columns would be stretched by it, or null. A slot
 *  filled at a set height (your-questions.ts) is like one: what it holds goes under it. */
function rowAround(d: Element, root: Element): Element | null {
  let row: Element | null = null;
  for (let e = d.parentElement; e && e !== root && !e.hasAttribute("data-fold-body"); e = e.parentElement) {
    if (e.hasAttribute("data-study-questions") || /^(inline-)?(grid|flex)$|^table/.test(getComputedStyle(e).display)) row = e;
  }
  return row;
}

/** Opens drop-downs of a wrapped page, by key; the rest are closed. `lead`: room left above what one holds. */
export function setOpen(root: Element, open: (key: string) => boolean, lead: (key: string) => number = () => 0) {
  const folds = pageFolds(root).filter((d) => d.hasAttribute("data-fold")), order = folds.map((d) => d.getAttribute("data-fold")!);
  for (const d of folds) {
    const key = d.getAttribute("data-fold")!, body = bodyOf(root, key), now = open(key);
    if (!now) leadAbove(root, key, 0);
    if (now && !d.open) {
      d.open = true;
      const row = rowAround(d, root);
      if (row && body) {
        // After what the ones before it in the page hold.
        let after: Element = row;
        for (let e = row.nextElementSibling; e?.matches("[data-fold-moved], [data-fold-lead]"); e = e.nextElementSibling) {
          if (order.indexOf(e.getAttribute("data-fold-body") ?? e.getAttribute("data-fold-lead")!) < order.indexOf(key)) after = e;
        }
        body.setAttribute("data-fold-moved", "");
        after.after(body);
      }
      // Across the page from its own edge, wherever the line is in the column.
      if (body?.hasAttribute("data-wide")) {
        body.style.removeProperty("--fold-x");
        body.style.setProperty("--fold-x", `${Math.round((WIDE_X - xIn(root, body)) * 100) / 100}px`);
      }
    } else if (!now && d.open) {
      d.open = false;
      if (body?.hasAttribute("data-fold-moved")) {
        body.removeAttribute("data-fold-moved");
        d.append(body);
      }
    }
    if (now && body) leadAbove(root, key, lead(key), body);
  }
}

function leadAbove(root: Element, key: string, height: number, body?: Element) {
  const at = root.querySelector<HTMLElement>(`[data-fold-lead="${CSS.escape(key)}"]`);
  if (!height) return at?.remove();
  if (!body) return;
  const room = at ?? body.ownerDocument.createElement("div");
  room.setAttribute("data-fold-lead", key);
  room.style.height = `${height}px`;
  if (!at) body.before(room);
}

export const bodyOf = (root: Element, key: string) => root.querySelector<HTMLElement>(`[data-fold-body="${CSS.escape(key)}"]`);

/** The page's own box, and the pixels to one of its units (the notebook's zoom; 1 in the renderer). */
function pageBox(root: Element) {
  const page = root.closest("section") ?? root, box = page.getBoundingClientRect();
  return { box, unit: box.width / (page as HTMLElement).offsetWidth || 1 };
}

/** How far in the page something starts, in its units. */
function xIn(root: Element, el: Element) {
  const { box, unit } = pageBox(root);
  return (el.getBoundingClientRect().left - box.left) / unit;
}

/** Where the first words of an element start. */
function wordsX(el: Element): number {
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  return ([...range.getClientRects()].find((r) => r.width > 0) ?? el.getBoundingClientRect()).left;
}

/** Lays the page out with every drop-down open, its markers left out (the apps draw them open or closed). */
export function openSheet(root: HTMLElement) {
  spaceBlocks(root, []);
  wrapFolds(root);
  setOpen(root, () => true);
  for (const d of root.querySelectorAll("details[data-fold]")) {
    const s = summaryOf(d)!, x = wordsX(s);
    s.style.listStyle = "none";
    const mark = Math.max(0, x - wordsX(s));
    s.style.paddingLeft = `${parseFloat(getComputedStyle(s).paddingLeft) + mark}px`;
    s.dataset.mark = String(Math.round(mark * 100) / 100);
  }
}

const hex = (colour: string) => {
  const c = /rgba?\((\d+)[, ]+(\d+)[, ]+(\d+)/.exec(colour);
  return c ? `#${c.slice(1, 4).map((x) => Number(x).toString(16).padStart(2, "0")).join("")}` : undefined;
};

const round = (n: number) => Math.round(n * 100) / 100;

/** The page number a book's page says it is: "§1.2, p. 23" is 23. */
const printed = (figure: Element) => /p\.\s*([\w-]+)\s*$/.exec(figure.querySelector("figcaption")?.textContent ?? figure.querySelector("img")?.getAttribute("alt") ?? "")?.[1]
  ?? figure.getAttribute("data-source-page") ?? "";

/** Where each open drop-down of the page is and what it opened, by its place among the page's. */
export function measureFolds(root: Element): (SheetFold | undefined)[] {
  const { box: page, unit } = pageBox(root), top = page.top;
  const all = pageFolds(root);
  return all.map((d) => {
    const key = d.getAttribute("data-fold"), body = key ? bodyOf(root, key) : null;
    if (!key || !body || !d.open) return undefined;
    const box = body.getBoundingClientRect(), s = summaryOf(d)!;
    const outer = d.parentElement?.closest("[data-fold-body]")?.getAttribute("data-fold-body");
    const up = outer ? all.findIndex((x) => x.getAttribute("data-fold") === outer) : -1;
    const pages = isWide(d) ? [...body.querySelectorAll("figure")].map((f) => ({ p: printed(f), y: round((f.getBoundingClientRect().top - box.top) / unit) })).filter((x) => x.p) : [];
    return {
      key, y: round((box.top - top) / unit), h: round(box.height / unit), up: up < 0 ? null : up,
      ...(isWide(d) ? { wide: true } : {}), ...(isGold(d) ? { gold: true } : {}),
      mark: Number(s.dataset.mark ?? 0), color: hex(getComputedStyle(s).color), ...(pages.length ? { pages } : {}),
    };
  });
}

/** The sheet's geometry: the page's as laid out open, with what each drop-down holds on its action. */
export function sheetGeometry(measured: ArtifactGeometry, root: Element): ArtifactGeometry {
  // Measured in the order they're in now; kept in the page's, which the nth is counted in.
  const found = foldsUnder(root), was = measured.actions.filter((a) => a.kind === "fold"), folds = measureFolds(root);
  const inOrder = pageFolds(root).map((d, n) => {
    const a = was[found.indexOf(d)], data = { ...a.data };
    // Its text is on the sheet itself.
    delete data.body;
    return { ...a, data: folds[n] ? { ...data, fold: folds[n] } : data };
  });
  let n = 0;
  return { ...measured, actions: measured.actions.map((a) => (a.kind === "fold" ? inOrder[n++] ?? a : a)) };
}

/** The lines of a page shown here (the browser's), as laid out now: only what PageOpening goes by. */
export function lineGeometry(root: HTMLElement): ArtifactGeometry {
  const { box, unit } = pageBox(root), text: GeometryText[] = [];
  const actions = foldsUnder(root).map((d) => {
    const s = summaryOf(d);
    // One that started open is part of the page: there's no line to press.
    if (!s || folded(s) || (d.open && !d.hasAttribute("data-fold"))) return { kind: "fold", ...NOWHERE, data: { text: foldTitle(d) } };
    textLines(s, box, text, 5000, unit);
    return { kind: "fold", ...rel(s.getBoundingClientRect(), box, unit), data: { text: foldTitle(d), ...(isRow(s) ? { row: true } : {}) } };
  });
  const problems = [...root.querySelectorAll(".problem[data-unit]")].filter((el) => !folded(el))
    .map((el) => ({ kind: "problem", ...rel(el.getBoundingClientRect(), box, unit) }));
  return { v: 1, producer: "", width: 0, contentHeight: root.offsetHeight, snapshotHeight: root.offsetHeight, blocks: [], actions: [...actions, ...problems, ...measureSpacing(root, box, unit)], text };
}

/** The same with its lines all closed, and all open. It leaves them closed. */
export function measureLines(root: HTMLElement): { closed: ArtifactGeometry; sheet: ArtifactGeometry } {
  spaceBlocks(root, []);
  wrapFolds(root);
  setOpen(root, () => true);
  const sheet = sheetGeometry(lineGeometry(root), root);
  setOpen(root, () => false);
  return { closed: lineGeometry(root), sheet };
}

/** A page's fold sheet as this browser lays it out: its geometry, and the page itself with every line open. */
export interface LiveSheet { geometry: ArtifactGeometry; page: HTMLElement }

/** Made from the page's own HTML, kept out of sight behind another device's artifact of it. It leaves the
 *  page's lines closed. */
export function liveSheet(root: HTMLElement): LiveSheet {
  openSheet(root);
  const geometry = sheetGeometry(lineGeometry(root), root), page = root.cloneNode(true) as HTMLElement;
  page.removeAttribute("style");
  for (const s of root.querySelectorAll<HTMLElement>("summary[data-mark]")) { s.style.removeProperty("list-style"); s.style.removeProperty("padding-left"); delete s.dataset.mark; }
  setOpen(root, () => false);
  return { geometry, page };
}
