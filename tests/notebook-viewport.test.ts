import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { panelWidth } from "@/lib/layout-mode";
import {
  DESKTOP_BAR_H,
  MAX_ZOOM,
  MIN_NOTEBOOK_VIEW,
  MIN_ZOOM,
  RAIL_INSET,
  SIDEBAR_W,
  TOOLBAR_H,
  clampZoom,
  columnLayout,
  fitZoom,
  gutterFor,
  overlayInsets,
  pinchPlacement,
  quietControls,
  revealRange,
  sidebarWidth,
  toolbarVariant,
  verticalPadding,
  type Insets,
  type PinchStart,
} from "@/lib/notebook-viewport";
import { DEFAULT_RAIL } from "@/lib/rail-layout";
import { PAGE_WIDTH, type DeviceKind, type StrokeData, type StrokeEntity } from "@/lib/types";

// The page must never be trapped under the header, the iPad rail, the Mac sidebar or the side
// panel: at any zoom from 25% up, panning has to bring every edge into the clear strip.

describe("zoom limits", () => {
  it("falls back to 100% for a non-finite zoom", () => {
    for (const z of [NaN, Infinity, -Infinity]) expect(clampZoom(z)).toBe(1);
  });

  it("goes down to 25% and up to 300%", () => {
    expect(MIN_ZOOM).toBe(0.25);
    expect(MAX_ZOOM).toBe(3);
    expect(clampZoom(-1)).toBe(MIN_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
    expect(clampZoom(0.1)).toBe(0.25);
    expect(clampZoom(0.25)).toBe(0.25);
    expect(clampZoom(0.3)).toBe(0.3);
    expect(clampZoom(9)).toBe(MAX_ZOOM);
  });

  it("fits the page to the clear strip, never above 100% or below 25%", () => {
    const wide = overlayInsets({ kind: "desktop", sidebarOpen: false, panelWidth: 0 });
    expect(fitZoom(3000, wide, 16, PAGE_WIDTH)).toBe(1);
    const tight = overlayInsets({ kind: "desktop", sidebarOpen: true, panelWidth: 1200 });
    expect(fitZoom(1440, tight, 16, PAGE_WIDTH)).toBe(MIN_ZOOM);
    const half = overlayInsets({ kind: "desktop", sidebarOpen: true, panelWidth: 720 });
    expect(fitZoom(1440, half, 16, PAGE_WIDTH)).toBeCloseTo((1440 - 720 - SIDEBAR_W.expanded - 32) / PAGE_WIDTH);
  });
});

describe("toolbar per device", () => {
  it("keeps the floating rail on the iPad and docks a sidebar on the Mac", () => {
    expect(toolbarVariant("ipad")).toBe("rail");
    expect(toolbarVariant("desktop")).toBe("sidebar");
  });

  it("insets the iPad by the rail whatever the stored sidebar state", () => {
    for (const sidebarOpen of [true, false]) {
      expect(overlayInsets({ kind: "ipad", sidebarOpen, panelWidth: 0 })).toEqual({ top: TOOLBAR_H, right: 0, bottom: 0, left: RAIL_INSET });
    }
  });

  it("insets the Mac by the sidebar, expanded or collapsed, and the panel", () => {
    expect(overlayInsets({ kind: "desktop", sidebarOpen: true, panelWidth: 500 })).toEqual({ top: DESKTOP_BAR_H, right: 500, bottom: 0, left: SIDEBAR_W.expanded });
    expect(overlayInsets({ kind: "desktop", sidebarOpen: false, panelWidth: 0 }).left).toBe(SIDEBAR_W.collapsed);
  });

  it("gives the page the whole window beside the panel while the bar and tools are out of sight", () => {
    expect(overlayInsets({ kind: "desktop", sidebarOpen: false, quiet: true, panelWidth: 500 })).toEqual({ top: 0, right: 500, bottom: 0, left: 0 });
    // Tools docked on purpose keep their place.
    expect(overlayInsets({ kind: "desktop", sidebarOpen: true, quiet: true, panelWidth: 0 })).toEqual({ top: 0, right: 0, bottom: 0, left: SIDEBAR_W.expanded });
    expect(sidebarWidth(false, true)).toBe(0);
    expect(sidebarWidth(false)).toBe(SIDEBAR_W.collapsed);
  });

  it("only hides them from a mouse or trackpad with no touch screen", () => {
    const media = (matching: string[]) => vi.stubGlobal("window", {}) && vi.stubGlobal("matchMedia", (q: string) => ({ matches: matching.includes(q) }));
    media(["(pointer: fine)"]);
    expect(quietControls()).toBe(true);
    media(["(pointer: fine)", "(any-pointer: coarse)"]);
    expect(quietControls()).toBe(false);
    media(["(any-pointer: coarse)"]);
    expect(quietControls()).toBe(false);
    vi.unstubAllGlobals();
  });
});

describe("panel width beside the notebook", () => {
  it("keeps the 50/50 and 25/75 split where the window has room", () => {
    expect(panelWidth("half", 1440)).toBe(720);
    expect(panelWidth("chat", 2560)).toBe(1920);
    expect(panelWidth("chat", 1440)).toBe(1440 - MIN_NOTEBOOK_VIEW);
    expect(panelWidth("chat", 1440, SIDEBAR_W.expanded)).toBe(1440 - SIDEBAR_W.expanded - MIN_NOTEBOOK_VIEW);
    expect(panelWidth("half", 901)).toBe(451);
  });

  it("leaves a whole 25% page beside chat with the sidebar either way", () => {
    for (const vw of [1280, 1440, 1512, 1728, 1920]) {
      for (const sidebarOpen of [true, false]) {
        const left = sidebarOpen ? SIDEBAR_W.expanded : SIDEBAR_W.collapsed;
        const w = panelWidth("chat", vw, left);
        expect(vw - left - w).toBeGreaterThanOrEqual(MIN_NOTEBOOK_VIEW);
        const insets = overlayInsets({ kind: "desktop", sidebarOpen, panelWidth: w });
        const zoom = fitZoom(vw, insets, gutterFor("desktop"), PAGE_WIDTH);
        expect(zoom).toBeGreaterThanOrEqual(MIN_ZOOM);
        expect(zoom).toBeLessThan(0.4);
        // Fitted, the whole page shows and nothing pans sideways.
        expect(columnLayout(vw, PAGE_WIDTH * zoom, insets, gutterFor("desktop")).maxScrollX).toBe(0);
      }
    }
  });

  it("still gives the panel a usable width in a narrow window", () => {
    expect(panelWidth("chat", 800)).toBe(800 - MIN_NOTEBOOK_VIEW);
    expect(panelWidth("chat", 600, SIDEBAR_W.expanded)).toBe(320);
    expect(panelWidth("half", 500, SIDEBAR_W.expanded)).toBe(250);
  });
});

type Case = { kind: DeviceKind; vw: number; vh: number; sidebarOpen: boolean; panel: "closed" | "half" | "chat"; zoom: number };
function cases(): Case[] {
  const out: Case[] = [];
  const zooms = [MIN_ZOOM, 0.3, 0.4, 0.5, 0.75, 1, 1.5, 2, MAX_ZOOM];
  for (const vw of [800, 1024, 1280, 1440, 1512, 1728, 2560])
    for (const sidebarOpen of [true, false])
      for (const panel of ["closed", "half", "chat"] as const)
        for (const zoom of zooms) out.push({ kind: "desktop", vw, vh: 860, sidebarOpen, panel, zoom });
  // iPad Pro 13" landscape and portrait, iPad Air 11" landscape; the iPad panel is 360 px.
  for (const [vw, vh] of [[1376, 1032], [1032, 1376], [1180, 820]])
    for (const panel of ["closed", "half"] as const)
      for (const zoom of zooms) out.push({ kind: "ipad", vw, vh, sidebarOpen: true, panel, zoom });
  return out;
}
function setup(c: Case) {
  const left = c.kind === "desktop" ? (c.sidebarOpen ? SIDEBAR_W.expanded : SIDEBAR_W.collapsed) : 0;
  const pw = c.panel === "closed" ? 0 : c.kind === "ipad" ? 360 : panelWidth(c.panel, c.vw, left);
  const insets: Insets = overlayInsets({ kind: c.kind, sidebarOpen: c.sidebarOpen, panelWidth: pw });
  const gutter = gutterFor(c.kind);
  const pageW = PAGE_WIDTH * c.zoom;
  return { insets, gutter, pageW, layout: columnLayout(c.vw, pageW, insets, gutter) };
}
const label = (c: Case) => `${c.kind} ${c.vw}x${c.vh} sidebar:${c.sidebarOpen} panel:${c.panel} zoom:${c.zoom}`;

describe("pan bounds", () => {
  it("brings every column of the page into the clear strip", () => {
    for (const c of cases()) {
      const { insets, pageW, layout } = setup(c);
      for (let x = 0; x <= pageW; x += Math.max(4, pageW / 64)) {
        expect(revealRange(layout.left + x, layout, c.vw, insets), `${label(c)} x=${x}`).not.toBeNull();
      }
      expect(revealRange(layout.left + pageW, layout, c.vw, insets), `${label(c)} right edge`).not.toBeNull();
    }
  });

  it("clears the left tools at rest and the right panel at full scroll, with a gutter", () => {
    for (const c of cases()) {
      const { insets, gutter, pageW, layout } = setup(c);
      // Scrolled fully left: the left edge sits right of the rail or sidebar.
      expect(layout.left, label(c)).toBeGreaterThanOrEqual(insets.left);
      // Scrolled fully right: the right edge sits left of the side panel.
      expect(layout.left + pageW - layout.maxScrollX, label(c)).toBeLessThanOrEqual(c.vw - insets.right);
      if (layout.maxScrollX > 0) {
        expect(layout.left - insets.left).toBe(gutter);
        expect(c.vw - insets.right - (layout.left + pageW - layout.maxScrollX)).toBeCloseTo(gutter);
      }
    }
  });

  it("centres a page that fits and does not let it pan sideways", () => {
    for (const c of cases()) {
      const { insets, gutter, pageW, layout } = setup(c);
      if (pageW + 2 * gutter > c.vw - insets.left - insets.right) continue;
      expect(layout.maxScrollX).toBe(0);
      expect(layout.contentWidth).toBe(c.vw);
      expect(layout.left - insets.left).toBeCloseTo(c.vw - insets.right - (layout.left + pageW));
    }
  });

  it("leaves room above the first page and below the last to clear the header", () => {
    for (const c of cases()) {
      const { insets, gutter } = setup(c);
      const v = verticalPadding(insets, gutter);
      expect(v.top).toBe((c.kind === "ipad" ? TOOLBAR_H : DESKTOP_BAR_H) + gutter);
      // The last page's bottom edge can scroll up to mid-screen, well clear of anything at the bottom.
      const bottom = Math.max(c.vh * v.bottomShare, v.bottomMin);
      expect(bottom).toBeGreaterThanOrEqual(insets.bottom + gutter);
      expect(bottom).toBeGreaterThanOrEqual(c.vh / 2);
    }
  });

  it("frees the strip of the iPad page that the rail used to cover", () => {
    const { insets, layout } = setup({ kind: "ipad", vw: 1376, vh: 1032, sidebarOpen: true, panel: "closed", zoom: 1 });
    expect(layout.left).toBeGreaterThanOrEqual(RAIL_INSET);
    expect(revealRange(layout.left + PAGE_WIDTH, layout, 1376, insets)).not.toBeNull();
  });
});

// Live ink maps client points through each section's own rect, so where the column sits (centred,
// gutter-offset, scrolled sideways) must not move the stored stroke.
const store = vi.hoisted(() => ({
  putEntities: vi.fn(async (rows: StrokeEntity[]) => rows.map((r) => ({ ...r, hlc: "h1" }))),
  newEntity: (kind: string, notebookId: string, parentId: string, data: unknown) => ({ id: `s${Math.random()}`, kind, notebookId, parentId, data, hlc: "", deleted: 0, dirty: 1 }),
  logEvent: vi.fn(async () => {}),
  setDeleted: vi.fn(async () => {}),
  moveStrokes: vi.fn(async () => {}),
}));
vi.mock("@/lib/store", () => store);
vi.mock("@/lib/db", () => ({ db: {}, deviceId: () => "dev" }));
vi.mock("@/components/SyncBadge", () => ({ SyncBadge: () => null }));

describe("ink coordinates under the new layout", () => {
  beforeEach(() => {
    store.putEntities.mockClear();
    vi.stubGlobal("requestAnimationFrame", () => 1);
    vi.stubGlobal("window", { devicePixelRatio: 2, innerWidth: 1440, innerHeight: 900 });
    vi.stubGlobal("Path2D", class { moveTo() {} lineTo() {} quadraticCurveTo() {} arc() {} closePath() {} });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("stores the same page points at any zoom, panel and pan position", async () => {
    const { InkController } = await import("@/ink/controller");
    const tool = { kind: "pen" as const, penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 };
    const page = [[40, 30], [700, 120], [PAGE_WIDTH - 10, 400]];
    const combos: Case[] = [
      { kind: "desktop", vw: 1440, vh: 900, sidebarOpen: true, panel: "chat", zoom: MIN_ZOOM },
      { kind: "desktop", vw: 1440, vh: 900, sidebarOpen: false, panel: "half", zoom: 1.5 },
      { kind: "ipad", vw: 1376, vh: 1032, sidebarOpen: true, panel: "closed", zoom: 1 },
      { kind: "ipad", vw: 1032, vh: 1376, sidebarOpen: true, panel: "half", zoom: 2 },
    ];
    for (const c of combos) {
      const { layout } = setup(c);
      for (const scrollX of [0, layout.maxScrollX]) {
        store.putEntities.mockClear();
        const ctrl = new InkController("nb", tool, { onSelection() {}, onDragging() {}, onTextCreate() {} });
        ctrl.configure(tool, c.zoom);
        const top = 200 - 3000 * c.zoom; // a section well down the notebook, scrolled into view
        const el = { getBoundingClientRect: () => ({ left: layout.left - scrollX, top }), setPointerCapture() {} } as unknown as HTMLElement;
        const sec = { id: "sec", el, strokes: () => [] };
        const ev = (type: string, [x, y]: number[], t: number) =>
          ({ type, pointerType: "pen", button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, clientX: layout.left - scrollX + x * c.zoom, clientY: top + y * c.zoom, pressure: 0.5, timeStamp: t, preventDefault() {} }) as unknown as PointerEvent;
        ctrl.down(ev("pointerdown", page[0], 100), sec);
        ctrl.move(ev("pointermove", page[1], 120), sec);
        ctrl.move(ev("pointermove", page[2], 140), sec);
        ctrl.up(ev("pointerup", page[2], 141));
        await vi.waitFor(() => expect(store.putEntities).toHaveBeenCalledTimes(1));
        const data = store.putEntities.mock.calls[0][0][0].data as StrokeData;
        const xy = [0, 6, 12].map((i) => [data.pts[i], data.pts[i + 1]]);
        xy.forEach(([x, y], i) => {
          expect(x, `${label(c)} scroll ${scrollX}`).toBeCloseTo(page[i][0], 1);
          expect(y).toBeCloseTo(page[i][1], 1);
        });
      }
    }
  });
});

describe("toolbar markup per device", () => {
  afterEach(() => vi.unstubAllGlobals());

  const tool = { kind: "pen" as const, penColor: "#111827", penSize: 2.2, hlColor: "#facc15", hlSize: 14, eraserSize: 12 };
  const render = async (extra: Record<string, unknown>) => {
    const { Toolbar } = await import("@/components/Toolbar");
    const base = { title: "t", tool, setTool() {}, canUndo: true, canRedo: false, onUndo() {}, onRedo() {}, zoom: 0.25, onZoomReset() {}, panelOpen: false, onTogglePanel() {} };
    return renderToStaticMarkup(createElement(Toolbar, { ...base, ...extra }));
  };

  it("floats the iPad's rail at the left edge, inside a tap zone, with a settings gear", async () => {
    const html = await render({});
    expect(html).toContain('data-dock="left"');
    expect(html).toContain("data-tap-zone");
    expect(html).toContain("tool-rail flex flex-col");
    expect(html).toContain('aria-label="Toolbar settings"');
    expect(html).not.toContain("tool-sidebar");
    expect(html).toContain(">25%<");
  });

  it("lays the rail out as configured: hidden items gone, order kept, docked at the bottom in a row", async () => {
    const rail = { ...DEFAULT_RAIL, order: ["text", ...DEFAULT_RAIL.order.filter((i) => i !== "text")], hidden: ["highlighter"], dock: "bottom" };
    const html = await render({ rail });
    expect(html).toContain('data-dock="bottom"');
    expect(html).toContain("tool-rail flex flex-row");
    expect(html).not.toContain('aria-label="Highlighter"');
    expect(html.indexOf('aria-label="Text"')).toBeLessThan(html.indexOf('aria-label="Pen"'));
  });

  it("docks a labelled sidebar on the Mac that collapses to icons", async () => {
    const open = await render({ variant: "sidebar", sidebarOpen: true });
    expect(open).not.toContain("tool-rail");
    expect(open).toContain('data-state="expanded"');
    expect(open).toContain(`width:${SIDEBAR_W.expanded}px`);
    expect(open).toContain('aria-label="Collapse tools"');
    for (const label of ["Pen", "Highlighter", "Eraser", "Lasso", "Text"]) expect(open).toContain(`>${label}</span>`);
    expect(open).toContain('aria-label="Color #1d4ed8"');

    const closed = await render({ variant: "sidebar", sidebarOpen: false });
    expect(closed).toContain('data-state="collapsed"');
    expect(closed).toContain(`width:${SIDEBAR_W.collapsed}px`);
    expect(closed).toContain('aria-label="Expand tools"');
    expect(closed).not.toContain(">Pen</span>");
    // Tools and undo/redo stay one click away while collapsed.
    for (const label of ["Pen", "Highlighter", "Eraser", "Lasso", "Text", "Undo", "Redo"]) expect(closed).toContain(`aria-label="${label}"`);
  });

  it("puts the collapsed tools and the bar past the window's edges for a mouse, and docks open tools", async () => {
    const closed = await render({ variant: "sidebar", sidebarOpen: false, quiet: true });
    expect(closed).toContain("edge-left");
    expect(closed).toContain("top:0");
    const open = await render({ variant: "sidebar", sidebarOpen: true, quiet: true });
    expect(open).not.toContain("edge-left");
    // Every tool is there when they come, whichever is in use.
    for (const label of ["Pen", "Highlighter", "Eraser", "Lasso", "Text", "Undo", "Redo"]) expect(closed).toContain(`aria-label="${label}"`);
    expect(await render({ variant: "sidebar", sidebarOpen: false })).not.toContain("edge-left");

    const { NotebookNavigation } = await import("@/components/NotebookNavigation");
    const nav = { title: "t", sections: [], current: 0, label: () => "", jump() {} };
    const bar = (quiet: boolean) => renderToStaticMarkup(createElement(NotebookNavigation, { nav, zoom: 1, onZoom() {}, panelOpen: true, onTogglePanel() {}, follow: null, quiet }));
    expect(bar(true)).toContain("edge-top");
    expect(bar(false)).not.toContain("edge-top");
  });

  it("prioritises an exact page number and keeps same-named headings reachable", async () => {
    const { matchingPages } = await import("@/components/NotebookNavigation");
    const pages = ["Part 3", "Maps", "Page 3", "Maps"];
    expect(matchingPages(pages, " 3 ")).toEqual([2, 0]);
    expect(matchingPages(pages, "MAP")).toEqual([1, 3]);
    expect(matchingPages(pages, "")).toEqual([0, 1, 2, 3]);
    expect(matchingPages(pages, "10")).toEqual([]);
  });

  it("keeps navigation, title and zoom available with either desktop tool layout", async () => {
    const { NotebookNavigation } = await import("@/components/NotebookNavigation");
    const nav = { title: "MA1301 Pack 4", sections: [{ id: "one" }, { id: "two" }] as import("@/lib/types").SectionEntity[],
      current: 1, label: () => "Limits", jump() {}, returnToPlace() {} };
    const header = renderToStaticMarkup(createElement(NotebookNavigation, {
      nav, zoom: 0.25, onZoom() {}, panelOpen: true, onTogglePanel() {}, follow: null,
    }));
    for (const text of ["Library", "MA1301 Pack 4", "Limits", "25%", "Page 2 of 2", "Return to last position", "Toggle side panel"]) expect(header).toContain(text);
    expect(header).toMatch(/aria-label="Next page" disabled/);
    expect(header).not.toMatch(/aria-label="Previous page" disabled/);
    const layout = { mode: "half" as const, setMode() {} };
    const open = await render({ variant: "sidebar", sidebarOpen: true, layout, onToggleQuestions() {} });
    for (const text of [">Half", ">Drawing", ">Chat", ">Questions only</span>"]) expect(open).toContain(text);
    const closed = await render({ variant: "sidebar", sidebarOpen: false, layout });
    expect(closed).toContain('aria-label="Layout: half"');
    // The iPad's rail gets a floating pill instead.
    const ipad = await render({});
    expect(ipad).not.toContain("<header");
    expect(ipad).toContain('aria-label="Notebook"');
  });
});

describe("rail dock insets", () => {
  it("reserves the rail's strip on whichever edge it is docked to", () => {
    const at = (railDock: "left" | "right" | "bottom", panelWidth = 0) => overlayInsets({ kind: "ipad", sidebarOpen: false, panelWidth, railDock });
    expect(at("left")).toEqual({ top: TOOLBAR_H, right: 0, bottom: 0, left: RAIL_INSET });
    expect(at("right", 360)).toEqual({ top: TOOLBAR_H, right: 360 + RAIL_INSET, bottom: 0, left: 0 });
    expect(at("bottom")).toEqual({ top: TOOLBAR_H, right: 0, bottom: RAIL_INSET, left: 0 });
    // The Mac sidebar ignores the rail's dock.
    expect(overlayInsets({ kind: "desktop", sidebarOpen: true, panelWidth: 0, railDock: "right" }).left).toBe(SIDEBAR_W.expanded);
  });
});

describe("pinch placement", () => {
  // iPad Pro 13" landscape, drawing panel closed: a 100% page is wider than the clear strip.
  const vw = 1376;
  const insets = overlayInsets({ kind: "ipad", sidebarOpen: false, panelWidth: 0 });
  const gutter = gutterFor("ipad");
  // A pinch started with the window scrolled to (sx, sy); the column sits where columnLayout says.
  const startAt = (zoom: number, sx: number, sy: number, anchor: [number, number]): PinchStart => {
    const col = columnLayout(vw, PAGE_WIDTH * zoom, insets, gutter);
    const top = verticalPadding(insets, gutter).top;
    const scaledHeight = 20 * 1032 * zoom;
    return { zoom, left: col.left - sx, top: top - sy, scrollX: sx, scrollY: sy, contentHeight: top + scaledHeight + 600, viewportH: 1024, scaledHeight, anchor, viewportW: vw, insets, gutter };
  };
  // Where the point first under the fingers ends up on screen.
  const anchorAfter = (p: PinchStart, s: number, mid: [number, number]) => {
    const r = pinchPlacement(p, s, mid);
    const k = r.zoom / p.zoom;
    return [r.left + (p.anchor[0] - p.left) * k, r.top + (p.anchor[1] - p.top) * k];
  };

  it("keeps the point under the fingers there while zooming and panning in open space", () => {
    const p = startAt(1, 46, 4000, [700, 500]);
    for (const [s, mid] of [[1.5, [700, 500]], [1.2, [650, 560]], [1.1, [720, 480]]] as [number, [number, number]][]) {
      const [x, y] = anchorAfter(p, s, mid);
      expect(x).toBeCloseTo(mid[0]);
      expect(y).toBeCloseTo(mid[1]);
    }
  });

  it("agrees with the column layout and scroll at the new zoom", () => {
    const p = startAt(1, 46, 4000, [700, 500]);
    const r = pinchPlacement(p, 1.5, [700, 500]);
    const col = columnLayout(vw, PAGE_WIDTH * 1.5, insets, gutter);
    expect(r.zoom).toBe(1.5);
    expect(r.left).toBeCloseTo(col.left - r.scrollX);
    expect(r.scrollX).toBeGreaterThanOrEqual(0);
    expect(r.scrollX).toBeLessThanOrEqual(col.maxScrollX);
  });

  it("stops at the side pan limits instead of jumping there on commit", () => {
    const col = columnLayout(vw, PAGE_WIDTH * 2, insets, gutter);
    // Scrolled fully left, dragging right: the page stays clear of the rail.
    const left = pinchPlacement(startAt(2, 0, 4000, [400, 500]), 1, [700, 500]);
    expect(left.scrollX).toBe(0);
    expect(left.left).toBe(col.left);
    // Scrolled fully right, dragging left: the page's right edge stays at the window edge less the gutter.
    const right = pinchPlacement(startAt(2, col.maxScrollX, 4000, [900, 500]), 1, [500, 500]);
    expect(right.scrollX).toBe(col.maxScrollX);
    expect(right.left + PAGE_WIDTH * 2).toBeCloseTo(vw - gutter);
  });

  it("centres a page zoomed out to fit, wherever the fingers are", () => {
    const r = pinchPlacement(startAt(1, 46, 4000, [300, 500]), 0.5, [300, 500]);
    const col = columnLayout(vw, PAGE_WIDTH * 0.5, insets, gutter);
    expect(col.maxScrollX).toBe(0);
    expect(r.scrollX).toBe(0);
    expect(r.left).toBe(col.left);
  });

  it("stops at the top and the bottom of the notebook", () => {
    const top = pinchPlacement(startAt(1, 0, 0, [700, 300]), 1, [700, 600]);
    expect(top.scrollY).toBe(0);
    expect(top.top).toBe(verticalPadding(insets, gutter).top);
    const p = startAt(1, 0, 0, [700, 300]);
    const maxScrollY = p.contentHeight - p.viewportH;
    const bottom = pinchPlacement({ ...p, scrollY: maxScrollY, top: p.top - maxScrollY }, 0.5, [700, 100]);
    // Zoomed out to half, the scalable column is half as tall and the scroll range shrinks with it.
    expect(bottom.scrollY).toBeCloseTo(maxScrollY - p.scaledHeight / 2);
  });

  it("knows a short notebook can only scroll as far as its zoomed height allows", () => {
    // One section at 25%: the notebook is shorter than the window (min-h-screen fills the rest),
    // so the window can't scroll. Pinching in to 50% near the bottom, dragging up: the commit can
    // only scroll as far as the column's new height reaches past the window, not further.
    const top = verticalPadding(insets, gutter).top;
    const scaledHeight = 1032 * MIN_ZOOM;
    const p: PinchStart = { ...startAt(MIN_ZOOM, 0, 0, [700, 900]), scaledHeight, contentHeight: top + scaledHeight + 600 };
    expect(p.contentHeight).toBeLessThan(p.viewportH);
    const r = pinchPlacement(p, 2, [700, 300]);
    const realMax = top + scaledHeight * 2 + 600 - 1024;
    expect(r.scrollY).toBeCloseTo(realMax);
  });

  it("resets about the page's left edge and the line under the header", () => {
    // The reset button: anchor and target are the same point, so that line stays put.
    const p = startAt(2, 50, 4000, [0, 0]);
    const at: [number, number] = [p.left, 66];
    const r = pinchPlacement({ ...p, anchor: at }, 1 / 2, at);
    expect(r.zoom).toBe(1);
    expect(r.top + (66 - p.top) / 2).toBeCloseTo(66);
    expect(r.left).toBeCloseTo(p.left);
  });

  it("keeps Mac ctrl+wheel steps inside the pan limits and the cursor's point under it", () => {
    // Each wheel event is its own placement from where the page is now.
    const mac = overlayInsets({ kind: "desktop", sidebarOpen: true, panelWidth: 0 });
    const g = gutterFor("desktop");
    const w = 1440;
    const cursor: [number, number] = [1400, 400];
    const col0 = columnLayout(w, PAGE_WIDTH * 0.9, mac, g);
    let p: PinchStart = { ...startAt(0.9, 0, 2000, cursor), viewportW: w, insets: mac, gutter: g, left: col0.left, scrollX: 0 };
    for (let i = 0; i < 30; i++) {
      const r = pinchPlacement(p, Math.exp(0.05), cursor);
      const col = columnLayout(w, PAGE_WIDTH * r.zoom, mac, g);
      expect(r.scrollX).toBeGreaterThanOrEqual(0);
      expect(r.scrollX).toBeLessThanOrEqual(col.maxScrollX);
      expect(r.left).toBeCloseTo(col.left - r.scrollX);
      const k = r.zoom / p.zoom;
      // Off the page's right edge the pan limit wins; otherwise the point stays under the cursor.
      if (r.scrollX < col.maxScrollX) expect(r.left + (cursor[0] - p.left) * k).toBeCloseTo(cursor[0]);
      p = { ...p, zoom: r.zoom, left: r.left, top: r.top, scrollX: r.scrollX, scrollY: r.scrollY, scaledHeight: p.scaledHeight * k, contentHeight: p.contentHeight + p.scaledHeight * (k - 1) };
    }
    expect(p.zoom).toBe(MAX_ZOOM);
  });

  it("only pans at the zoom limits", () => {
    const p = startAt(MAX_ZOOM, 1000, 4000, [700, 500]);
    const r = pinchPlacement(p, 1.4, [760, 520]);
    expect(r.zoom).toBe(MAX_ZOOM);
    expect(r.scrollX).toBeCloseTo(1000 - 60);
    expect(r.scrollY).toBeCloseTo(4000 - 20);
    expect(pinchPlacement(startAt(MIN_ZOOM, 0, 4000, [700, 500]), 0.5, [700, 500]).zoom).toBe(MIN_ZOOM);
  });
});
