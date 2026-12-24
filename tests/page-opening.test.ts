import { describe, expect, it } from "vitest";
import { closedLines, foldKeys, foldRowId, keptBeside, PageOpening, type FoldRow } from "@/lib/page-opening";
import type { FoldData } from "@/lib/types";
import { LESSON, pages } from "./helpers/opening";

// A page's lines open in the page (src/lib/page-opening.ts): what's below moves down and comes back,
// and what's written on an opening belongs to it, whatever else is open.

const page = pages(LESSON);
const row = (n: number, open = true, more: Partial<FoldData> = {}): FoldRow => ({ id: foldRowId("s", page.keys[n]), data: { key: page.keys[n], open, ...more } });
const at = (...rows: FoldRow[]) => new PageOpening(page.closed, page.sheet, rows);
/** Where each line is on the closed page. */
const line = (n: number) => page.closed.actions[n].y + 16;

describe("a page's openings", () => {
  it("tells drop-downs of one title apart, and keeps a key through other spacing", () => {
    expect(new Set(page.keys).size).toBe(page.keys.length);
    expect(page.keys[6]).toBe(page.keys[2].replace(/-0$/, "-1"));
    expect(foldKeys(["Slide ·  p. 6\n"])[0]).toBe(page.keys[0]);
  });

  it("is the closed page with nothing open", () => {
    const o = at(row(0, false));
    expect(o.grown).toBe(0);
    expect(o.isOpen).toBe(false);
    expect(o.slices()).toEqual([{ sheet: false, from: 0, to: page.closed.snapshotHeight, top: 0 }]);
    expect(o.place("", 777)).toBe(777);
    expect(o.locate(777)).toEqual({ owner: "", y: 777 });
  });

  it("puts what a line holds under it and moves the rest down", () => {
    const o = at(row(0));
    expect(o.grown).toBe(400);
    expect(o.slices().slice(0, 3)).toEqual([
      { sheet: false, from: 0, to: 116, top: 0 },
      { sheet: true, from: 116, to: 516, top: 116 },
      { sheet: false, from: 116, to: page.closed.snapshotHeight, top: 516 },
    ]);
    expect(o.place("", 60)).toBe(60);
    // An underline's tail stays by the line.
    expect(o.place("", 118)).toBe(118);
    expect(o.place("", 130)).toBe(530);
    expect(o.locate(300)).toEqual({ owner: row(0).id, y: 184 });
    expect(o.place(row(0).id, 184)).toBe(300);
  });

  it("opens a line inside an answer, out of the sheet in pieces", () => {
    const o = at(row(2), row(3));
    expect(o.grown).toBe(300 + 16 + 420 + 10 + 16);
    const top = line(2);
    const drawn = o.slices().filter((s) => s.sheet && s.top >= top && s.top < top + o.grown);
    // One after another with nothing left out: the answer, the slide in it, the rest of the answer.
    let y = top;
    for (const s of drawn) { expect(s.top).toBeCloseTo(y, 5); y += s.to - s.from; }
    expect(y).toBeCloseTo(top + o.grown, 5);
    // Its answer closed, the slide is folded away, and opens with it again.
    const shut = at(row(2, false), row(3));
    expect(shut.grown).toBe(0);
    expect(shut.place(row(3).id, 10)).toBeNull();
    expect(shut.hides(2, new Set([row(3).id]))).toBe(true);
    expect(shut.hides(2, new Set([row(0).id]))).toBe(false);
    expect(o.hides(2, new Set([row(3).id]))).toBe(false);
  });

  it("brings every y back to where it's kept, with any lines open", () => {
    for (let mask = 0; mask < 1 << page.keys.length; mask++) {
      const o = at(...page.keys.flatMap((_, n) => (mask & (1 << n) ? [row(n, true, n === 5 ? { lead: 40 } : {})] : [])));
      for (let y = 0.5; y < page.closed.snapshotHeight + o.grown; y += 7.3) {
        const { owner, y: kept } = o.locate(y);
        expect(Math.abs(o.place(owner, kept)! - y)).toBeLessThan(0.02);
      }
      // The slices are the page as tall as it shows, with no gap but a lead.
      const covered = o.slices().slice(0, o.slices().length - o.lines().filter((l) => l.open && LESSON.some((f) => f.title === l.title)).length);
      const total = covered.reduce((s, c) => s + c.to - c.from, 0);
      expect(total).toBeCloseTo(page.closed.snapshotHeight + o.grown - (mask & (1 << 5) ? 40 : 0), 3);
      expect(o.geometry().snapshotHeight).toBe(Math.ceil(page.closed.snapshotHeight + o.grown));
    }
  });

  it("numbers its lines as the page does, with the words where they show", () => {
    const o = at(row(2));
    const lines = o.lines();
    expect(lines.map((l) => l.n)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(lines.filter((l) => l.bare).map((l) => l.n)).toEqual([2, 3, 4]);
    expect(lines[3].y).toBe(line(2) + 150);
    expect(lines[0].end).toBe(168);
    const folds = o.geometry().actions.filter((a) => a.kind === "fold");
    expect(folds.map((a) => a.data!.n).sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(o.geometry().text.filter((t) => t.t.startsWith("in "))).toHaveLength(1);
    expect(closedLines(page.closed).map((l) => l.key)).toEqual([0, 1, 2, 5, 6].map((n) => page.keys[n]));
  });

  it("shows ink of a line the page no longer has, by where the line was", () => {
    const stray: FoldRow = { id: "fold-s-gone-0", data: { key: "gone-0", open: false, at: 500 } };
    expect(at(stray).place(stray.id, 20)).toBe(520);
    expect(at(stray, row(0)).place(stray.id, 20)).toBe(920);
  });
});

describe("writing at a line that opens", () => {
  const box = (id: string, x0: number, y0: number, y1: number) => ({ id, x0, y0, x1: x0 + 100, y1, start: y0 });

  it("keeps a note that runs past the line in one piece, and moves the next one", () => {
    const ink = [box("a", 800, 60, 90), box("b", 800, 100, 125), box("c", 800, 135, 160), box("d", 800, 220, 240)];
    expect(keptBeside(ink, 119, 757)).toEqual({ keep: ["c"], bottom: 160 });
    const data = at().toggled(0, ink, 757)!;
    expect(data).toEqual({ key: page.keys[0], open: true, at: 116, keep: ["c"] });
    const o = at({ id: row(0).id, data });
    expect(o.place("", 135, "c")).toBe(135);
    expect(o.place("", 220, "d")).toBe(620);
    expect(o.locate(135, "c")).toEqual({ owner: "", y: 135 });
  });

  it("keeps a mark on the printed words it cuts, not the working under it", () => {
    expect(keptBeside([box("ring", 70, 95, 130), box("under", 90, 126, 140), box("next", 90, 150, 160)], 119, 757).keep).toEqual(["under"]);
  });

  it("starts a book's pages under a note that runs past its line", () => {
    const from = line(5);
    const data = at().toggled(5, [box("a", 800, from - 40, from), box("b", 800, from + 10, from + 60)], 757)!;
    expect(data.lead).toBe(73);
    const o = at({ id: row(5).id, data });
    expect(o.grown).toBe(973);
    expect(o.lines().find((l) => l.n === 5)!.top).toBe(from + 73);
  });

  it("closes, and opens the second time with what's beside it then", () => {
    expect(at(row(0, true, { keep: ["x"] })).toggled(0, [], 757)).toEqual({ key: page.keys[0], open: false, at: 116 });
  });
});
