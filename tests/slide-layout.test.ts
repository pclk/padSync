import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { pdfSections } from "@/lib/pdf-meta";
import { applyPdfRevision, planPdfRevision } from "@/lib/pdf-migration";
import { movedBy, onLeftHalf, slideChange, slideHalves } from "@/lib/slide-layout";
import { createNotebook, liveSections, newEntity, putEntities, setPaper } from "@/lib/store";
import type { Entity, SectionData, StrokeData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Slides on the left half of the page or across it, and what that does to a page already written on.

const wide = { width: 960, height: 540, text: "Slide" }, tall = { width: 210, height: 297, text: "Handout" };
const page = (half: boolean, p = wide) => ({ ...pdfSections("d", "L.pdf", [p], undefined, { half, paper: "dots" })[0], order: 1, createdAt: 1 }) as SectionData;
const ink = (id: string, x0: number, y0: number, x1: number, y1: number, more: Partial<StrokeData> = {}, on = "s") =>
  newEntity("stroke", "nb", on, { tool: "pen", color: "#111", size: 3, pts: [x0, y0, 0.5, 1, 0, 0, x1, y1, 0.5, 1, 0, 8], t0: 0, input: "pen", device: "d", ...more }, id) as Entity<"stroke", StrokeData>;
const go = (data: SectionData, rows: Entity[], half: boolean) => {
  const c = slideChange(data, rows, half)!;
  return { data: c.data, rows: rows.map((r) => ({ ...r, data: movedBy(r.kind, r.data as StrokeData, c.moves.get(r.id)!) })) as Entity<"stroke", StrokeData>[] };
};
const ends = (r: Entity<"stroke", StrokeData>) => [r.data.pts[0], r.data.pts[1], r.data.pts[6], r.data.pts[7]];

describe("a new notebook's slides", () => {
  it("takes the left half and keeps up to a screen to write in", () => {
    expect(page(true)).toMatchObject({ template: "dots", minHeight: 774, pdf: { width: 688, height: 387 } });
    expect(page(true, tall)).toMatchObject({ minHeight: 1032, pdf: { width: 688, height: 974 } });
    expect(page(false)).toMatchObject({ template: "plain", minHeight: 774, pdf: { height: 774 } });
    expect(page(false).pdf!.width).toBeUndefined();
    // A book keeps its notes margin whatever the last choice was.
    expect(pdfSections("d", "B.pdf", [wide], 0.32, { half: true, paper: "dots" })[0]).toMatchObject({ template: "plain", margin: { width: 0.32 }, pdf: { width: 936 } });
  });
});

describe("a page already written on", () => {
  it("shrinks writing with the slide, and brings it back exactly", () => {
    const before = [ink("a", 101.23, 700.57, 1300.01, 760.11, { pk: "AAAA", pkAt: [101.23, 700.57] })];
    const half = go(page(false), before, true);
    expect(half.data).toMatchObject({ minHeight: 774, pdf: { width: 688, height: 387 } });
    expect(ends(half.rows[0])).toEqual([50.615, 350.285, 650.005, 380.055]);
    // The iPad's copy of the stroke stays, with its new scale.
    expect(half.rows[0].data).toMatchObject({ size: 1.5, pk: "AAAA", pkAt: [101.23, 700.57], pkScale: 0.5 });
    const full = go(half.data, half.rows, false);
    expect(full.rows[0].data).toEqual(before[0].data);
    expect(full.data.pdf).toEqual(page(false).pdf);
  });

  it("puts notes beside the slide under it at full width, and back beside it", () => {
    // Writing on the slide, notes beside it, and an arrow from one to the other.
    const before = [ink("on", 40, 40, 300, 60), ink("note", 760, 80, 1300, 120), ink("low", 720, 600, 1000, 640), ink("arrow", 560, 200, 900, 220)];
    const full = go(page(true), before, false);
    expect(ends(full.rows[0])).toEqual([80, 80, 600, 120]);
    // One piece, from the left edge, clear of the slide and on the page.
    expect(full.rows.slice(1).map(ends)).toEqual([[200, 854, 740, 894], [160, 1374, 440, 1414], [0, 974, 340, 994]]);
    expect(full.rows[1].data.size).toBe(3);
    const back = go(full.data, full.rows, true);
    expect(back.rows.map((r) => r.data)).toEqual(before.map((r) => r.data));
    expect(back.data.pdf).toEqual(page(true).pdf);
  });

  it("keeps notes under a half slide under it", () => {
    const before = [ink("under", 40, 500, 300, 540)];
    const full = go(page(true), before, false);
    expect(ends(full.rows[0])).toEqual([40, 887, 300, 927]);
    expect(go(full.data, full.rows, true).rows[0].data).toEqual(before[0].data);
  });

  it("puts narrow notes from under a full slide beside it, and wide ones under it", () => {
    expect(ends(go(page(false), [ink("n", 40, 800, 500, 840)], true).rows[0])).toEqual([728, 26, 1188, 66]);
    expect(ends(go(page(false), [ink("w", 40, 800, 1200, 840)], true).rows[0])).toEqual([40, 413, 1200, 453]);
  });

  it("doesn't go back beside the slide when writing since no longer fits there", () => {
    const full = go(page(true), [ink("note", 760, 80, 1300, 120)], false);
    const back = go(full.data, [...full.rows, ink("since", 100, 900, 1300, 940)], true);
    expect(back.rows.map(ends)).toEqual([[72, 467, 612, 507], [100, 513, 1300, 553]]);
  });

  it("scales text boxes and pictures on the slide", () => {
    const box = newEntity("textbox", "nb", "s", { x: 100, y: 100, w: 420, text: "hi", fontSize: 20, color: "#111" }, "t"), pic = newEntity("image", "nb", "s", { x: 900, y: 300, w: 200, h: 100, src: "" }, "i");
    const half = go(page(false), [box, pic], true);
    expect(half.rows.map((r) => r.data)).toMatchObject([{ x: 50, y: 50, w: 210, fontSize: 10 }, { x: 450, y: 150, w: 100, h: 50 }]);
  });

  it("leaves books, blank pages and slides already so alone", () => {
    expect(slideChange(pdfSections("d", "B.pdf", [wide], 0.32)[0] as SectionData, [], true)).toBeNull();
    expect(slideChange({ order: 1, blocks: [], template: "dots", minHeight: 1032, createdAt: 1 } as unknown as SectionData, [], true)).toBeNull();
    expect(slideChange(page(true), [], true)).toBeNull();
  });
});

describe("what the Paper dialog offers", () => {
  it("knows this page's slide size, and every slide's when they agree", () => {
    const at = (d: SectionData) => ({ data: d }), blank = at({ order: 1, blocks: [], template: "dots", minHeight: 1032, createdAt: 1 } as unknown as SectionData), left = at(page(true)), full = at(page(false));
    expect(slideHalves([blank], blank)).toBeUndefined();
    expect(slideHalves([blank, left, left], left)).toEqual({ page: true, all: true });
    expect(slideHalves([left, full], full)).toEqual({ page: false, all: null });
    expect(slideHalves([blank, full], blank)).toEqual({ page: null, all: false });
  });
});

describe("stored", () => {
  beforeEach(async () => { await db.entities.clear(); });

  it("changes every slide with its ink from the Paper dialog, and leaves other pages", async () => {
    const nb = await createNotebook("L", [...pdfSections("d", "L.pdf", [wide, wide]), { blocks: [], template: "dots", minHeight: 1032 }]);
    const s = await liveSections(nb);
    await putEntities([ink("a", 100, 100, 200, 200, {}, s[0].id), ink("c", 100, 100, 200, 200, {}, s[2].id)]);
    const paper = { template: "lines", color: "white", weight: "normal", size: "screen" } as const;
    expect(await setPaper(nb, s.map((x) => x.id), paper, { resize: false, asDefault: false, half: true })).toBe(2);
    const after = await liveSections(nb);
    expect(after.map((x) => [onLeftHalf(x.data), x.data.template, x.data.minHeight])).toEqual([[true, "lines", 774], [true, "lines", 774], [false, "lines", 1032]]);
    const at = async (id: string) => ends((await db.entities.get(id)) as Entity<"stroke", StrokeData>);
    expect([await at("a"), await at("c")]).toEqual([[50, 50, 100, 100], [100, 100, 200, 200]]);
    // Paper alone leaves slides as they are.
    expect(await setPaper(nb, s.map((x) => x.id), paper, { resize: false, asDefault: false })).toBe(0);
    expect(onLeftHalf((await liveSections(nb))[0].data)).toBe(true);
  });

  it("keeps a slide's size when its PDF is replaced", async () => {
    const pages = [{ ...wide, text: "Relations on a set A are subsets of A times A" }, { ...wide, text: "Functions map every element of A to one of B" }];
    const nb = await createNotebook("L", pdfSections("v1", "L.pdf", [pages[0]], undefined, { half: true, paper: "grid" }));
    await applyPdfRevision(await planPdfRevision(nb, "v2", "L.pdf", pages));
    expect((await liveSections(nb)).map((x) => [x.data.pdf!.documentId, x.data.pdf!.width, x.data.pdf!.height, x.data.template])).toEqual([["v2", 688, 387, "grid"], ["v2", 688, 387, "grid"]]);
  });
});
