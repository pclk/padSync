import { it } from "vitest";
import { slideFrame } from "@/lib/pdf-meta";
import { movedBy, slideChange } from "@/lib/slide-layout";
import type { Entity, SectionData, StrokeData } from "@/lib/types";
import { rng, writeGolden } from "./write";

// A slide put on the left half of its page or across it, with what's written on the page
// (src/lib/slide-layout.ts), ported in ios/Packages/PadModel/Sources/PadModel/SlideLayout.swift: a page
// changed on one device has to end up as the other would have made it.

type Row = Pick<Entity, "id" | "kind" | "data">;

it("writes slides goldens", () => {
  const random = rng(41), n = (hi: number, lo = 0) => Math.round((lo + random() * (hi - lo)) * 100) / 100;
  const stroke = (id: string, x: number, y: number, w: number, h: number, more: Partial<StrokeData> = {}): Row => ({
    id, kind: "stroke", data: { tool: "pen", color: "#111111", size: n(6, 1), pts: Array.from({ length: 4 }, (_, i) => [x + (w * i) / 3, y + (h * i) / 3, 0.5, 1, 0, i * 8]).flat().map((v) => Math.round(v * 100) / 100), t0: 1, input: "pen", device: "d", ...more },
  });
  const page = (pdf: Partial<NonNullable<SectionData["pdf"]>>, more: Partial<SectionData> = {}) =>
    ({ order: 1, createdAt: 1, title: "1", blocks: [], template: "dots", minHeight: 774, pdf: { documentId: "d", name: "L.pdf", page: 1, text: "t", height: 774, ...pdf }, ...more }) as SectionData;
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const add = (name: string, data: SectionData, rows: Row[], half: boolean) => {
    const c = slideChange(data, rows, half);
    const moved = c && rows.map((r) => { const m = c.moves.get(r.id); return { ...r, data: m ? movedBy(r.kind, r.data as StrokeData, m) : r.data }; });
    cases.push({ name, input: { data, rows, half }, output: c && { data: c.data, rows: moved } });
    return c && { data: c.data, rows: moved! };
  };
  /** There and back, as an owner trying both sizes would. */
  const both = (name: string, data: SectionData, rows: Row[], half: boolean) => {
    const there = add(name, data, rows, half);
    if (there) add(`${name}-and-back`, there.data, there.rows, !half);
  };
  const half = { width: 688, height: 387 };
  const box: Row = { id: "t", kind: "textbox", data: { x: 100.5, y: 90, w: 420, text: "note", fontSize: 20, color: "#111111" } };
  const pic: Row = { id: "i", kind: "image", data: { x: 500, y: 120, w: 120, h: 90, src: "data:," } };
  both("nothing-written", page({}), [], true);
  both("on-a-full-slide", page({}), [stroke("a", 100.11, 700.07, 1200.33, 20, { pk: "AA", pkAt: [100.11, 700.07] }), box, pic], true);
  both("narrow-notes-under", page({}), [stroke("a", 100, 100, 50, 5), stroke("n", 40, 800, 500, 30)], true);
  both("wide-notes-under", page({}), [stroke("w", 40, 800, 1200, 30)], true);
  both("beside", page(half), [stroke("on", 40, 40, 200, 9), stroke("n", 760.4, 80, 500, 30), stroke("arrow", 560.7, 200, 300, 9), box, pic], false);
  both("beside-only", page(half), [stroke("n", 720, 10, 600, 700)], false);
  both("under-a-half-slide", page(half), [stroke("u", 40, 500, 300, 30)], false);
  both("all-round", page(half), [stroke("u", 40, 500, 900, 30), stroke("n", 800, 20, 300, 30)], false);
  add("written-since", page({ notesShift: [-688, 774] }), [stroke("n", 72, 854, 500, 30), stroke("since", 100, 900, 1200, 30)], true);
  add("a-book", page({ width: 936 }, { margin: { side: "right", width: 0.32 } }), [stroke("a", 1, 1, 9, 9)], true);
  add("a-blank-page", { ...page({}), pdf: undefined } as SectionData, [], true);
  add("already-so", page(half), [], true);
  add("odd-height", page({ height: 1947 }, { minHeight: 1947 }), [stroke("a", 1, 1900, 9, 9), stroke("empty", 0, 0, 0, 0, { pts: [] })], true);
  for (let i = 0; i < 12; i++) {
    const isHalf = i % 2 === 0, w = isHalf ? 688 : 1376, h = Math.round(n(w * 1.5, w * 0.5));
    both(`random-${i}`, page({ height: h, ...(isHalf ? { width: 688 } : {}) }), Array.from({ length: 9 }, (_, j) => { const x = n(1100), y = n(h * 2); return stroke(`s${j}`, x, y, n(1370 - x), n(60, -20)); }), !isHalf);
  }
  const sizes = [[960, 540], [1024, 768], [210, 297], [595.32, 841.92], [612, 792], [300, 2000]];
  cases.push({ name: "frames", input: { sizes }, output: sizes.flatMap(([w, h]) => [slideFrame(w, h, true), slideFrame(w, h, false)]) });
  writeGolden("slides", { source: "src/lib/slide-layout.ts" }, cases);
});
