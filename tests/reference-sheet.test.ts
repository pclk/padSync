// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { addItem, computeAutoFit, estimate, exportReferenceSheetPdf, FONT_FLOOR_PT, formulaError, layoutSheet, newSheet, SheetOverflow } from "@/lib/reference-sheet";

vi.mock("@/lib/store", () => ({ updateData: vi.fn() }));

// A compact exam reference sheet (FT-039): equations, text and figures within 2 pages; too much is
// flagged, Auto-fit tightens it within readable floors, and export never makes a third page.

const FIG = "data:image/png;base64,AAAA";
function sheet(n: number) {
  let c = newSheet("C", "MA1521 sheet", 2);
  for (let i = 0; i < n; i++) {
    c = addItem(c, { kind: "formula", title: `Rule ${i}`, latex: "\\int u\\,dv = uv - \\int v\\,du" });
    c = addItem(c, { kind: "text", markdown: "Substitution: change the limits as well as the variable. ".repeat(3) });
    if (i % 3 === 0) c = addItem(c, { kind: "figure", src: FIG, width: 600, height: 400, caption: `Graph ${i}` });
  }
  return c;
}
const capture = vi.fn(async () => ({ jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), w: 10, h: 14, cssW: 595.28 / 0.75, cssH: 841.89 / 0.75 }));
const pages = async (b: Blob) => Number(/\/Count (\d+)/.exec(new TextDecoder("latin1").decode(new Uint8Array(await b.arrayBuffer())))![1]);

describe("the reference sheet", () => {
  it("fits a modest sheet in 2 A4 pages and exports it", async () => {
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
    const c = sheet(6);
    const l = layoutSheet(c);
    expect(l.fits).toBe(true);
    expect(l.pages.length).toBeLessThanOrEqual(2);
    const pdf = await exportReferenceSheetPdf(c, estimate, capture);
    expect(await pages(pdf)).toBeLessThanOrEqual(2);
    expect(new TextDecoder("latin1").decode(new Uint8Array(await pdf.arrayBuffer()))).toContain("/MediaBox [0 0 595.28 841.89]");
    vi.unstubAllGlobals();
  });

  it("flags too much, refuses to export it, and auto-fits within readable sizes", async () => {
    const c = sheet(40);
    const l = layoutSheet(c);
    expect(l.fits).toBe(false);
    expect(l.overflow.length).toBeGreaterThan(0);
    await expect(exportReferenceSheetPdf(c, estimate, capture)).rejects.toBeInstanceOf(SheetOverflow);
    const fitted = computeAutoFit(sheet(14));
    expect(fitted && layoutSheet(fitted).fits).toBe(true);
    expect(fitted!.fontSizePt).toBeGreaterThanOrEqual(FONT_FLOOR_PT);
    // Far too much: no setting fits without going below the floors.
    expect(computeAutoFit(sheet(200))).toBeNull();
  });

  it("flags a formula KaTeX can't read", () => {
    expect(formulaError("\\frac{1}{2}")).toBeNull();
    expect(formulaError("\\frac{1}{")).not.toBeNull();
  });
});
