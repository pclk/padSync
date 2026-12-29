import { it } from "vitest";
import { closedLines, foldKeys, foldRowId, PageOpening, sheetRevision, type FoldRow, type InkBox } from "@/lib/page-opening";
import { LESSON, pages } from "../helpers/opening";
import { rng, writeGolden } from "./write";

// A page's lines opened in the page (src/lib/page-opening.ts), ported in
// ios/Packages/PadData/Sources/PadData/PageOpening.swift: ink written on what a line opened on one
// device has to show on the same words on the others.

it("writes opening goldens", async () => {
  const random = rng(8);
  const page = pages(LESSON);
  const cases: { name: string; input: unknown; output: unknown }[] = [];
  const titles = ["Slide · Chapter2_2026.pdf, p. 7", "Answer", " Answer\n", "Más — “proof” 漢字 😀", "", "Answer"];
  cases.push({ name: "keys", input: { titles }, output: foldKeys(titles) });
  cases.push({ name: "revision", input: { page: "0123456789abcdef0123456789abcdef" }, output: await sheetRevision("0123456789abcdef0123456789abcdef") });
  cases.push({ name: "closed-lines", input: { closed: page.closed }, output: closedLines(page.closed) });
  const row = (n: number, open: boolean, more: Partial<FoldRow["data"]> = {}): FoldRow => ({ id: foldRowId("s", page.keys[n]), data: { key: page.keys[n], open, ...more } });
  const states: [string, FoldRow[], (typeof page)?][] = [
    ["none", []],
    ["slide", [row(0, true)]],
    ["answer-in-two", [row(2, true), row(4, true)]],
    ["inner-only", [row(2, false), row(3, true)]],
    ["kept-note", [row(0, true, { keep: ["k"] }), row(5, true, { keep: ["k"], lead: 61.25 })]],
    ["stray", [row(1, true), { id: "fold-s-gone-0", data: { key: "gone-0", open: false, at: 333.33 } }]],
    ["all", page.keys.map((_, n) => row(n, true))],
    ["rows", [row(2, true)], pages(LESSON, 200, 44)],
  ];
  for (const [name, rows, laid = page] of states) {
    const { closed, sheet } = laid;
    const o = new PageOpening(closed, sheet, rows);
    const ys = Array.from({ length: 24 }, () => Math.round(random() * (closed.snapshotHeight + o.grown) * 100) / 100);
    const ink: InkBox[] = Array.from({ length: 30 }, (_, i) => {
      const x = Math.round(random() * 1200), y = Math.round(random() * (closed.snapshotHeight + o.grown)), h = Math.round(random() * 60);
      return { id: `i${i}`, x0: x, y0: y, x1: x + 80, y1: y + h, start: y };
    });
    cases.push({
      name,
      input: { closed, sheet, rows, ys, ink, written: rows.map((r) => r.id) },
      output: {
        grown: o.grown, isOpen: o.isOpen, slices: o.slices(), lines: o.lines(), geometry: o.geometry(),
        located: ys.map((y) => o.locate(y)), keptLocated: ys.map((y) => o.locate(y, "k")),
        placed: ys.map((y) => o.place("", y)), keptPlaced: ys.map((y) => o.place("", y, "k")),
        inside: rows.map((r) => o.place(r.id, 12.5)),
        toggled: page.keys.map((_, n) => o.toggled(n, ink, 757)),
        hides: page.keys.map((_, n) => o.hides(n, new Set(rows.map((r) => r.id)))),
        next: page.keys.map((k) => o.nextToOpen(foldRowId("s", k))),
        titles: page.keys.map((k) => o.titleOf(foldRowId("s", k))),
        showing: page.keys.map((k) => { const only = o.showing([foldRowId("s", k)]); return [only.grown, only.place(foldRowId("s", k), 12.5), only.lines().filter((l) => l.open).length]; }),
      },
    });
  }
  writeGolden("opening", { source: "src/lib/page-opening.ts" }, cases);
});
