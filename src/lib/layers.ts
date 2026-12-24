import { nanoid } from "nanoid";
import { db, getMeta, setMeta } from "./db";
import type { PageInk } from "./page-ink";
import { liveChildren, pageChildren, putEntities, updateData } from "./store";
import type { InkLayer, NotebookData, StrokeData, StrokeEntity } from "./types";

// Handwriting layers (FT-037): attempts and corrections kept apart on the same pages. Which layers a
// notebook has is synced (NotebookData.layers); which one this device writes on, hides or overlays
// is this device's view (db.meta "layers:<notebookId>"), so hiding an attempt on the iPad doesn't
// hide it on the Mac. Changing the view never writes a stroke. Only the active layer's ink can be
// erased, lassoed or moved: the others are drawn, not edited.

export const DEFAULT_LAYER = "default";
export const DEFAULT_OVERLAY_OPACITY = 0.3;

export interface LayerView {
  activeLayerId: string;
  hiddenLayerIds: string[];
  overlayLayerIds: string[];
  overlayOpacity: number;
}

export const DEFAULT_VIEW: LayerView = { activeLayerId: DEFAULT_LAYER, hiddenLayerIds: [], overlayLayerIds: [], overlayOpacity: DEFAULT_OVERLAY_OPACITY };

export const layerOf = (s: { data: Pick<StrokeData, "layerId"> }) => s.data.layerId || DEFAULT_LAYER;

/** The notebook's layers, the first (implicit) one included. */
export function notebookLayers(data: Pick<NotebookData, "layers"> | undefined): InkLayer[] {
  const extra = data?.layers ?? [];
  const first = extra.find((l) => l.id === DEFAULT_LAYER);
  return [first ?? { id: DEFAULT_LAYER, name: "Attempt 1", kind: "attempt", createdAt: 0 }, ...extra.filter((l) => l.id !== DEFAULT_LAYER)];
}

const viewKey = (notebookId: string) => `layers:${notebookId}`;

/** This device's view of a notebook's layers, kept to the layers it has. */
export function normalizeView(v: Partial<LayerView> | undefined, layers: InkLayer[]): LayerView {
  const ids = new Set(layers.map((l) => l.id));
  const active = v?.activeLayerId && ids.has(v.activeLayerId) ? v.activeLayerId : DEFAULT_LAYER;
  const keep = (xs: string[] | undefined) => (xs ?? []).filter((x) => ids.has(x) && x !== active);
  const opacity = typeof v?.overlayOpacity === "number" && v.overlayOpacity > 0 && v.overlayOpacity <= 1 ? v.overlayOpacity : DEFAULT_OVERLAY_OPACITY;
  return { activeLayerId: active, hiddenLayerIds: keep(v?.hiddenLayerIds), overlayLayerIds: keep(v?.overlayLayerIds), overlayOpacity: opacity };
}

export async function getLayerView(notebookId: string): Promise<Partial<LayerView> | undefined> {
  return getMeta<Partial<LayerView>>(viewKey(notebookId));
}

export async function setLayerView(notebookId: string, view: LayerView) {
  await setMeta(viewKey(notebookId), view);
}

/** How a stroke is shown: written on (active), drawn as is, drawn faintly (overlay), or not at all. */
export type LayerRole = "active" | "visible" | "overlay" | "hidden";
export function layerRole(layerId: string, v: LayerView): LayerRole {
  if (layerId === v.activeLayerId) return "active";
  if (v.hiddenLayerIds.includes(layerId)) return "hidden";
  if (v.overlayLayerIds.includes(layerId)) return "overlay";
  return "visible";
}

/** A section's strokes split by how they're shown. With one layer, all are active (nothing filtered). */
export function splitByLayer<S extends { data: Pick<StrokeData, "layerId"> }>(strokes: S[], v: LayerView, layered: boolean) {
  if (!layered) return { active: strokes, visible: [] as S[], overlay: [] as S[] };
  const out = { active: [] as S[], visible: [] as S[], overlay: [] as S[] };
  for (const s of strokes) {
    const role = layerRole(layerOf(s), v);
    if (role !== "hidden") out[role].push(s);
  }
  return out;
}

