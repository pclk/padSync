import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PAGE_WIDTH, type StrokeEntity } from "@/lib/types";

// Lassoed strokes can be dragged around the page by pressing anywhere in the selection box with
// the Pencil, a mouse or a finger; the move stays within the page.

const store = vi.hoisted(() => ({
  putEntities: vi.fn(async (rows: StrokeEntity[]) => rows.map((r) => ({ ...r, hlc: "h1" }))),
  newEntity: (kind: string, notebookId: string, parentId: string, data: unknown) => ({ id: `s${Math.random()}`, kind, notebookId, parentId, data, hlc: "", deleted: 0, dirty: 1 }),
  logEvent: vi.fn(async () => {}),
  setDeleted: vi.fn(async () => {}),
}));
vi.mock("@/ink/render", () => ({ strokePath: vi.fn(() => ({})), seedPath: vi.fn(), paintStroke: vi.fn(), cachedPath: vi.fn() }));
vi.mock("@/lib/store", () => store);
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "dev" }));

const stroke = { id: "a", kind: "stroke", data: { pts: [100, 100, 0.5, 1, 0, 0, 140, 120, 0.5, 1, 0, 8] } } as unknown as StrokeEntity;
const el = { getBoundingClientRect: () => ({ left: 0, top: 0, height: 600 }), setPointerCapture() {} } as unknown as HTMLElement;
const sec = { id: "sec", el, strokes: () => [stroke] };
const box = { minX: 100, minY: 100, maxX: 140, maxY: 120 };
const ev = (type: string, x: number, y: number, pointerType = "touch") =>
  ({ type, pointerType, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 7, clientX: x, clientY: y, pressure: 0.5, timeStamp: 1, preventDefault() {} }) as unknown as PointerEvent;

/** Where the last save put the stroke's two points. */
const moved = () => { const p = store.putEntities.mock.calls.at(-1)?.[0][0].data.pts; return p && [p[0], p[1], p[6], p[7]]; };

async function setup() {
  const { InkController } = await import("@/ink/controller");
  const onDragging = vi.fn();
  const c = new InkController("nb", { kind: "lasso", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 }, { onSelection() {}, onDragging, onTextCreate() {} });
  c.setSelection({ sectionId: "sec", ids: new Set(["a"]), box });
  return { c, onDragging };
}

beforeEach(() => {
  store.putEntities.mockClear();
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 100, innerHeight: 100 });
});
afterEach(() => vi.unstubAllGlobals());

describe("moving a lasso selection", () => {
  it("a finger press on the box drags the selected strokes", async () => {
    const { c, onDragging } = await setup();
    const target = { setPointerCapture: vi.fn() } as unknown as Element;
    c.grab(ev("pointerdown", 110, 110), sec, target);
    expect(onDragging).toHaveBeenCalledWith(new Set(["a"]));
    c.move(ev("pointermove", 150, 210), sec);
    c.up(ev("pointerup", 150, 210));
    await vi.waitFor(() => expect(moved()).toEqual([140, 200, 180, 220]));
    expect(c.selection?.box).toEqual({ minX: 140, minY: 200, maxX: 180, maxY: 220 });
    expect(c.isDrawing()).toBe(false);
  });

  it("a finger elsewhere on the page still does not draw", async () => {
    const { c } = await setup();
    c.down(ev("pointerdown", 400, 400), sec);
    expect(c.isDrawing()).toBe(false);
  });

  it("keeps the selection on the page", async () => {
    const { c } = await setup();
    c.grab(ev("pointerdown", 110, 110, "pen"), sec, { setPointerCapture() {} } as unknown as Element);
    c.move(ev("pointermove", -500, 5000, "pen"), sec);
    c.up(ev("pointerup", -500, 5000, "pen"));
    await vi.waitFor(() => expect(moved()).toEqual([0, 580, 40, 600]));
  });

  it("ignores a press when nothing is selected in that section", async () => {
    const { c, onDragging } = await setup();
    c.grab(ev("pointerdown", 110, 110), { ...sec, id: "other" }, { setPointerCapture() {} } as unknown as Element);
    expect(onDragging).not.toHaveBeenCalled();
    expect(c.isDrawing()).toBe(false);
  });
});

describe("clampMove", () => {
  it("allows moves inside the page and stops at its edges", async () => {
    const { clampMove } = await import("@/ink/controller");
    expect(clampMove(box, 10, 10, 600)).toEqual([10, 10]);
    expect(clampMove(box, PAGE_WIDTH, -1000, 600)).toEqual([PAGE_WIDTH - 140, -100]);
  });

  it("lets a box already past an edge move back in but not further out", async () => {
    const { clampMove } = await import("@/ink/controller");
    const out = { minX: -5, minY: 10, maxX: 20, maxY: 30 };
    expect(clampMove(out, -10, 0, 600)).toEqual([0, 0]);
    expect(clampMove(out, 10, 0, 600)).toEqual([10, 0]);
  });
});

