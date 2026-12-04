import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LAYER, DEFAULT_VIEW, layerRole, normalizeView, notebookLayers, onLayer, splitByLayer, type LayerView } from "@/lib/layers";
import type { InkLayer, StrokeData, StrokeEntity } from "@/lib/types";

// Handwriting layers (FT-037) in the ink controller: new ink goes on the active layer, and the
// eraser and lasso reach only the active layer's strokes — never an attempt that's hidden or one
// overlaid faintly for comparison — because sections hand the controller only those (SectionView,
// via splitByLayer). tests/ink-layers-store.test.ts covers layers in the store and exports.

const store = vi.hoisted(() => ({
  putEntities: vi.fn(async (rows: StrokeEntity[]) => rows.map((r) => ({ ...r, hlc: "h1" }))),
  newEntity: (kind: string, notebookId: string, parentId: string, data: unknown) => ({ id: `n${Math.random()}`, kind, notebookId, parentId, data, hlc: "", deleted: 0, dirty: 1 }),
  logEvent: vi.fn(async () => {}),
  setDeleted: vi.fn(async (...args: [string[], boolean]) => void args),
  moveStrokes: vi.fn(async () => {}),
  updateData: vi.fn(),
  liveChildren: vi.fn(async () => []),
}));
vi.mock("@/ink/render", () => ({ strokePath: vi.fn(() => ({})), seedPath: vi.fn(), paintStroke: vi.fn(), cachedPath: vi.fn() }));
vi.mock("@/lib/store", () => store);
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "dev", getMeta: vi.fn(), setMeta: vi.fn() }));

const at = (id: string, layerId: string | undefined, x: number, y: number) =>
  ({ id, kind: "stroke", notebookId: "nb", parentId: "sec", hlc: "h0", deleted: 0, dirty: 0,
     data: { tool: "pen", color: "#000", size: 3, t0: 0, input: "pen", device: "d", pts: [x, y, 0.5, 1, 0, 0, x + 40, y + 20, 0.5, 1, 0, 8], ...(layerId ? { layerId } : {}) } }) as unknown as StrokeEntity;

// Attempt 1 (the first layer, untagged), Attempt 2 and Corrections, drawn over the same spot.
const first = at("first", undefined, 100, 100);
const second = at("second", "a2", 100, 100);
const fix = at("fix", "c1", 100, 100);
const all = [first, second, fix];
const layers: InkLayer[] = [{ id: DEFAULT_LAYER, name: "Attempt 1", createdAt: 0 }, { id: "a2", name: "Attempt 2", createdAt: 1 }, { id: "c1", name: "Corrections", kind: "correction", createdAt: 2 }];

const el = { getBoundingClientRect: () => ({ left: 0, top: 0, height: 600 }), setPointerCapture() {} } as unknown as HTMLElement;
/** A section as SectionView builds it: the controller gets the active layer's strokes only. */
const section = (view: LayerView) => ({ id: "sec", el, strokes: () => splitByLayer(all, view, true).active });
const ev = (type: string, x: number, y: number) =>
  ({ type, pointerType: "pen", button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 7, clientX: x, clientY: y, pressure: 0.5, timeStamp: 1, preventDefault() {} }) as unknown as PointerEvent;

async function controller(kind: "pen" | "eraser" | "lasso") {
  const { InkController } = await import("@/ink/controller");
  const selections: unknown[] = [];
  const c = new InkController("nb", { kind, penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 30 }, { onSelection: (s) => selections.push(s), onDragging() {}, onTextCreate() {} });
  return { c, selections };
}

beforeEach(() => {
  store.putEntities.mockClear();
  store.setDeleted.mockClear();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 100, innerHeight: 100 });
});
afterEach(() => vi.unstubAllGlobals());

