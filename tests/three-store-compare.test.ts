import { describe, expect, it } from "vitest";
import { compareStores, normColor } from "../scripts/two-device/compare.mjs";

// The native harness's comparator (FT-001): the first row that differs between the iPad's SQLite,
// the Mac's IndexedDB and the Worker, by id and field.

const stroke = (id: string, over: Record<string, unknown> = {}, data: Record<string, unknown> = {}) => ({
  id, kind: "stroke", notebookId: "nb", parentId: "s1", hlc: "0001-0000-dev", deleted: 0,
  data: { tool: "pen", color: "#112233", size: 3, pts: [10, 10, 0.5, 0, 0, 0, 20, 30, 0.5, 0, 0, 8], ...data }, ...over,
});

describe("three-store comparison", () => {
  it("agrees on equal rows across stores, normalising deleted and colour case", () => {
    const r = compareStores({
      sqlite: [{ ...stroke("a"), deleted: false, data: { ...stroke("a").data, color: "#112233FF" } }],
      indexeddb: [stroke("a")],
      worker: [{ ...stroke("a"), data: { ...stroke("a").data, color: "#112233", pk: "…" } }],
    });
    expect(r).toEqual({ ok: true, summary: { sqlite: 1, indexeddb: 1, worker: 1 }, firstMismatch: null });
  });

  it("names a row missing from one store", () => {
    const r = compareStores({ sqlite: [stroke("a"), stroke("b")], indexeddb: [stroke("a")], worker: [stroke("a"), stroke("b")] });
    expect(r.firstMismatch).toEqual({ id: "b", field: "missing", sqlite: "present", indexeddb: "missing", worker: "present" });
  });

  it("pinpoints the first differing field with each store's value", () => {
    const moved = stroke("a", {}, { pts: [12, 10, 0.5, 0, 0, 0, 22, 30, 0.5, 0, 0, 8] });
    const r = compareStores({ sqlite: [stroke("a")], indexeddb: [moved], worker: [stroke("a")] });
    expect(r.firstMismatch).toEqual({ id: "a", field: "data.pts.bbox", sqlite: [10, 10, 20, 30], indexeddb: [12, 10, 22, 30], worker: [10, 10, 20, 30] });
    const recoloured = compareStores({ sqlite: [stroke("a")], indexeddb: [stroke("a", {}, { color: "#ff0000" })], worker: [stroke("a")] });
    expect(recoloured.firstMismatch).toMatchObject({ field: "data.color", sqlite: "#112233", indexeddb: "#ff0000" });
    const erased = compareStores({ sqlite: [stroke("a", { deleted: true })], indexeddb: [stroke("a")], worker: [stroke("a")] });
    expect(erased.firstMismatch).toMatchObject({ id: "a", field: "deleted", sqlite: true, indexeddb: false });
    const clock = compareStores({ sqlite: [stroke("a", { hlc: "0002-0000-dev" })], indexeddb: [stroke("a")], worker: [stroke("a")] });
    expect(clock.firstMismatch).toMatchObject({ field: "hlc" });
  });

  it("tolerates rounding below half a pixel and in size, and leaves presence out", () => {
    const rounded = stroke("a", {}, { size: 3.004, pts: [10.3, 10, 0.5, 0, 0, 0, 20, 30.2, 0.5, 0, 0, 8] });
    const presence = { id: "presence-x", kind: "presence", notebookId: "nb", parentId: "", hlc: "x", deleted: 0, data: {} };
    expect(compareStores({ sqlite: [stroke("a")], indexeddb: [rounded, presence], worker: [stroke("a")] }).ok).toBe(true);
  });

  it("normalises colours", () => {
    expect(normColor("#ABC")).toBe("#aabbcc");
    expect(normColor(" #AABBCCDD ")).toBe("#aabbcc");
  });
});
