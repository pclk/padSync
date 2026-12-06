import type { CSSProperties } from "react";
import { PAGE_WIDTH, SCREEN_HEIGHT, type NotebookData, type SectionData, type Template } from "./types";

// Paper: the pattern, colour and line weight a page is printed with, and the size new pages start at.
// Everything is in section-local page units (PAGE_WIDTH wide). The iPad app draws the same paper from
// a copy of these numbers (ios/PadSync/Notebook/Paper.swift): change both together.

/** What a pattern element is coloured as; the line weight picks the actual colour (LINE_COLORS). */
export type PaperRole = "dot" | "grid" | "rule" | "major" | "margin" | "guide";

/** One element of a repeating tile: a filled rectangle, or a dot centred at (x, y). */
export type TileShape =
  | { kind: "rect"; x: number; y: number; w: number; h: number; role: PaperRole }
  | { kind: "dot"; x: number; y: number; r: number; role: PaperRole }
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number; width: number; role: PaperRole };

/** A one-off mark over the whole page: a vertical rule at `x` (or down the middle), or a horizontal one `fromBottom` above the foot. */
export type PaperDecor =
  | { kind: "vline"; x: number | "center"; width: number; role: PaperRole }
  | { kind: "hlineBottom"; fromBottom: number; width: number; role: PaperRole };

export interface PaperPattern {
  label: string;
  group: "Basic" | "Ruled" | "Grid" | "Special";
  hint: string;
  /** The repeating tile, its size and where it starts (CSS background-position). Missing: no pattern. */
  tile?: { w: number; h: number; x: number; y: number; shapes: TileShape[] };
  decor?: PaperDecor[];
}

const rule = (y: number, w: number, role: PaperRole = "rule", h = 1): TileShape => ({ kind: "rect", x: 0, y, w, h, role });
const col = (x: number, h: number, role: PaperRole = "grid", w = 1): TileShape => ({ kind: "rect", x, y: 0, w, h, role });
const grid = (n: number): PaperPattern["tile"] => ({ w: n, h: n, x: 0, y: 0, shapes: [rule(0, n, "grid"), col(0, n)] });
const dots = (n: number, r = 1.15): PaperPattern["tile"] => ({ w: n, h: n, x: n / 2, y: n / 2, shapes: [{ kind: "dot", x: n / 2, y: n / 2, r, role: "dot" }] });
const lines = (n: number, y: number): PaperPattern["tile"] => ({ w: 8, h: n, x: 0, y, shapes: [rule(0, 8)] });

/** Every paper, in the order the picker shows them. The first four are the originals, unchanged. */
/** Ready-made combinations, as the New notebook dialog offers them. */
export const PAPER_PRESETS: { label: string; paper: PaperChoice }[] = [
  { label: "Lecture notes", paper: { template: "college", color: "ivory", weight: "normal", size: "a4-portrait" } },
  { label: "Problem sets", paper: { template: "grid", color: "white", weight: "normal", size: "screen" } },
  { label: "Bullet journal", paper: { template: "dots-small", color: "ivory", weight: "normal", size: "a4-portrait" } },
  { label: "Cornell notes", paper: { template: "cornell", color: "white", weight: "normal", size: "letter-portrait" } },
  { label: "Engineering pad", paper: { template: "graph", color: "green", weight: "normal", size: "letter-portrait" } },
  { label: "Legal pad", paper: { template: "legal", color: "yellow", weight: "normal", size: "legal-portrait" } },
  { label: "Sketchbook", paper: { template: "plain", color: "ivory", weight: "normal", size: "square" } },
  { label: "Whiteboard", paper: { template: "plain", color: "white", weight: "normal", size: "wide" } },
  { label: "3D sketching", paper: { template: "isometric", color: "white", weight: "faint", size: "a4-landscape" } },
  { label: "Handwriting practice", paper: { template: "handwriting", color: "white", weight: "normal", size: "screen" } },
  { label: "Sheet music", paper: { template: "music", color: "ivory", weight: "normal", size: "a4-portrait" } },
  { label: "To-do list", paper: { template: "checklist", color: "white", weight: "normal", size: "tall" } },
];