describe("layers and the view", () => {
  it("has the first layer whether or not the notebook lists it", () => {
    expect(notebookLayers(undefined).map((l) => l.id)).toEqual([DEFAULT_LAYER]);
    expect(notebookLayers({ layers: layers.slice(1) }).map((l) => l.id)).toEqual([DEFAULT_LAYER, "a2", "c1"]);
  });

  it("keeps a view to the notebook's layers, the active one never hidden", () => {
    expect(normalizeView(undefined, layers)).toEqual(DEFAULT_VIEW);
    const v = normalizeView({ activeLayerId: "a2", hiddenLayerIds: ["a2", DEFAULT_LAYER, "gone"], overlayLayerIds: ["c1"], overlayOpacity: 7 }, layers);
    expect(v).toEqual({ activeLayerId: "a2", hiddenLayerIds: [DEFAULT_LAYER], overlayLayerIds: ["c1"], overlayOpacity: DEFAULT_VIEW.overlayOpacity });
    // An active layer that was deleted falls back to the first.
    expect(normalizeView({ activeLayerId: "gone" }, layers).activeLayerId).toBe(DEFAULT_LAYER);
    expect(layerRole("c1", v)).toBe("overlay");
    expect(layerRole(DEFAULT_LAYER, v)).toBe("hidden");
  });

  it("splits a section's ink by how it's shown; one layer is all active", () => {
    const v: LayerView = { activeLayerId: "a2", hiddenLayerIds: [DEFAULT_LAYER], overlayLayerIds: ["c1"], overlayOpacity: 0.3 };
    const s = splitByLayer(all, v, true);
    expect([s.active.map((x) => x.id), s.visible.map((x) => x.id), s.overlay.map((x) => x.id)]).toEqual([["second"], [], ["fix"]]);
    expect(splitByLayer(all, v, false).active).toBe(all);
  });

  it("tags ink for a layer; the first layer's stays untagged", () => {
    const d = first.data as StrokeData;
    expect(onLayer(d, "a2").layerId).toBe("a2");
    expect(onLayer({ ...d, layerId: "a2" }, DEFAULT_LAYER)).not.toHaveProperty("layerId");
    expect(onLayer(d, DEFAULT_LAYER)).toBe(d);
  });
});

describe("writing, erasing and lassoing on the active layer only", () => {
  // Attempt 1 hidden, Corrections overlaid faintly, writing on Attempt 2.
  const view: LayerView = { activeLayerId: "a2", hiddenLayerIds: [DEFAULT_LAYER], overlayLayerIds: ["c1"], overlayOpacity: 0.3 };

  it("puts new ink on the active layer", async () => {
    const { c } = await controller("pen");
    c.setActiveLayer("a2");
    const sec = section(view);
    c.down(ev("pointerdown", 300, 300), sec);
    c.move(ev("pointermove", 340, 320), sec);
    c.up(ev("pointerup", 340, 320));
    await vi.waitFor(() => expect(store.putEntities).toHaveBeenCalled());
    expect((store.putEntities.mock.calls[0][0] as StrokeEntity[])[0].data.layerId).toBe("a2");

    store.putEntities.mockClear();
    c.setActiveLayer(DEFAULT_LAYER);
    c.down(ev("pointerdown", 300, 300), sec);
    c.move(ev("pointermove", 340, 320), sec);
    c.up(ev("pointerup", 340, 320));
    await vi.waitFor(() => expect(store.putEntities).toHaveBeenCalled());
    expect((store.putEntities.mock.calls[0][0] as StrokeEntity[])[0].data).not.toHaveProperty("layerId");
  });

  it("erases only the active layer's stroke where three layers overlap", async () => {
    const { c } = await controller("eraser");
    c.setActiveLayer("a2");
    const sec = section(view);
    c.down(ev("pointerdown", 90, 110), sec);
    c.move(ev("pointermove", 160, 115), sec);
    c.up(ev("pointerup", 160, 115));
    expect(store.setDeleted.mock.calls.flatMap((call) => call[0] as string[])).toEqual(["second"]);
  });

  it("with the first layer active and the others shown, still erases only the first's", async () => {
    const { c } = await controller("eraser");
    const sec = section({ activeLayerId: DEFAULT_LAYER, hiddenLayerIds: [], overlayLayerIds: [], overlayOpacity: 0.3 });
    c.down(ev("pointerdown", 90, 110), sec);
    c.move(ev("pointermove", 160, 115), sec);
    c.up(ev("pointerup", 160, 115));
    expect(store.setDeleted.mock.calls.flatMap((call) => call[0] as string[])).toEqual(["first"]);
  });

  it("lassoes only the active layer's strokes", async () => {
    const { c } = await controller("lasso");
    c.setActiveLayer("a2");
    const sec = section(view);
    for (const [t, x, y] of [["pointerdown", 50, 50], ["pointermove", 250, 50], ["pointermove", 250, 250], ["pointermove", 50, 250], ["pointermove", 50, 55]] as const) { if (t === "pointerdown") c.down(ev(t, x, y), sec); else c.move(ev(t, x, y), sec); }
    c.up(ev("pointerup", 50, 55));
    expect([...(c.selection?.ids ?? [])]).toEqual(["second"]);
    // Switching layer lets the selection go.
    c.setActiveLayer(DEFAULT_LAYER);
    expect(c.selection).toBeNull();
  });
});
