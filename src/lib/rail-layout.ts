// The iPad tool rail's layout, chosen in its settings popover: which items it shows, in what
// order, and where on screen it docks. Pure data, so the editor (insets) and the rail share it.
import type { ToolKind } from "@/ink/controller";

export type RailItem = ToolKind | "colors" | "sizes" | "history" | "prompts" | "dialogue";
/** Items only the native iPad rail has (ios/PadSync/Controls/DeviceSettings.swift RailLayout): the web
 *  never shows them, but keeps their place and visibility, since the layout is shared. */
export const NATIVE_ONLY_ITEMS = ["painter"] as const;
export type NativeRailItem = (typeof NATIVE_ONLY_ITEMS)[number];
/** What a stored layout may hold. */
export type RailSlot = RailItem | NativeRailItem;
/** The screen edge the rail sits against; "bottom" lays it out in a row. */
export type RailDock = "left" | "right" | "bottom";
/** Where along that edge: top/left, middle, bottom/right. */
export type RailAlign = "start" | "center" | "end";
/** A bar of buttons, or one circle you press and drag from to pick a tool. */
export type RailStyle = "bar" | "circle";

/** The circles of the circle style, which can each be moved anywhere on screen. */
export type CircleKey = "tools" | "prompts" | "dialogue";
export const CIRCLE_KEYS: readonly CircleKey[] = ["tools", "prompts", "dialogue"];
/** The rail item that shows or hides each circle other than the tools'. */
const circleShown = (l: Pick<RailLayout, "hidden">, k: CircleKey) => k === "tools" || !l.hidden.includes(k);
/** A moved circle's centre, as fractions of the window's width and height (so it survives a resize). */
export type CirclePlaces = Partial<Record<CircleKey, [number, number]>>;

export interface RailLayout {
  order: RailSlot[];
  hidden: RailSlot[];
  dock: RailDock;
  align: RailAlign;
  style: RailStyle;
  /** Circles placed by hand; the others stay docked. */
  free: CirclePlaces;
  /** Each circle's diameter in CSS px. */
  size: Record<CircleKey, number>;
}

/** The range of each circle's diameter, for the sliders and for clamping stored values. */
export const CIRCLE_SIZES: Record<CircleKey, { min: number; max: number; step: number; label: string }> = {
  tools: { min: 44, max: 112, step: 4, label: "Tool circle" },
  prompts: { min: 36, max: 96, step: 4, label: "Prompt circle" },
  dialogue: { min: 32, max: 80, step: 4, label: "Dialogue circle" },
};

export const RAIL_ITEMS: readonly RailItem[] = ["pen", "highlighter", "eraser", "lasso", "text", "colors", "sizes", "history", "prompts", "dialogue"];
export const DEFAULT_RAIL: RailLayout = { order: [...RAIL_ITEMS], hidden: [], dock: "left", align: "center", style: "bar", free: {}, size: { tools: 60, prompts: 48, dialogue: 40 } };

const DOCKS: readonly RailDock[] = ["left", "right", "bottom"];
const ALIGNS: readonly RailAlign[] = ["start", "center", "end"];
const STYLES: readonly RailStyle[] = ["bar", "circle"];
export const isItem = (v: unknown): v is RailItem => RAIL_ITEMS.includes(v as RailItem);
const isSlot = (v: unknown): v is RailSlot => isItem(v) || NATIVE_ONLY_ITEMS.includes(v as NativeRailItem);

/** The pen is the one tool the rail always shows, so there is always something to draw with. */
export const canHide = (item: RailSlot) => item !== "pen";

/**
 * A stored layout made whole: unknown or repeated items dropped, items it lacks (added in a later
 * version) appended in their default place, and a bad dock or alignment back to the default.
 * The iPad's own items (NATIVE_ONLY_ITEMS) keep their place and visibility where present.
 */