export const PAPER_PATTERNS: Record<Template, PaperPattern> = {
  plain: { label: "Blank", group: "Basic", hint: "Nothing at all" },
  dots: { label: "Dots", group: "Basic", hint: "Dot grid, 28 apart", tile: dots(28) },
  grid: { label: "Grid", group: "Grid", hint: "Squares, 28 apart", tile: grid(28) },
  lines: { label: "Lined", group: "Ruled", hint: "Medium ruled", tile: lines(36, 24) },

  "dots-small": { label: "Fine dots", group: "Basic", hint: "Dot grid, 20 apart", tile: dots(20, 1) },
  "dots-large": { label: "Wide dots", group: "Basic", hint: "Dot grid, 44 apart", tile: dots(44, 1.4) },
  "lines-narrow": { label: "Narrow ruled", group: "Ruled", hint: "Tight lines for small writing", tile: lines(28, 20) },
  "lines-wide": { label: "Wide ruled", group: "Ruled", hint: "Roomy lines for big writing", tile: lines(48, 32) },
  college: {
    label: "College ruled", group: "Ruled", hint: "Lines with a red margin",
    tile: lines(32, 96), decor: [{ kind: "vline", x: 120, width: 1.5, role: "margin" }],
  },
  legal: {
    label: "Legal pad", group: "Ruled", hint: "Lines with a double margin (try yellow paper)",
    tile: lines(34, 102), decor: [{ kind: "vline", x: 112, width: 1, role: "margin" }, { kind: "vline", x: 118, width: 1, role: "margin" }],
  },
  handwriting: {
    label: "Handwriting", group: "Ruled", hint: "Top line, dashed midline, baseline",
    tile: { w: 12, h: 84, x: 0, y: 12, shapes: [rule(0, 12, "rule"), { kind: "rect", x: 0, y: 22, w: 6, h: 1, role: "guide" }, rule(44, 12, "major")] },
  },
  "grid-small": { label: "Fine grid", group: "Grid", hint: "Squares, 20 apart", tile: grid(20) },
  "grid-large": { label: "Large grid", group: "Grid", hint: "Squares, 48 apart", tile: grid(48) },
  graph: {
    label: "Graph", group: "Grid", hint: "Fine squares, a bold line every 5",
    tile: { w: 100, h: 100, x: 0, y: 0, shapes: [20, 40, 60, 80].flatMap((v) => [rule(v, 100, "grid"), col(v, 100)]).concat([rule(0, 100, "major"), col(0, 100, "major")]) },
  },
  isometric: {
    label: "Isometric", group: "Grid", hint: "Triangles, for 3D sketches",
    tile: {
      w: 52, h: 30, x: 0, y: 0,
      shapes: [
        { kind: "line", x1: 0, y1: 0, x2: 52, y2: 30, width: 1, role: "grid" },
        { kind: "line", x1: 0, y1: 30, x2: 52, y2: 0, width: 1, role: "grid" },
        col(0, 30), col(26, 30),
      ],
    },
  },
  "isometric-dots": {
    label: "Isometric dots", group: "Grid", hint: "Dots on a triangle lattice",
    tile: { w: 52, h: 30, x: 0, y: 0, shapes: [{ kind: "dot", x: 0, y: 0, r: 1.2, role: "dot" }, { kind: "dot", x: 52, y: 0, r: 1.2, role: "dot" }, { kind: "dot", x: 0, y: 30, r: 1.2, role: "dot" }, { kind: "dot", x: 52, y: 30, r: 1.2, role: "dot" }, { kind: "dot", x: 26, y: 15, r: 1.2, role: "dot" }] },
  },
  cornell: {
    label: "Cornell notes", group: "Special", hint: "Cue column, notes and a summary at the foot",
    tile: lines(36, 24), decor: [{ kind: "vline", x: 344, width: 1.5, role: "major" }, { kind: "hlineBottom", fromBottom: 240, width: 2, role: "major" }],
  },
  columns: {
    label: "Two columns", group: "Special", hint: "Lined, split down the middle",
    tile: lines(36, 24), decor: [{ kind: "vline", x: "center", width: 1.5, role: "major" }],
  },
  checklist: {
    label: "Checklist", group: "Special", hint: "A tick box on every line",
    tile: {
      w: PAGE_WIDTH, h: 48, x: 0, y: 0,
      shapes: [rule(47, PAGE_WIDTH), { kind: "rect", x: 56, y: 22, w: 20, h: 1.5, role: "major" }, { kind: "rect", x: 56, y: 40.5, w: 20, h: 1.5, role: "major" },
        { kind: "rect", x: 56, y: 22, w: 1.5, h: 20, role: "major" }, { kind: "rect", x: 74.5, y: 22, w: 1.5, h: 20, role: "major" }],
    },
  },
  music: {
    label: "Music staves", group: "Special", hint: "Five-line staves",
    tile: { w: 8, h: 120, x: 0, y: 24, shapes: [0, 12, 24, 36, 48].map((y) => rule(y, 8, "major")) },
  },
};

export const TEMPLATE_IDS = Object.keys(PAPER_PATTERNS) as Template[];

