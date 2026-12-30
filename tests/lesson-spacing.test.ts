// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { foldRowId, PageOpening, type FoldRow } from "@/lib/page-opening";
import { growth, lessonCuts, questionRules, REPLY, resizeSpace } from "@/lib/lesson-spacing";
import { measureSpacing, spaceBlocks } from "@/lib/lesson-blocks";
import { pages } from "./helpers/opening";

const box = (id: string, y0: number, y1: number, x0 = 820) => ({ id, start: y0, x0, y0, x1: x0 + 20, y1 });
const page = pages([{ title: "Hint", gap: 80, body: 125 }, { title: "Answer", gap: 100, body: 160 }]);
const key = "aabbccdd-0", id = foldRowId("s", key);
const gap: FoldRow = { id, data: { key, open: true, at: 150, space: 84 } };
page.closed.actions.push({ kind: "spacing", y: 150, x: 0, w: 0, h: 0, data: { key } });
const layout = (...rows: FoldRow[]) => new PageOpening(page.closed, page.sheet, rows);

describe("lesson writing space", () => {
  it("keeps printed and AI solutions with the same question", () => {
    for (const title of ["AI solution", "AI solution for 20(a), 20(c)", "Printed answers for 19"]) expect(REPLY.test(title)).toBe(true);
  });

  it("measures blocks together with their headings, hints and images, even at zoom", () => {
    const el = document.createElement("div");
    el.innerHTML = '<div data-html-page><style></style><div><section><h2>Intro</h2><div>Example</div><div class="recall">Practice<details><summary>Answer</summary></details></div><h3>Book</h3><aside><img></aside></section></div></div>';
    const blocks = [...el.querySelectorAll<HTMLElement>("section > *")];
    blocks.forEach((b, i) => { b.getBoundingClientRect = () => new DOMRect(0, 20 + i * 50, 300, 40); });
    const cuts = measureSpacing(el, new DOMRect(0, 20, 600, 600), 0.5);
    expect(cuts.map(c => c.y)).toEqual([190, 290]);
    const ds = cuts.map(c => ({ key: String(c.data!.key), at: c.y, space: 56, keep: [], y: c.y }));
    spaceBlocks(el, ds);
    expect(blocks.map(b => b.style.translate || "")).toEqual(["", "", "0px 56px", "0px 112px", "0px 112px"]);
    expect(el.querySelector<HTMLElement>("[data-html-page]")?.style.paddingBottom).toBe("112px");
    spaceBlocks(el, []);
    expect(blocks.every(b => !b.style.translate)).toBe(true);
  });

  it("uses existing paper first, keeping pad ink fixed and moving the next question only by the shortfall", () => {
    const o = layout(gap);
    expect(o.dividers[0].y).toBe(234);
    expect(o.lines().map(l => l.y)).toEqual([80, 280]);
    expect(o.slices().map(s => s.top)).toEqual([0, 234]);
    expect(o.locate(214)).toEqual({ owner: id, y: 64 });
    const hint = o.toggled(0, [box("note", 214, 225), box("later", 245, 275)], 757)!;
    const open = layout(gap, { id: foldRowId("s", hint.key), data: hint });
    expect(open.dividers[0].y).toBe(275);
    expect(open.place(id, 64, "note", 3, 820)).toBe(214);
    expect(open.locate(214, "note", 820)).toEqual({ owner: id, y: 64 });
    expect(open.place("", 161, "later", 3, 820)).toBe(286);
    expect(open.lines()[1].y).toBe(321);
    expect(open.geometry().actions.find(a => a.data?.text === "Answer")?.y).toBe(321);
    for (let y = 1; y < open.closed.snapshotHeight + open.grown; y++) {
      const stored = open.locate(y);
      expect(open.place(stored.owner, stored.y)).toBe(y);
    }
  });

  it("shares one gap between two open replies, keeps new writing, and can still resize it", () => {
    const q = pages([{ title: "Hint", gap: 30, body: 40 }, { title: "Answer", gap: 4, body: 105 }, { title: "Solution", gap: 120, body: 50 }]);
    q.closed.actions.push({ kind: "spacing", x: 0, y: 150, w: 0, h: 0, data: { key } });
    const rows = new Map([[key, gap]]);
    const current = () => new PageOpening(q.closed, q.sheet, [...rows.values()], 757);
    const toggle = (n: number) => {
      const o = current();
      for (const data of [o.roomForToggle(n), o.toggled(n, [], 757)]) {
        if (data) rows.set(data.key, { id: foldRowId("s", data.key), data });
      }
      return current();
    };
    expect(current().roomForToggle(0)).toBeNull();
    const hint = toggle(0);
    expect(hint.dividers[0]).toMatchObject({ y: 234, space: 44, used: 40 });
    expect(resizeSpace(hint.dividers[0], [], 757, 28, -100).space).toBe(40);
    expect(resizeSpace(hint.dividers[0], [], 757, 28, 84).space).toBe(168);
    const both = toggle(1);
    expect(both.dividers[0]).toMatchObject({ y: 295, space: 0, used: 145 });
    expect(both.grown).toBe(145);
    const pad = both.locate(276, "new", 920);
    expect(pad).toEqual({ owner: id, y: 126 });
    expect(both.locate(125, "mark", 200).owner).toBe(foldRowId("s", q.keys[1]));
    for (const o of [toggle(0), toggle(1), toggle(1), toggle(0)]) {
      expect(o.place(pad.owner, pad.y, "new", 3, 920)).toBe(276);
      expect(o.place("", 210, "later", 3, 920)).toBe(355);
      expect(o.dividers[0].y).toBe(295);
      expect(o.roomForToggle(1)).toBeNull();
    }
  });

  it("fits an overflowing note, moves later work, and only removes unused paper", () => {
    const d = layout().dividers[0];
    const fit = resizeSpace(d, [box("first", 122, 147), box("tail", 161, 190), box("later", 270, 290)], 757, 28);
    expect(fit).toMatchObject({ space: 56, keep: ["tail"] });
    const o = layout({ id, data: fit });
    expect(o.place("", 161, "tail")).toBe(161);
    expect(o.place("", 270, "later")).toBe(326);
    expect(resizeSpace(o.dividers[0], [box("tail", 161, 190)], 757, 28, -112).space).toBe(56);
    expect(resizeSpace(o.dividers[0], [], 757, 28, -112).space).toBe(0);
  });

  it("grows only the current block, skips revealed answers and handles long strokes", () => {
    const ds = layout(gap).dividers;
    expect(growth(ds, id, 220, 231, 28)?.delta).toBe(84);
    expect(growth(ds, "", 130, 330, 28)?.delta).toBe(168);
    expect(growth(ds, "", 60, 80, 28)).toBeNull();
    expect(growth(ds, "fold-s-answer", 210, 230, 28)).toBeNull();
    expect(growth(ds, "", 245, 285, 28)).toBeNull();
  });

  it("rules off each question, clear of its box, and moves the line with the space above it", () => {
    const at = (kind: string, y: number, h = 16, text = "") => ({ kind, x: 64, y, w: 600, h, data: { text } });
    const cuts = [100, 200, 300, 400, 500, 600].map((y, i) => ({ key: "k" + i, at: y }));
    // Prose, a question, another, prose with its source, a problem with no answer yet, prose twice.
    const actions = [at("fold", 160, 16, "Hint"), at("fold", 180, 16, "Answer"), at("fold", 270, 16, "Answer"), at("fold", 380, 16, "Slide · p. 6"),
      at("problem", 410, 80), at("fold", 0, 0, "Answer")];
    const g = { ...pages([]).closed, actions };
    expect(questionRules({ ...g, actions: [...actions, at("spacing", 100, 0)] }, cuts)).toEqual([0, 0, 0, 0, 0, undefined]);
    // An older PDF's cut is off by half the padding of a box it only knows the words of.
    expect(questionRules(g, cuts)).toEqual([-4.5, 0, 4.5, 0, 0, undefined]);
    expect([layout(), layout(gap)].map(o => [o.dividers[0].y, o.dividers[0].rule])).toEqual([[150, 150], [234, 234]]);
  });

  it("uses whitespace in older layouts and never divides a source image", () => {
    const g = pages([]).closed;
    g.text = [50, 96, 140, 270].map(y => ({ x: 55, y, t: "a", w: 80, h: 20 }));
    g.actions = [{ kind: "source", x: 55, y: 96, w: 500, h: 150 }];
    expect(lessonCuts(g).map(d => d.at)).toEqual([83, 258]);
  });
});