export function normalizeRail(raw: Partial<RailLayout> | null | undefined): RailLayout {
  const order = [...new Set((Array.isArray(raw?.order) ? raw.order : []).filter(isSlot))];
  for (const item of RAIL_ITEMS) if (!order.includes(item)) order.push(item);
  const hidden = [...new Set((Array.isArray(raw?.hidden) ? raw.hidden : []).filter(isSlot))].filter(canHide);
  return {
    order,
    hidden,
    dock: DOCKS.includes(raw?.dock as RailDock) ? raw!.dock! : DEFAULT_RAIL.dock,
    align: ALIGNS.includes(raw?.align as RailAlign) ? raw!.align! : DEFAULT_RAIL.align,
    style: STYLES.includes(raw?.style as RailStyle) ? raw!.style! : DEFAULT_RAIL.style,
    free: normalizePlaces(raw?.free),
    size: normalizeSizes(raw?.size),
  };
}

/**
 * Moves an item one place up (-1) or down (+1) past the next item `among` accepts (all of them by
 * default; the circle's settings list only tools); no change at either end.
 */
export function moveItem(layout: RailLayout, item: RailItem, delta: -1 | 1, among: (i: RailItem) => boolean = () => true): RailLayout {
  const order = [...layout.order];
  const i = order.indexOf(item);
  let j = i + delta;
  // The iPad's own items are passed over, never swapped: they keep their place.
  while (j >= 0 && j < order.length && !(isItem(order[j]) && among(order[j] as RailItem))) j += delta;
  if (i < 0 || j < 0 || j >= order.length) return layout;
  [order[i], order[j]] = [order[j], order[i]];
  return { ...layout, order };
}

export function setHidden(layout: RailLayout, item: RailItem, hide: boolean): RailLayout {
  if (hide && !canHide(item)) return layout;
  const hidden = layout.hidden.filter((h) => h !== item);
  return { ...layout, hidden: hide ? [...hidden, item] : hidden };
}

/** What the web rail shows, in order: its own items only. */
export const visibleItems = (layout: RailLayout): RailItem[] => layout.order.filter((i): i is RailItem => isItem(i) && !layout.hidden.includes(i));

export const isTool = (i: RailItem): i is ToolKind => !["colors", "sizes", "history", "prompts", "dialogue"].includes(i);
/** The tools the rail shows, in its order: the circle's fan. */
export const visibleTools = (layout: RailLayout) => visibleItems(layout).filter(isTool);

/** Keeps a moved circle's centre this far inside the window, as a fraction of it. */
const PLACE_MARGIN = 0.03;
export const clampPlace = (x: number, y: number): [number, number] => [
  Math.min(1 - PLACE_MARGIN, Math.max(PLACE_MARGIN, x)),
  Math.min(1 - PLACE_MARGIN, Math.max(PLACE_MARGIN, y)),
];

function normalizePlaces(raw: unknown): CirclePlaces {
  const out: CirclePlaces = {};
  if (!raw || typeof raw !== "object") return out;
  for (const k of CIRCLE_KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    if (Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === "number" && Number.isFinite(n))) out[k] = clampPlace(v[0], v[1]);
  }
  return out;
}

/**
 * The circle style with no circle left docked: they float over the page, so the page needs no
 * strip kept clear for them.
 */
export const railFloats = (l: RailLayout) => l.style === "circle" && CIRCLE_KEYS.every((k) => !!l.free[k] || !circleShown(l, k));

function normalizeSizes(raw: unknown): Record<CircleKey, number> {
  const out = { ...DEFAULT_RAIL.size };
  if (!raw || typeof raw !== "object") return out;
  for (const k of CIRCLE_KEYS) {
    const v = (raw as Record<string, unknown>)[k];
    const r = CIRCLE_SIZES[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.min(r.max, Math.max(r.min, Math.round(v)));
  }
  return out;
}

/**
 * How wide a strip the docked toolbar needs at its edge: the bar's fixed width, or the widest
 * docked circle with its tap zone's 12 px and a little air. Undefined when nothing is docked.
 */
export function railThickness(l: RailLayout, barInset: number): number | undefined {
  if (l.style !== "circle") return barInset;
  const docked = CIRCLE_KEYS.filter((k) => !l.free[k] && circleShown(l, k));
  if (!docked.length) return undefined;
  return Math.max(...docked.map((k) => l.size[k])) + 16;
}