describe("duplicating a lasso selection", () => {
  beforeEach(() => {
    store.putEntities.mockClear();
    store.setDeleted.mockClear();
    store.logEvent.mockClear();
  });

  it("copies the strokes a little down and right, leaves the originals, and selects the copy", async () => {
    const { c } = await setup();
    await c.duplicateSelection(sec);
    const [copies] = store.putEntities.mock.calls[0] as unknown as [StrokeEntity[]];
    expect(copies).toHaveLength(1);
    expect(copies[0].id).not.toBe("a");
    expect(copies[0].parentId).toBe("sec");
    expect(copies[0].data.pts).toEqual([124, 124, 0.5, 1, 0, 0, 164, 144, 0.5, 1, 0, 8]);
    expect(stroke.data.pts[0]).toBe(100);
    expect(c.selection?.ids).toEqual(new Set([copies[0].id]));
    expect(c.selection?.box).toEqual({ minX: 124, minY: 124, maxX: 164, maxY: 144 });
  });

  it("keeps the copy on the page at the bottom-right edge", async () => {
    const { c } = await setup();
    const corner = { minX: PAGE_WIDTH - 40, minY: 560, maxX: PAGE_WIDTH, maxY: 590 };
    c.setSelection({ sectionId: "sec", ids: new Set(["a"]), box: corner });
    await c.duplicateSelection(sec);
    expect(c.selection?.box).toEqual({ ...corner, minY: 570, maxY: 600 });
  });

  it("undo removes the copy and clears its selection; redo brings it back", async () => {
    const { c } = await setup();
    await c.duplicateSelection(sec);
    const id = [...c.selection!.ids][0];
    await c.undo.undo();
    expect(store.setDeleted).toHaveBeenLastCalledWith([id], true);
    expect(c.selection).toBeNull();
    await c.undo.redo();
    expect(store.setDeleted).toHaveBeenLastCalledWith([id], false);
  });

  it("gives the copies new times, so they paint above ink written since, in the originals' order", async () => {
    // Strokes paint in t0 order (paintStrokes): a copy that kept its original's t0 went under
    // anything drawn after the original, such as the line it was duplicated onto.
    const { InkController } = await import("@/ink/controller");
    const at = (id: string, t0: number, x: number) => ({ id, kind: "stroke", data: { tool: "pen", t0, pts: [x, 100, 0.5, 1, 0, 0, x + 10, 120, 0.5, 1, 0, 8] } }) as unknown as StrokeEntity;
    const strokes = [at("b", 2000, 120), at("a", 1000, 100), at("later", 5000, 300)];
    const c = new InkController("nb", { kind: "lasso", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 }, { onSelection() {}, onDragging() {}, onTextCreate() {} }, { now: () => 9000 });
    c.setSelection({ sectionId: "sec", ids: new Set(["a", "b"]), box });
    await c.duplicateSelection({ ...sec, strokes: () => strokes });
    const [copies] = store.putEntities.mock.calls[0] as unknown as [StrokeEntity[]];
    const t0 = (x: number) => copies.find((s) => s.data.pts[0] === x)!.data.t0;
    expect(t0(124)).toBeGreaterThan(5000);
    expect(t0(144)).toBeGreaterThan(t0(124));
    expect(Math.max(t0(124), t0(144))).toBeLessThanOrEqual(9000);
  });

  it("does nothing for another section's handle", async () => {
    const { c } = await setup();
    await c.duplicateSelection({ ...sec, id: "other" });
    expect(store.putEntities).not.toHaveBeenCalled();
  });
});

describe("lasso from a held finger", () => {
  const surface = { getBoundingClientRect: () => ({ left: 0, top: 0, right: 800, bottom: 600, height: 600 }), setPointerCapture() {} } as unknown as HTMLElement;
  const page = { id: "sec", el: surface, strokes: () => [stroke] };
  const make = async () => {
    const { InkController } = await import("@/ink/controller");
    const onSelection = vi.fn();
    // Whatever the tool: holding a finger lassoes even with the pen selected.
    const c = new InkController("nb", { kind: "pen", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 }, { onSelection, onDragging() {}, onTextCreate() {} });
    c.registerSection(page);
    return { c, onSelection };
  };
  const circle = (c: { extendFingerLasso: (x: number, y: number) => void }) => [[160, 90], [160, 140], [90, 140], [90, 90]].forEach(([x, y]) => c.extendFingerLasso(x, y));

  it("selects what the finger circled when it lifts", async () => {
    const { c } = await make();
    expect(c.beginFingerLasso(90, 90)).toBe(true);
    expect(c.isDrawing()).toBe(true);
    circle(c);
    c.endFingerLasso();
    expect(c.isDrawing()).toBe(false);
    expect([...(c.selection?.ids ?? [])]).toEqual(["a"]);
  });

  it("selects nothing when cancelled, and doesn't start off the page", async () => {
    const { c } = await make();
    c.beginFingerLasso(90, 90);
    circle(c);
    c.endFingerLasso(true);
    expect(c.selection).toBe(null);
    expect(c.isDrawing()).toBe(false);
    expect(c.beginFingerLasso(900, 90)).toBe(false);
  });

  it("leaves the Pencil's stroke alone, and pointer events never feed the finger's lasso", async () => {
    const { c } = await make();
    c.down(ev("pointerdown", 300, 300, "pen"), page);
    expect(c.beginFingerLasso(90, 90)).toBe(false);
    c.up(ev("pointerup", 300, 300, "pen"));
    c.beginFingerLasso(90, 90);
    c.move(ev("pointermove", 400, 400), page);
    c.up(ev("pointerup", 400, 400));
    expect(c.isDrawing()).toBe(true);
    c.endFingerLasso(true);
  });
});
