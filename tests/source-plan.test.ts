import { describe, expect, it } from "vitest";
import { defaultPlan, editPlan, inferWeek, pickerWeeks, sourceSelection, type SourcePlan } from "@/lib/source-plan";
import type { SourceEntity } from "@/lib/types";
import { inspectText } from "../bridge/inspect-pdf";
import { pageRanges } from "../bridge/page-ranges";
const row = (id: string, path: string, fp = id) =>
  ({
    id,
    data: { path, fingerprint: fp, state: "new", size: 50, class: path.endsWith(".mp4") ? "video" : "readable" },
  }) as SourceEntity;

describe("Source review", () => {
  const plan: SourcePlan = { ...defaultPlan, mode: "only", week: 1 };
  const files = [
    row("a", "Lectures/L2 Week 01 1st.pdf"),
    row("b", "Week 02/L1.pdf"),
    row("v", "Week 01 - 2026-08-12 Wed.mp4"),
    row("c", "Lecture01_Intro.pdf"),
    row("d", "Books/Shared.pdf"),
  ];
  it("can plan before approval and never files later material under earlier topics", () => {
    expect(pickerWeeks({ code: "MA1521" }, files, plan)).toEqual([1, 2]);
    const selection = sourceSelection(files, { ...plan, mode: "through", week: 2 }, [1]);
    expect(selection.rows.find((row) => row.id === "b")?.reason).toBe("Awaiting Week 2 topics");
    expect(selection.files.map((f) => f.id)).toEqual(["a", "v"]);
  });
  it("keeps uncertain files out, supports lecture numbering, and catches late arrivals", () => {
    expect(sourceSelection(files, plan, [1, 2]).files.map((f) => f.id)).toEqual(["a", "v"]);
    expect(sourceSelection(files, { ...plan, lectures: true }, [1, 2], ["b", "c"]).files.map((f) => f.id)).toEqual(["c"]);
    expect(sourceSelection(files, { ...plan, mode: "through", week: 2 }, [1, 2]).files.map((f) => f.id)).toEqual([
      "a",
      "b",
      "v",
    ]);
    expect(inferWeek("Weeks 1-2/book.pdf", true)).toBe(0);
    expect(inferWeek("wk1-2.pdf", true)).toBe(0);
    expect(inferWeek("Week 1/Week 3.pdf", true)).toBe(0);
    expect(inferWeek("L2 Tut01.pdf", true)).toBe(0);
    expect(inferWeek("lecture02 week 4", true)).toBe(4);
    expect(inferWeek("Week 01 - 2026-08-12 Wed", false)).toBe(1);
  });
  it("keeps holds across schedules, revisits replacements, and detects duplicates", () => {
    const p = editPlan(plan, { id: "a", fingerprint: "a", choice: { role: "replace" } }, files);
    expect(sourceSelection(files, p, [1, 2]).files.map((f) => f.id)).toEqual(["v"]);
    const replaced = row("a", files[0].data.path, "replaced");
    const result = sourceSelection([replaced, row("copy", "W1 copy.pdf", "replaced")], p, [1, 2]);
    expect(result.files[0].id).toBe("a");
    expect(result.rows[1].duplicate).toBe(true);
    expect(
      sourceSelection(files, p, [1, 2])
        .rows.find((r) => r.video)
        ?.warnings.join(),
    ).toMatch(/slides/);
  });
  it("reads assigned chapters once and never silently expands the range after a file change", () => {
    const p = editPlan(plan, { id: "d", fingerprint: "d", choice: { week: 1, pages: "7, 4–6" } }, files);
    expect(sourceSelection(files, p, [1, 2], ["d"], true).pageRanges).toEqual({ d: "4-7" });
    const book = row("d", "Books/Shared.pdf");
    book.data.processed = { fingerprint: "d", parts: ["4-7"], at: 0 };
    expect(sourceSelection([book], p, [1, 2]).files).toEqual([]);
    expect(sourceSelection([row("d", book.data.path, "new")], p, [1, 2]).files).toEqual([]);
    expect(() => pageRanges("3-1")).toThrow();
    expect(() => pageRanges("0")).toThrow();
  });
  it("inspects only selected PDF pages and flags damaged text separately from OCR", () => {
    expect(
      inspectText({ pages: ["", "∫ x dx over the interval given on this page.", "a\ufffd"], ocr: [1, 2] }, "2-3"),
    ).toMatchObject({ total: 3, count: 2, maths: [2, 3], broken: 1, ocr: 1, sparse: 1, sample: 3 });
  });
});
