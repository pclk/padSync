// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { InkController } from "@/ink/controller";
import { db } from "@/lib/db";
import { PageInk, inkBoxes, stackedInk } from "@/lib/page-ink";
import { foldRowId, pageOf, PageOpening, type FoldRow } from "@/lib/page-opening";
import { newEntity, pageChildren, pageCount, putEntities } from "@/lib/store";
import type { StrokeData, StrokeEntity, TextBoxEntity } from "@/lib/types";
import { LESSON, pages } from "./helpers/opening";

// What's written on a page with lines open in it, between where it's kept and where it shows
// (src/lib/page-ink.ts), and edits of it on the page (src/ink/controller.ts).

vi.mock("@/ink/render", () => ({ strokePath: vi.fn(() => ({})), seedPath: vi.fn(), paintStroke: vi.fn(), cachedPath: vi.fn(), hasCachedPath: () => false }));

const page = pages(LESSON), S = "sec";
const row = (n: number, open = true): FoldRow => ({ id: foldRowId(S, page.keys[n]), data: { key: page.keys[n], open } });
const ink = (...rows: FoldRow[]) => new PageInk(S, new PageOpening(page.closed, page.sheet, rows));
const data = (x: number, y: number): StrokeData => ({ tool: "pen", color: "#000", size: 3, t0: 1, pts: [x, y, 0.5, 0, 0, 0, x + 40, y + 20, 0.5, 0, 0, 8] }) as unknown as StrokeData;
const stroke = (parentId: string, x: number, y: number, id: string): StrokeEntity => ({ ...newEntity<"stroke", StrokeData>("stroke", "nb", parentId, data(x, y), id), hlc: "0000000000001-0000-dev" });

describe("ink on a page with a line open", () => {
  const under = row(0).id;

  it("shows further down, and is kept as it was", () => {
    const i = ink(row(0)), below = stroke(S, 800, 130, "a");
    const shown = i.shown(below)!;
    expect(shown.data.pts.slice(0, 2)).toEqual([800, 530]);
    // Its own version, so no drawn copy of the other place is used for it.
    expect(shown.hlc).not.toBe(below.hlc);
    expect(i.shown(below)).toBe(shown);
    expect(i.stored(shown)).toEqual(below);
    expect(i.all([stroke(S, 800, 20, "b")])[0].data.pts[1]).toBe(20);
  });

  it("belongs to what it's written on, and goes with it", () => {
    const i = ink(row(0)), new_ = stroke(S, 300, 300, "a"), kept = i.stored(new_);
    expect(kept).toMatchObject({ parentId: under });
    expect(kept.data.pts[1]).toBe(184);
    expect(pageOf(kept.parentId)).toBe(S);
    expect(i.shown(kept)).toMatchObject({ parentId: S, data: new_.data });
    expect(ink(row(0, false)).shown(kept)).toBeNull();
    // Before the page's lines are known there's nowhere to show it.
    expect(new PageInk(S, null).all([kept, new_])).toEqual([new_]);
  });

  it("keeps separate lines of working beside the final answer, including ink added while open", () => {
    const last = row(6), y = page.closed.actions[6].y + 36;
    const before = stroke(S, 920, y + 90, "before");
    const open = ink(last);
    expect(open.shown(before)).toEqual(before);
    const beside = stroke(S, 920, y, "beside");
    expect(open.stored(beside)).toEqual(beside);
    expect(ink(row(6, false)).shown(open.stored(beside))).toEqual(beside);
    const onAnswer = open.stored(stroke(S, 120, y, "on-answer"));
    expect(onAnswer.parentId).toBe(last.id);
    expect(ink(row(6, false)).shown(onAnswer)).toBeNull();
  });

  it("is one picture for the AI, each opening's ink under the page's", () => {
    const all = stackedInk(S, [stroke(S, 0, 100, "a"), stroke(under, 0, 5, "b")]);
    expect(all.map((s) => s.data.pts[1])).toEqual([100, 206]);
    const [a, b] = inkBoxes(all);
    expect(b.y0 - a.y1).toBe(80);
    expect(b).toMatchObject({ id: "b", start: 206 });
  });
});

describe("editing it", () => {
  beforeEach(async () => {
    await db.entities.clear();
  });
  const ev = (type: string, x: number, y: number) => ({ type, pointerType: "mouse", button: 0, buttons: 1, pointerId: 7, clientX: x, clientY: y, pressure: 0.5, timeStamp: 1, preventDefault() {} }) as unknown as PointerEvent;
  const target = { setPointerCapture() {} } as unknown as Element;

  it("moves a stroke onto what a line opened and back, and undoes it whatever is open then", async () => {
    let now = ink(row(0));
    const [kept] = await putEntities([stroke(S, 800, 20, "a")]);
    const el = { getBoundingClientRect: () => ({ left: 0, top: 0, height: 4000 }) } as unknown as HTMLElement;
    const sec = { id: S, el, strokes: () => [now.shown(kept)!], ink: () => now };
    const c = new InkController("nb", { kind: "lasso", penColor: "#000", penSize: 3, hlColor: "#ff0", hlSize: 20, eraserSize: 20 }, { onSelection() {}, onDragging() {}, onTextCreate() {} });
    c.registerSection(sec);
    c.setSelection({ sectionId: S, ids: new Set(["a"]), box: { minX: 800, minY: 20, maxX: 840, maxY: 40 } });
    c.grab(ev("pointerdown", 810, 30), sec, target);
    c.move(ev("pointermove", 810, 310), sec);
    c.up(ev("pointerup", 810, 310));
    const at = async () => { const r = (await db.entities.get("a")) as StrokeEntity; return [r.parentId, r.data.pts[1]]; };
    await vi.waitFor(async () => expect(await at()).toEqual([row(0).id, 184]));
    now = ink(row(0, false));
    await c.undo.undo();
    expect(await at()).toEqual([S, 20]);
    await c.undo.redo();
    expect(await at()).toEqual([row(0).id, 184]);
  });

  it("is found with the page's own", async () => {
    const id = row(0).id, other = foldRowId("sec2", page.keys[0]);
    const note = newEntity("textbox", "nb", id, { x: 1, y: 2, w: 3, text: "n", fontSize: 20, color: "" }) as TextBoxEntity;
    await putEntities([stroke(S, 0, 0, "a"), stroke(id, 0, 0, "b"), stroke(other, 0, 0, "c"), note, { ...stroke(id, 0, 0, "d"), deleted: 1 }]);
    expect((await pageChildren(S, "stroke")).map((r) => r.id)).toEqual(["a", "b"]);
    expect(await pageCount(S, ["stroke", "textbox", "image"])).toBe(3);
    expect(await pageCount("sec2", ["stroke"])).toBe(1);
  });
});
