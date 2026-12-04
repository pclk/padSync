// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialNear, INITIAL_SECTIONS, mountedSections, PIN_NEIGHBOURS } from "@/lib/section-window";
import { SectionSlot } from "@/components/SectionSlot";

// Long notebooks mount only the sections near the screen (PS-107): every section keeps a slot of
// its measured height, so scrolling, jumping, following the iPad and restoring the place work for
// every section; only mounted ones run their ink, text box and picture queries.

const order = Array.from({ length: 300 }, (_, i) => `s${i}`);

describe("which sections mount", () => {
  it("mounts those near the screen, not all 300", () => {
    const near = new Set(["s10", "s11", "s12"]);
    expect([...mountedSections(order, near, [])]).toEqual(["s10", "s11", "s12"]);
  });

  it("keeps pinned pages mounted with their neighbours, wherever they are", () => {
    // A jump to 250, the iPad on 120, a selection on 5, while the screen is near 10.
    const m = mountedSections(order, new Set(["s10"]), ["s250", "s120", "s5", null, undefined, "gone"]);
    for (const id of ["s10", "s249", "s250", "s251", "s119", "s120", "s121", "s4", "s5", "s6"]) expect(m.has(id), id).toBe(true);
    expect(m.size).toBe(1 + 3 * (2 * PIN_NEIGHBOURS + 1));
  });

  it("clamps neighbours at the ends and ignores near ids that aren't sections", () => {
    expect([...mountedSections(order, new Set(["nope"]), ["s0", "s299"])].sort()).toEqual(["s0", "s1", "s298", "s299"]);
  });

  it("starts around the saved place, or at the top", () => {
    expect([...initialNear(order)]).toEqual(order.slice(0, INITIAL_SECTIONS));
    expect([...initialNear(order, "s200")]).toEqual(order.slice(199, 199 + INITIAL_SECTIONS));
    expect([...initialNear(order, "missing")]).toEqual(order.slice(0, INITIAL_SECTIONS));
  });
});

describe("a section's slot", () => {
  let root: Root;
  let host: HTMLDivElement;
  const heights = new Map<string, number>();
  const registered = new Map<string, HTMLElement>();
  const register = (id: string, el: HTMLElement | null) => void (el ? registered.set(id, el) : registered.delete(id));
  let mountedCount = 0;
  const Page = () => {
    useState(() => { mountedCount++; });
    return createElement("section", { "data-section-id": "a" }, "page");
  };
  const slot = (mounted: boolean, scale = 1) =>
    createElement(SectionSlot, { id: "a", mounted, scale, estimate: 1000, heights, register, topInset: 56 }, createElement(Page));

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    heights.clear();
    registered.clear();
    mountedCount = 0;
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
  });
  afterEach(() => { act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

  it("holds the estimate's height when away, scaled by the zoom, and registers either way", () => {
    act(() => root.render(slot(false, 0.5)));
    const el = host.querySelector<HTMLElement>("[data-section-slot=a]")!;
    expect(el.style.height).toBe("500px");
    expect(el.querySelector("section")).toBeNull();
    expect(registered.get("a")).toBe(el);
    expect(mountedCount).toBe(0);
  });

  it("mounts the section when near, notes its height, and keeps that height when away again", () => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(1400);
    act(() => root.render(slot(true, 2)));
    const el = host.querySelector<HTMLElement>("[data-section-slot=a]")!;
    expect(el.querySelector("[data-section-id=a]")).not.toBeNull();
    expect(el.style.height).toBe("");
    expect(heights.get("a")).toBe(700); // in notebook units
    act(() => root.render(slot(false, 2)));
    expect(el.querySelector("section")).toBeNull();
    expect(el.style.height).toBe("1400px");
    expect(registered.get("a")).toBe(el); // the same slot: jumps still find it
  });
});

// The chat's whole-notebook context renders each picked page; pages the editor hasn't mounted are
// drawn off screen instead of being sent without a picture.
const printed = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock("@/lib/export", () => ({ sectionPng: vi.fn(async () => new Blob(["png"])) }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/components/PrintNotebook", () => ({
  withOffscreenSection: async (s: { id: string }, _i: number, withEl: (el: HTMLElement) => Promise<unknown>) => {
    printed.ids.push(s.id);
    return withEl(document.createElement("section"));
  },
}));

describe("a section mounting again", () => {
  it("is held at its known height until it measures in, at most a second", () => {
    vi.useFakeTimers();
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    const own = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(500); // still at its minimum
    const heights = new Map([["a", 700]]);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const slot = (mounted: boolean) => createElement(SectionSlot, { id: "a", mounted, scale: 2, estimate: 100, heights, register: () => {}, topInset: 56 }, createElement("section"));
    act(() => root.render(slot(true)));
    const el = host.querySelector<HTMLElement>("[data-section-slot=a]")!;
    expect(el.style.minHeight).toBe("1400px");
    expect(heights.get("a")).toBe(700); // the short first layout isn't remembered
    own.mockReturnValue(1300); // it really is shorter now (ink erased)
    act(() => { vi.advanceTimersByTime(1000); });
    expect(el.style.minHeight).toBe("");
    expect(heights.get("a")).toBe(650);
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
});

describe("renders for the chat's context", () => {
  it("draws pages that aren't mounted off screen", async () => {
    vi.stubGlobal("createImageBitmap", async () => ({ width: 10, height: 10, close() {} }));
    const { addRenders } = await import("@/lib/ask-bundle");
    const sections = ["a", "b", "c"].map((id) => ({ id, data: {} })) as never[];
    const inputs = ["a", "b", "c"].map((id) => ({ id, data: {}, notes: [], lastActivity: 0, inked: true, revision: "" })) as never[];
    const mountedEl = document.createElement("section");
    const o = { scope: "all", sectionIds: [], recentOnly: false, renders: true, notes: true, solutions: true, images: true, allowEdits: false, allowCode: false } as never;
    const out = await addRenders(inputs, sections, o, (id) => (id === "b" ? mountedEl : undefined));
    expect(printed.ids).toEqual(["a", "c"]);
    expect(out.map((s) => !!s.render)).toEqual([true, true, true]);
    vi.unstubAllGlobals();
  });
});
