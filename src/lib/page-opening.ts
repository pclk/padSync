import type { ArtifactGeometry, GeometryAction, GeometryText } from "./artifact-geometry";
import { matchCuts, questionRules, REPLY, type Divider } from "./lesson-spacing";
import type { FoldData } from "./types";

// A page with some of its drop-downs open, in the page itself. The page's own layout (its canonical
// artifact) never changes: it's cut at each open line and what the line holds goes in between, taken from
// the page's *fold sheet*, the same page laid out once with every drop-down open (fold-sheet.ts).
//
// So there are two kinds of y. **Stored**: ink on the page is kept where it is on the closed page, and ink
// written on what a line opened is kept with that line (its `fold` row is the parent), from the top of what
// it opened. **Shown**: where that is with these lines open. `place` and `locate` go between the two; every
// editor works in shown coordinates and converts as it reads and saves, so opening a line never rewrites ink.
//
// PageOpening.swift is the same rules for the iPad and the Mac app, held to these by Golden/opening.json.

/** Writing that starts up to this far under a line (an underline, a tail) belongs to the line. */
export const INK_CUT = 3;

export interface FoldRow { id: string; data: FoldData }

export const foldRowId = (sectionId: string, key: string) => `fold-${sectionId}-${key}`;
/** The page something is on, from what it's kept under: the page itself, or one of its `fold` rows. */
export const pageOf = (parentId: string) => /^fold-(.+)-[0-9a-f]{8}-\d+$/.exec(parentId)?.[1] ?? parentId;

/** Each drop-down's key, from the titles in page order: the title's FNV-1a hash and its place among equals. */
export function foldKeys(titles: string[]): string[] {
  const seen = new Map<string, number>();
  return titles.map((t) => {
    let h = 0x811c9dc5;
    for (const b of new TextEncoder().encode(t.replace(/\s+/g, " ").trim())) h = Math.imul(h ^ b, 0x01000193) >>> 0;
    const hash = h.toString(16).padStart(8, "0");
    const n = seen.get(hash) ?? 0;
    seen.set(hash, n + 1);
    return `${hash}-${n}`;
  });
}

/** The fold sheet's artifact is one more beside the page's own, under this revision (PageOpening.swift `FoldSheet`).
 *  2: a tall one with a book's pages came out blank at the top (29 Dec 2026, PageRenderer.swift), and an artifact is
 *  never replaced under its name. */