/** Paper colours. The page stays light in dark mode so ink looks as drawn; these are all light too. */
export const PAPER_COLORS = {
  white: { label: "White", hex: "#ffffff" },
  ivory: { label: "Ivory", hex: "#fbf7ec" },
  yellow: { label: "Legal yellow", hex: "#fdf5bf" },
  grey: { label: "Grey", hex: "#f1f3f5" },
  blue: { label: "Blue", hex: "#edf3fb" },
  green: { label: "Green", hex: "#edf6ee" },
  pink: { label: "Pink", hex: "#fbeff2" },
} as const;
export type PaperColor = keyof typeof PAPER_COLORS;
export const PAPER_COLOR_IDS = Object.keys(PAPER_COLORS) as PaperColor[];

export const LINE_WEIGHTS = { faint: "Faint", normal: "Normal", bold: "Strong" } as const;
export type LineWeight = keyof typeof LINE_WEIGHTS;
export const LINE_WEIGHT_IDS = Object.keys(LINE_WEIGHTS) as LineWeight[];

/** Pattern colours by line weight. `normal` keeps the original templates' colours exactly. */
export const LINE_COLORS: Record<LineWeight, Record<PaperRole, string>> = {
  faint: { dot: "#dfe5ec", grid: "#eef1f5", rule: "#e9eef4", major: "#d9e0e9", margin: "#f6cfcf", guide: "#e6ebf1" },
  normal: { dot: "#cbd5e1", grid: "#e2e8f0", rule: "#dbe3ee", major: "#c3cfdd", margin: "#f0a3a3", guide: "#d3dce8" },
  bold: { dot: "#94a3b8", grid: "#cbd5e1", rule: "#b8c5d6", major: "#94a3b8", margin: "#e06666", guide: "#aebbcc" },
};

/**
 * Page sizes. Pages are always PAGE_WIDTH wide (the iPad's landscape width), so a size is the page's
 * starting height: its proportions, as on paper. Writing past the foot still makes a page longer.
 */
export const PAGE_SIZES = {
  screen: { label: "Fit the screen", hint: "4:3, one iPad screen", height: SCREEN_HEIGHT },
  wide: { label: "Widescreen", hint: "16:9, short and wide", height: Math.round((PAGE_WIDTH * 9) / 16) },
  "a4-landscape": { label: "A4 landscape", hint: "297 × 210", height: Math.round((PAGE_WIDTH * 210) / 297) },
  "letter-landscape": { label: "Letter landscape", hint: "11 × 8.5 in", height: Math.round((PAGE_WIDTH * 8.5) / 11) },
  square: { label: "Square", hint: "1:1", height: PAGE_WIDTH },
  "a4-portrait": { label: "A4 portrait", hint: "210 × 297, also A5, A3", height: Math.round((PAGE_WIDTH * 297) / 210) },
  "letter-portrait": { label: "Letter portrait", hint: "8.5 × 11 in", height: Math.round((PAGE_WIDTH * 11) / 8.5) },
  "legal-portrait": { label: "Legal portrait", hint: "8.5 × 14 in", height: Math.round((PAGE_WIDTH * 14) / 8.5) },
  tall: { label: "Long page", hint: "Three screens of scroll", height: SCREEN_HEIGHT * 3 },
} as const;
export type PageSize = keyof typeof PAGE_SIZES;
export const PAGE_SIZE_IDS = Object.keys(PAGE_SIZES) as PageSize[];

/** A notebook's paper: what new pages get (NotebookData.paper), and the choice in the New notebook dialog. */
export interface PaperChoice {
  template: Template;
  color: PaperColor;
  weight: LineWeight;
  size: PageSize;
}

export const DEFAULT_PAPER: PaperChoice = { template: "dots", color: "white", weight: "normal", size: "screen" };

const isOf = <T extends string>(ids: readonly T[], v: unknown): v is T => typeof v === "string" && (ids as readonly string[]).includes(v);

/** A stored or remembered choice, with anything unknown (an older or newer app's value) defaulted. */
export function readPaper(raw: unknown): PaperChoice {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    template: isOf(TEMPLATE_IDS, r.template) ? r.template : DEFAULT_PAPER.template,
    color: isOf(PAPER_COLOR_IDS, r.color) ? r.color : DEFAULT_PAPER.color,
    weight: isOf(LINE_WEIGHT_IDS, r.weight) ? r.weight : DEFAULT_PAPER.weight,
    size: isOf(PAGE_SIZE_IDS, r.size) ? r.size : DEFAULT_PAPER.size,
  };
}

/** The section fields a paper choice sets. White paper and normal lines are left out, as before. */
export function paperFields(c: PaperChoice): Pick<SectionData, "template" | "minHeight" | "paperColor" | "lineWeight"> {
  return {
    template: c.template,
    minHeight: PAGE_SIZES[c.size].height,
    ...(c.color !== "white" ? { paperColor: c.color } : {}),
    ...(c.weight !== "normal" ? { lineWeight: c.weight } : {}),
  };
}