/** Adds a layer ("Attempt 2", "Corrections") and returns it. */
export async function addLayer(notebookId: string, kind: InkLayer["kind"] = "attempt"): Promise<InkLayer> {
  let made!: InkLayer;
  await updateData<NotebookData>(notebookId, (d) => {
    const layers = notebookLayers(d);
    const n = layers.filter((l) => (l.kind ?? "attempt") === kind).length + 1;
    const name = kind === "correction" ? (n === 1 ? "Corrections" : `Corrections ${n}`) : kind === "notes" ? `Notes ${n}` : `Attempt ${n}`;
    made = { id: nanoid(10), name, kind, createdAt: Date.now() };
    return { ...d, layers: [...(d.layers ?? []), made] };
  });
  return made;
}

export async function renameLayer(notebookId: string, layerId: string, name: string) {
  await updateData<NotebookData>(notebookId, (d) => {
    const layers = notebookLayers(d).map((l) => (l.id === layerId ? { ...l, name: name.trim() || l.name } : l));
    return { ...d, layers: layers.filter((l) => l.id !== DEFAULT_LAYER || l.name !== "Attempt 1") };
  });
}

/**
 * Removes a layer: its strokes are erased (soft-deleted, so page history can bring them back) and
 * it leaves the notebook's list. The first layer, which holds untagged ink, stays.
 */
export async function deleteLayer(notebookId: string, layerId: string): Promise<number> {
  if (layerId === DEFAULT_LAYER) return 0;
  const strokes = (await db.entities.where("[notebookId+kind]").equals([notebookId, "stroke"]).filter((s) => !s.deleted && layerOf(s as StrokeEntity) === layerId).toArray()) as StrokeEntity[];
  if (strokes.length) await putEntities(strokes.map((s) => ({ ...s, deleted: 1 as const })));
  await updateData<NotebookData>(notebookId, (d) => ({ ...d, layers: (d.layers ?? []).filter((l) => l.id !== layerId) }));
  return strokes.length;
}

/** A stroke's data put on `layerId` (the first layer stays untagged, as strokes from before layers are). */
export function onLayer(d: StrokeData, layerId: string): StrokeData {
  if (layerId === DEFAULT_LAYER) {
    if (!d.layerId) return d;
    const { layerId: _drop, ...rest } = d;
    void _drop;
    return rest;
  }
  return { ...d, layerId };
}

/**
 * A section's ink as this device shows it, for export and copying: hidden layers left out, layers
 * overlaid for comparison apart (`faint`, drawn at `opacity` under the rest). `ink`: which of its lines
 * are open where it's drawn; without it, the closed page's.
 */
export async function shownStrokes(section: { id: string; notebookId: string }, ink?: PageInk): Promise<{ solid: StrokeEntity[]; faint: StrokeEntity[]; opacity: number }> {
  const strokes = ink ? ink.all(await pageChildren<StrokeEntity>(section.id, "stroke")) : await liveChildren<StrokeEntity>(section.id, "stroke");
  let layers: InkLayer[], stored: Partial<LayerView> | undefined;
  try {
    layers = notebookLayers((await db.entities.get(section.notebookId))?.data as NotebookData | undefined);
    stored = layers.length > 1 ? await getLayerView(section.notebookId) : undefined;
  } catch {
    // The view can't be read: everything as written.
    return { solid: strokes, faint: [], opacity: 1 };
  }
  if (layers.length < 2) return { solid: strokes, faint: [], opacity: 1 };
  const view = normalizeView(stored, layers);
  const split = splitByLayer(strokes, view, true);
  return { solid: [...split.visible, ...split.active], faint: split.overlay, opacity: view.overlayOpacity };
}