export async function sheetRevision(page: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`folds:2:${page}`)));
  return [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** What the fold sheet records of a drop-down (its action's `data.fold`). Coordinates are the sheet's. */
export interface SheetFold {
  key: string;
  /** What it holds: from the end of its line to where the page goes on. */
  y: number;
  h: number;
  /** The drop-down it's inside, by its place among the page's, or null. */
  up: number | null;
  /** Laid out across the whole page, over the pad (a book's pages). */
  wide?: boolean;
  gold?: boolean;
  /** The room its marker takes at the start of the line, and its colour. The sheet leaves it out. */
  mark?: number;
  color?: string;
  /** A book's pages, each with its y from `y`. */
  pages?: { p: string; y: number }[];
}

export interface Slice { sheet: boolean; from: number; to: number; top: number }

/** A drop-down's line as shown. */
export interface FoldLine {
  n: number;
  key: string;
  title: string;
  open: boolean;
  x: number; y: number; w: number; h: number;
  /** Where its words end, and the middle of its last line of words. */
  end: number;
  mid: number;
  mark: number;
  color: string;
  gold: boolean;
  wide: boolean;
  /** Drawn from the sheet, which leaves the marker out. */
  bare: boolean;
  /** A full-height row, not a line of small print (isRow, artifact-geometry.ts). */
  row: boolean;
  /** What it opened, when open. */
  top: number;
  height: number;
  pages: { p: string; y: number }[];
}

interface Node {
  n: number;
  fold: SheetFold;
  row?: FoldRow;
  keep: Set<string>;
  open: boolean;
  shown: boolean;
  at: number;
  own: number;
  lead: number;
  total: number;
  top: number;
  children: Node[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;
const isFold = (a: GeometryAction) => a.kind === "fold";
const foldData = (a: GeometryAction) => a.data?.fold as SheetFold | undefined;
const titleOf = (a: GeometryAction) => String(a.data?.text ?? "");

/** Where a line's words end and the middle of its last line, from the text measured on it. */
function words(a: GeometryAction, text: GeometryText[]): { end: number; mid: number } {
  let end = a.x, bottom = -1, mid = a.y + a.h / 2;
  for (const t of text) {
    const m = t.y + t.h / 2;
    if (m < a.y || m > a.y + a.h || t.x < a.x - 1 || t.x > a.x + a.w) continue;
    if (m > bottom + 2) { bottom = m; mid = m; end = t.x + t.w; } else end = Math.max(end, t.x + t.w);
  }
  return { end: r2(end), mid: r2(mid) };
}

// If a summary ends exactly at a divider, its body goes above the blank paper.
const byPlace = (a: Node, b: Node) => a.at - b.at || (a.n < 0 ? Number.MAX_SAFE_INTEGER : a.n) - (b.n < 0 ? Number.MAX_SAFE_INTEGER : b.n);

export class PageOpening {
  /** How much taller the page is than closed. */
  readonly grown: number;
  private readonly top: Node[] = [];
  private readonly pad: Node[] = [];
  private padX = Infinity;
  private readonly nodes: Node[] = [];
  readonly dividers: Divider[];
  private readonly byRow = new Map<string, Node>();
  private readonly strays = new Map<string, FoldRow>();
  private readonly closedFolds: GeometryAction[];
  private readonly sheetFolds: GeometryAction[];

  constructor(readonly closed: ArtifactGeometry, readonly sheet: ArtifactGeometry, private readonly rows: FoldRow[], private readonly column?: number) {
    this.closedFolds = closed.actions.filter(isFold);
    this.sheetFolds = sheet.actions.filter(isFold);
    const byKey = new Map(rows.map((r) => [r.data.key, r]));
    const at = new Map<number, Node>();
    this.sheetFolds.forEach((a, n) => {
      const fold = foldData(a), home = this.closedFolds[n];
      // One that starts open is part of the page. A page laid out with other lines isn't this sheet's.
      if (!fold || !home) return;
      const row = byKey.get(fold.key);
      const node: Node = { n, fold, row, keep: new Set(row?.data.open ? row.data.keep : []), open: !!row?.data.open, shown: false, at: 0, own: 0, lead: row?.data.lead ?? 0, total: 0, top: 0, children: [] };
      at.set(n, node);
      this.nodes.push(node);
      if (row) this.byRow.set(row.id, node);
    });
    for (const node of this.nodes) {
      const up = node.fold.up === null ? undefined : at.get(node.fold.up);
      (up ? up.children : this.top).push(node);
    }
    for (const r of rows) if (!this.byRow.has(r.id)) this.strays.set(r.id, r);
    const measure = (up: Node | null, list: Node[]) => {
      for (const c of list) {
        const a = this.sheetFolds[c.n], starts = this.own(up, list, c.fold.y);
        c.at = r2(up ? starts : this.closedFolds[c.n].y + this.closedFolds[c.n].h + starts - this.own(up, list, a.y + a.h));
        c.own = r2(c.fold.h - c.children.reduce((s, k) => s + k.fold.h, 0));
        measure(c, c.children);
      }
      list.sort(byPlace);
    };
    measure(null, this.top);
    const total = (list: Node[]): number => list.reduce((s, c) => {
      c.total = r2(c.lead + c.own + total(c.children));
      return s + (c.open ? c.total : 0);
    }, 0);
    let grown = total(this.top);
    // The print opens under each summary. Beside it the same height is paper at the end
    // of the question. A last question has no following block to move on the pad.
    const cuts = matchCuts(closed, rows.map(r => r.data));
    const used = new Map<string, number>();
    for (const c of this.top) {
      if (!c.open || !this.reply(c)) { this.pad.push(c); continue; }
      const line = this.closedFolds[c.n];
      this.padX = column ? column - 10 : Math.min(this.padX, line.x + line.w);
      const cut = cuts.find(d => d.at >= c.at);
      if (!cut) continue;
      const { key, at } = cut;
      used.set(key, r2((used.get(key) ?? 0) + c.total));
      // During sync the reply can arrive before its paper. Give the gap its usual identity.
      if (!byKey.has(key)) byKey.set(key, { id: foldRowId(pageOf(c.row!.id), key), data: { key, open: true, at } });
    }
    for (const { key, at } of cuts) {
      const row = byKey.get(key), taken = used.get(key) ?? 0;
      const space = Math.max(taken, row?.data.space ?? 0);
      if (!row || space <= 0 || !Number.isFinite(space)) continue;
      const blank = r2(space - taken);
      const node: Node = { n: -1, fold: { key, y: 0, h: 0, up: null }, row, keep: new Set(row.data.keep), open: true, shown: true, at, own: blank, lead: 0, total: blank, top: 0, children: [] };
      this.top.push(node);
      this.pad.push({ ...node, total: space });
      grown += blank;
      this.byRow.set(row.id, node);
      this.strays.delete(row.id);
    }
    this.top.sort(byPlace);
    this.pad.sort(byPlace);
    this.grown = r2(grown);
    const show = (list: Node[], base: number) => {
      let shift = 0;
      for (const c of list) if (c.open) {
        c.shown = true;
        c.top = r2(base + c.at + shift + c.lead);
        show(c.children, c.top);
        shift += c.total;
      }
    };
    show(this.top, 0);
    const rules = questionRules(closed, cuts);
    this.dividers = cuts.map(({ key, blockKey, at }, i) => {
      const data = byKey.get(key)?.data, y = r2(at + this.shift(this.top, at + 0.01, undefined, 0)), by = rules[i];
      const taken = used.get(key) ?? 0;
      return { key, blockKey, at, y, used: taken, space: r2(Math.max(0, (data?.space ?? 0) - taken)), keep: data?.keep ?? [], ...(by === undefined ? {} : { rule: r2(y + by) }) };
    });
  }

  private reply(c: Node) {
    return c.fold.up === null && !c.fold.wide && REPLY.test(titleOf(this.closedFolds[c.n]));
  }

  /** Save any extra height as normal, resizable paper. On closing, also cover a
   *  reply opened before the exact height was known. Never shorten someone's work. */
  roomForToggle(n: number): FoldData | null {
    const node = this.nodes.find(c => c.n === n);
    if (!node) return null;
    let outer = node;
    while (outer.fold.up !== null) {
      const parent = this.nodes.find(c => c.n === outer.fold.up);
      if (!parent) return null;
      outer = parent;
    }
    if (!this.reply(outer)) return null;
    const d = this.dividers.find(d => d.at >= outer.at);
    if (!d) return null;
    const space = r2((d.used ?? 0) + (node.open ? 0 : node.total));
    const saved = this.rows.find(r => r.data.key === d.key)?.data.space ?? 0;
    if (space <= saved) return null;
    return { key: d.key, at: d.at, open: true, space, ...(d.keep.length ? { keep: d.keep } : {}) };
  }

  /** Whether any line is open. */
  get isOpen() { return this.top.some((c) => c.open); }

  /** Whether a `fold` row is one of these. */
  has(row: string) { return this.byRow.has(row) || this.strays.has(row); }

  /** The room left above what a line opened. */
  leadOf(key: string) { return this.nodes.find((c) => c.open && c.fold.key === key)?.lead ?? 0; }

  /** The drop-down whose contents a `fold` row's are, and the ones it's inside, outermost first. */
  private around(row: string): Node[] {
    const out: Node[] = [];
    for (let c = this.nodes.find((x) => row.endsWith(`-${x.fold.key}`)); c; c = this.nodes.find((x) => x.n === c!.fold.up)) out.unshift(c);
    return out;
  }

  /** The page with only these open: what's kept under these `fold` rows shows (page history's preview). */
  showing(parents: Iterable<string>): PageOpening {
    const open = new Map<string, string>();
    for (const id of parents) for (const c of this.around(id)) open.set(c.fold.key, foldRowId(pageOf(id), c.fold.key));
    const rows = this.rows.map((r) => ({ id: r.id, data: { ...r.data, open: open.has(r.data.key) } }));
    for (const [key, id] of open) if (!rows.some((r) => r.data.key === key)) rows.push({ id, data: { key, open: true } });
    return new PageOpening(this.closed, this.sheet, rows, this.column);
  }

  /** The line to open first for what's kept under a `fold` row to show; null when it shows, or its line is gone. */
  nextToOpen(row: string): number | null { return this.around(row).find((c) => !c.open)?.n ?? null; }

  /** The title of the line a `fold` row is for. */
  titleOf(row: string): string | null { const c = this.around(row).at(-1); return c ? titleOf(this.sheetFolds[c.n]) : null; }

  /** A y on the sheet, in the space of what holds it: without what the drop-downs above it there hold. */
  private own(up: Node | null, list: Node[], y: number) {
    return y - (up?.fold.y ?? 0) - list.reduce((s, c) => s + (c.fold.y < y - 0.01 ? c.fold.h : 0), 0);
  }

  private shift(list: Node[], y: number, id: string | undefined, cut: number) {
    let s = 0;
    for (const c of list) if (c.open && y > c.at + cut && !(id && c.keep.has(id))) s += c.total;
    return s;
  }

  /** Where something stored at `y` under `owner` (a fold row, or "" for the page) shows; null when it's folded away. */
  place(owner: string, y: number, id?: string, cut = INK_CUT, x = 0): number | null {
    const top = x >= this.padX ? this.pad : this.top;
    const node = owner ? this.byRow.get(owner) : undefined;
    if (node) {
      if (!node.shown) return null;
      // A note beside a hint can continue onto added paper. Keep both halves together.
      if (node.n < 0 && (id || top === this.pad)) return r2(node.at + y + this.shift(top, node.at, id, 0));
      return r2(node.top + y + this.shift(node.children, y, id, cut));
    }
    const own = owner ? (this.strays.get(owner)?.data.at ?? 0) + y : y;
    return r2(own + this.shift(top, own, id, cut));
  }

  /** What a shown y belongs to: the fold row it's written on, or "" for the page, and its y there. */
  locate(y: number, id?: string, x = 0): { owner: string; y: number } {
    let owner = "", base = 0, list = x >= this.padX ? this.pad : this.top;
    for (;;) {
      let shift = 0, kept = false, into: Node | null = null;
      for (const c of list) {
        if (!c.open) continue;
        if (id && c.keep.has(id)) { kept = true; continue; }
        const from = base + c.at + shift + INK_CUT;
        if (y <= from) break;
        if (y > from + c.total) { shift += c.total; continue; }
        // The rest of a note that stays by its line can't be written on another opening half way.
        if (c.n < 0) return { owner: c.row!.id, y: r2(y - base - c.at - shift) };
        if (kept) return { owner, y: r2(c.at + INK_CUT + 0.01) };
        into = c;
        break;
      }
      if (!into) return { owner, y: r2(y - base - shift) };
      owner = into.row!.id;
      base = into.top;
      list = into.children;
    }
  }

  /** The page as shown, in slices of its own layout and of the sheet, in the order to draw them. */
  slices(): Slice[] {
    const out: Slice[] = [], bands: Slice[] = [];
    const add = (sheet: boolean, from: number, to: number, top: number) => { if (to - from > 0.005) out.push({ sheet, from: r2(from), to: r2(to), top: r2(top) }); };
    // A part of what a drop-down holds, on the sheet: around everything its own drop-downs hold there.
    const part = (node: Node, from: number, to: number, top: number) => {
      let y = from, offset = node.children.reduce((s, c) => s + (c.at < from + 0.005 ? c.fold.h : 0), 0);
      for (const c of node.children) {
        if (c.at < from + 0.005 || c.at > to - 0.005) continue;
        add(true, node.fold.y + y + offset, node.fold.y + c.at + offset, top + y - from);
        y = c.at;
        offset += c.fold.h;
      }
      add(true, node.fold.y + y + offset, node.fold.y + to + offset, top + y - from);
    };
    const walk = (node: Node | null, list: Node[], end: number, base: number) => {
      let y = 0, shift = 0;
      for (const c of [...list, null]) {
        if (c && !c.open) continue;
        const to = c ? c.at : end;
        if (node) part(node, y, to, base + y + shift);
        else add(false, y, to, y + shift);
        if (!c) break;
        if (c.n < 0) { y = to; shift += c.total; continue; }
        if (!node) {
          const a = this.sheetFolds[c.n], home = this.closedFolds[c.n];
          bands.push({ sheet: true, from: r2(a.y), to: r2(a.y + a.h), top: r2(home.y + this.shift(this.top, home.y + 0.01, undefined, 0)) });
        }
        walk(c, c.children, c.own, c.top);
        y = to;
        shift += c.total;
      }
    };
    walk(null, this.top, this.closed.snapshotHeight, 0);
    return [...out, ...bands];
  }

  /** The drop-down whose contents hold a sheet y, innermost, or null for the page's own. */
  private holder(y: number): Node | null {
    let at: Node | null = null, list = this.top;
    for (;;) {
      const next = list.find((c) => c.n >= 0 && y > c.fold.y && y < c.fold.y + c.fold.h);
      if (!next) return at;
      at = next;
      list = next.children;
    }
  }

  /** A sheet y inside a shown drop-down, as shown; `into` puts one at a line on the side of what's after or before it. */
  private fromSheet(node: Node, y: number, into: number) {
    const own = this.own(node, node.children, y + into);
    return r2(node.top + own - into + this.shift(node.children, own, undefined, 0));
  }

  /** The page's geometry with these lines open: every tap region and line of text where it shows. */
  geometry(): ArtifactGeometry {
    const page = <T extends { y: number; h: number }>(t: T): T => {
      const y = t.y + this.shift(this.top, t.y + 0.01, undefined, 0);
      return { ...t, y: r2(y), h: r2(t.y + t.h + this.shift(this.top, t.y + t.h - 0.01, undefined, 0) - y) };
    };
    const held = <T extends { y: number; h: number }>(t: T): T | null => {
      const node = t.h > 0 ? this.holder(t.y + t.h / 2) : null;
      if (!node?.shown) return null;
      const y = this.fromSheet(node, t.y, 0.01);
      return { ...t, y: r2(y), h: r2(this.fromSheet(node, t.y + t.h, -0.01) - y) };
    };
    let n = 0;
    const numbered = (a: GeometryAction): GeometryAction => (isFold(a) ? { ...a, data: { ...a.data, n: n++ } } : a);
    const closed = this.closed.actions.map(numbered).filter((a) => a.h > 0).map(page);
    n = 0;
    const opened = this.sheet.actions.map(numbered).map(held).filter((a): a is GeometryAction => !!a);
    return {
      ...this.closed,
      contentHeight: r2(this.closed.contentHeight + this.grown),
      snapshotHeight: Math.ceil(this.closed.snapshotHeight + this.grown),
      blocks: this.closed.blocks.map(page),
      actions: [...closed, ...opened],
      text: [...this.closed.text.map(page), ...this.sheet.text.map(held).filter((t): t is GeometryText => !!t)],
    };
  }

  /** Every line there is to tap, as shown. */
  lines(): FoldLine[] {
    const out: FoldLine[] = [];
    const add = (node: Node, up: Node | null) => {
      const a = up ? this.sheetFolds[node.n] : this.closedFolds[node.n];
      const w = words(a, up ? this.sheet.text : this.closed.text);
      const y = up ? this.fromSheet(up, a.y, 0.01) : r2(a.y + this.shift(this.top, a.y + 0.01, undefined, 0));
      const f = node.fold;
      out.push({
        n: node.n, key: f.key, title: titleOf(this.sheetFolds[node.n]), open: node.open, x: a.x, y: r2(y), w: a.w, h: a.h, end: w.end, mid: r2(y + w.mid - a.y),
        mark: f.mark ?? 0, color: f.color ?? "#2f6fdf", gold: !!f.gold, wide: !!f.wide, bare: !!up || node.open, row: a.data?.row === true,
        top: node.open ? node.top : 0, height: node.open ? r2(node.total - node.lead) : 0, pages: node.open ? (f.pages ?? []) : [],
      });
      if (node.open) for (const c of node.children) add(c, node);
    };
    for (const node of this.top) if (node.n >= 0) add(node, null);
    return out;
  }

  /** Whether anything written is folded away under a line: itself, or a drop-down inside it. */
  hides(n: number, written: ReadonlySet<string>): boolean {
    const has = (c: Node): boolean => (!c.shown && !!c.row && written.has(c.row.id)) || c.children.some(has);
    const node = this.nodes.find((c) => c.n === n);
    return !!node && !node.open && has(node);
  }

  /** The `fold` row's data to open or close drop-down `n`, given the page's ink as it shows now. */
  toggled(n: number, ink: InkBox[], column: number): FoldData | null {
    const node = this.nodes.find((c) => c.n === n);
    if (!node) return null;
    const up = node.fold.up === null ? null : this.nodes.find((c) => c.n === node.fold.up) ?? null;
    let at = node.at;
    for (let p = up; p; p = p.fold.up === null ? null : this.nodes.find((c) => c.n === p!.fold.up) ?? null) at += p.at;
    const base = { key: node.fold.key, at: r2(at) };
    if (node.open) return { ...base, open: false };
    const beside = up ? up.children : this.top;
    const cut = r2((up ? up.top : 0) + node.at + beside.slice(0, beside.indexOf(node)).reduce((s, c) => s + (c.open ? c.total : 0), 0) + INK_CUT);
    const next = up ? undefined : this.dividers.find((d) => d.y > cut);
    const nearby = next ? ink.filter((b) => b.start <= next.y + INK_CUT) : ink;
    const { keep, bottom } = keptBeside(nearby, cut, column);
    if (next?.space && !node.fold.wide) {
      const pad = nearby.filter(b => b.x0 >= column - 10 && b.start > cut).map(b => b.id);
      return { ...base, open: true, keep: [...new Set([...keep, ...pad])].sort() };
    }
    return { ...base, open: true, ...(keep.length ? { keep } : {}), ...(node.fold.wide && bottom > cut ? { lead: r2(bottom - cut + 16) } : {}) };
  }
}

/** Something written or placed on the page, as shown: its box, and the y it starts at (what `place` goes by). */
export interface InkBox { id: string; x0: number; y0: number; x1: number; y1: number; start: number }

/** Lines of a note closer than this are one note; and no more of it than this stays by the line. */
const NOTE_GAP = 24, NOTE_ROOM = 900, MARK_ROOM = 40;

/**
 * The writing under a cut that belongs with what's above it: a note on the pad (right of `column`) that
 * runs past the cut stays in one piece, and so does a mark on the printed words that the cut goes through.
 */
export function keptBeside(ink: InkBox[], cut: number, column: number): { keep: string[]; bottom: number } {
  const keep: string[] = [];
  let lowest = cut;
  for (const pad of [true, false]) {
    const all = ink.filter((b) => b.x0 >= column - 10 === pad);
    const gap = pad ? NOTE_GAP : 0, room = pad ? NOTE_ROOM : MARK_ROOM;
    // Only what runs up to the cut from above starts it off.
    let reach = Math.max(-Infinity, ...all.filter((b) => b.start <= cut).map((b) => b.y1));
    if (reach + gap < cut) continue;
    for (const b of all.filter((b) => b.start > cut).sort((a, b) => a.y0 - b.y0)) {
      if (b.y0 > reach + gap || b.y0 > cut + room) break;
      keep.push(b.id);
      reach = Math.max(reach, b.y1);
    }
    if (pad) lowest = Math.max(lowest, reach);
  }
  return { keep, bottom: r2(lowest) };
}

/** The lines of a page whose sheet isn't here yet: all closed, with their markers in the drawing. */
export function closedLines(closed: ArtifactGeometry): FoldLine[] {
  const folds = closed.actions.filter(isFold);
  const keys = foldKeys(folds.map(titleOf));
  return folds.flatMap((a, n) => {
    if (!a.w || !a.h) return [];
    const w = words(a, closed.text);
    return [{ n, key: keys[n], title: titleOf(a), open: false, x: a.x, y: a.y, w: a.w, h: a.h, end: w.end, mid: w.mid, mark: 0, color: "#2f6fdf", gold: false, wide: false, bare: false, row: a.data?.row === true, top: 0, height: 0, pages: [] }];
  });
}