/** A page's paper as a choice; its size is the one nearest its starting height. */
export function paperOf(d: Pick<SectionData, "template" | "paperColor" | "lineWeight" | "minHeight">): PaperChoice {
  const size = PAGE_SIZE_IDS.reduce((best, z) => (Math.abs(PAGE_SIZES[z].height - d.minHeight) < Math.abs(PAGE_SIZES[best].height - d.minHeight) ? z : best), "screen" as PageSize);
  return readPaper({ template: d.template, color: d.paperColor ?? "white", weight: d.lineWeight ?? "normal", size });
}

/** A blank page in a notebook's paper (its NotebookData.paper, or the dotted screen-sized default). */
export function blankPage(notebook?: Pick<NotebookData, "paper"> | null): Omit<SectionData, "order" | "createdAt"> {
  return { blocks: [], ...paperFields(readPaper(notebook?.paper)) };
}

/** The same page with another paper: pattern, colour and weight, and with `resize` its starting height. */
export function withPaper(data: SectionData, c: PaperChoice, resize: boolean): SectionData {
  const { paperColor: _c, lineWeight: _w, ...rest } = data;
  void _c; void _w;
  const f = paperFields(c);
  return { ...rest, ...f, minHeight: resize ? f.minHeight : data.minHeight };
}

const fmt = (n: number) => String(Math.round(n * 100) / 100);

/** The tile as an SVG, coloured for `weight`. */
export function tileSvg(t: NonNullable<PaperPattern["tile"]>, weight: LineWeight): string {
  const c = LINE_COLORS[weight];
  const body = t.shapes.map((s) => {
    if (s.kind === "rect") return `<rect x="${fmt(s.x)}" y="${fmt(s.y)}" width="${fmt(s.w)}" height="${fmt(s.h)}" fill="${c[s.role]}"/>`;
    if (s.kind === "dot") return `<circle cx="${fmt(s.x)}" cy="${fmt(s.y)}" r="${fmt(s.r)}" fill="${c[s.role]}"/>`;
    return `<line x1="${fmt(s.x1)}" y1="${fmt(s.y1)}" x2="${fmt(s.x2)}" y2="${fmt(s.y2)}" stroke="${c[s.role]}" stroke-width="${fmt(s.width)}"/>`;
  }).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${fmt(t.w)}" height="${fmt(t.h)}" viewBox="0 0 ${fmt(t.w)} ${fmt(t.h)}">${body}</svg>`;
}

const svgUrl = (svg: string) => `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;

/** A page's paper as CSS background properties (it replaces the .template-* classes' backgrounds). */
export function paperStyle(template: Template | string | undefined, color?: string, weight?: string): CSSProperties {
  const pattern = PAPER_PATTERNS[template as Template] ?? PAPER_PATTERNS.plain;
  const w: LineWeight = isOf(LINE_WEIGHT_IDS, weight) ? weight : "normal";
  const bg = PAPER_COLORS[isOf(PAPER_COLOR_IDS, color) ? color : "white"].hex;
  const lc = LINE_COLORS[w];
  const images: string[] = [], sizes: string[] = [], positions: string[] = [], repeats: string[] = [];
  for (const d of pattern.decor ?? []) {
    images.push(`linear-gradient(${lc[d.role]}, ${lc[d.role]})`);
    repeats.push("no-repeat");
    if (d.kind === "vline") { sizes.push(`${fmt(d.width)}px 100%`); positions.push(d.x === "center" ? "50% 0" : `${fmt(d.x)}px 0`); }
    else { sizes.push(`100% ${fmt(d.width)}px`); positions.push(`0 calc(100% - ${fmt(d.fromBottom)}px)`); }
  }
  if (pattern.tile) {
    const t = pattern.tile;
    images.push(svgUrl(tileSvg(t, w)));
    sizes.push(`${fmt(t.w)}px ${fmt(t.h)}px`);
    positions.push(`${fmt(t.x)}px ${fmt(t.y)}px`);
    repeats.push("repeat");
  }
  return {
    backgroundColor: bg,
    backgroundImage: images.length ? images.join(", ") : "none",
    backgroundSize: sizes.join(", ") || undefined,
    backgroundPosition: positions.join(", ") || undefined,
    backgroundRepeat: repeats.join(", ") || undefined,
  };
}

/** A section's paper as CSS. */
export const sectionPaperStyle = (d: Pick<SectionData, "template" | "paperColor" | "lineWeight">) => paperStyle(d.template, d.paperColor, d.lineWeight);

/** The last paper picked for a new notebook on this device, so the dialog opens on it. */
const LAST_KEY = "padsync:new-notebook-paper";
export function lastPaper(): PaperChoice {
  try { return readPaper(JSON.parse(localStorage.getItem(LAST_KEY) ?? "null")); } catch { return DEFAULT_PAPER; }
}
export function rememberPaper(c: PaperChoice) {
  try { localStorage.setItem(LAST_KEY, JSON.stringify(c)); } catch {}
}
