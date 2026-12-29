import { expect, it } from "vitest";
import { checkUnits } from "../bridge/pipeline";
import { buildDirectJsonPrompt } from "../bridge/pipeline-opt";
import { addressedParts, resolveSpan, spanPrompt } from "../bridge/source-spans";

const concepts = ["C1"];
const ids = new Set(concepts);

it("recovers exact quotes, solutions and citations even for repeated text", () => {
  const pages = ["Prove  A.\nShow B.", "Prove  A.\nShow B.", "Proof.   Let a = 5."];
  const { spans } = addressedParts(pages, [0, 1, 2], false, 1000)[0];
  const checked = checkUnits({ units: [
    { kind: "problem", concepts, quote: [2, 2], solution: [3, 3] },
    { kind: "passage", concepts, quote: "Show B." },
  ] }, pages, ids, undefined, undefined, spans);
  expect(checked.dropped).toEqual([]);
  expect(checked.units[0]).toMatchObject({ page: 2, quote: pages[1], solution: pages[2] });
  expect(checked.units[1]).toMatchObject({ quote: "Show B." });
});

it("maps transcript ranges back to exact times without showing a timestamp on every segment", () => {
  const pages = ["Let A be a set.", "Let A be a set.", "Take its complement."];
  const part = addressedParts(pages, [0,1,2], true, 1000)[0];
  expect(part.text).not.toContain("---");
  const checked = checkUnits({ units: [{ concepts, quote: [2, 3] }] }, pages, ids,
    [[0,1],[3,5],[6,7.2]], undefined, part.spans);
  expect(checked.units[0]).toMatchObject({ quote: pages.slice(1).join(" "), t: 3, tEnd: 7.2 });
});

it("rejects invalid, skipped, out-of-part, oversized and fabricated selections", () => {
  const pages = ["A", "B", "C"];
  const { spans } = addressedParts(pages, [0, 2], false, 1000)[0];
  for (const ref of [[1, 2], [0, 1], [2, 3], [2, 1], [1], [1.1, 2], ["1", 1]]) {
    expect(resolveSpan(ref, spans, 2400)).toBeUndefined();
  }
  expect(resolveSpan([1, 1], [{ page: 0, text: "x".repeat(2401) }], 2400)).toBeUndefined();
  // A program's indents don't count towards the limit.
  const program = Array.from({ length: 120 }, (_, i) => " ".repeat(16) + `line${i}();`).join("\n");
  expect(program.length).toBeGreaterThan(2400);
  expect(resolveSpan([1, 1], [{ page: 0, text: program }], 2400)?.quote).toBe(program.trim());
  const checked = checkUnits({ units: [
    { concepts, quote: [1, 2] }, { concepts, quote: "invented" },
    { concepts, kind: "problem", quote: [2, 2], solution: [1, 1] },
  ] }, pages, ids, undefined, undefined, spans);
  expect(checked.units).toHaveLength(1);
  expect(checked.units[0].solution).toBeUndefined();
  expect(checked.dropped).toHaveLength(3);
});

it("trims partial blocks using unique boundaries, preserving all original spacing", () => {
  const pages = ["Preface.  Let   A be\n  a set. Pick x ∈ A. Next.", "Then   x ∈ A. End."];
  const { spans } = addressedParts(pages, [0,1], false, 1000)[0];
  expect(resolveSpan([1, 1, "Let A be", "x ∈ A."], spans, 100)?.quote).toBe("Let   A be\n  a set. Pick x ∈ A.");
  expect(resolveSpan([1, 2, "Pick x", "Then x ∈ A."], spans, 100)?.quote).toBe("Pick x ∈ A. Next. Then   x ∈ A.");
  expect(resolveSpan([1, 1, "Pick x", "Let A be"], spans, 100)).toBeUndefined();
  expect(resolveSpan([1, 2, "absent text", "Then x ∈ A."], spans, 100)).toBeUndefined();
  expect(resolveSpan([1, 1, "Repeat", "Again."], [{ page: 0, text: "Repeat Repeat Again." }], 100)).toBeUndefined();
});

it("keeps both halves of the bold mark around the words a range opens with", () => {
  const spans = [{ page: 0, text: "**Q1** Find \\(x\\). **Solution:** \\(x = 2\\), so **it** holds. **Both parts are bold.**" }];
  const from = (first: string, last: string) => resolveSpan([1, 1, first, last], spans, 200)?.quote;
  expect(from("Solution:", "holds.")).toBe("**Solution:** \\(x = 2\\), so **it** holds.");
  // Words whose own marks are complete get no stray one.
  expect(from("Find \\(x", "holds.")).toBe("Find \\(x\\). **Solution:** \\(x = 2\\), so **it** holds.");
  expect(from("Both parts", "are bold.")).toBe("Both parts are bold.");
});

it("keeps a solution whose range ends wrongly by its opening words, and one it can't place by its page", () => {
  const pages = ["Q1. Find the limit of f at 2.\n\nQ2. Find the slope of g at 1.",
    "**Solution:** Factor the top and cancel.\n\nSo the limit is 4.", "**Solution:** Differentiate first. So the slope is 2."];
  const { spans } = addressedParts(pages, [0, 1, 2], false, 1000)[0];
  const solve = (first: unknown, second?: unknown, times?: [number, number][]) => {
    const { units, dropped } = checkUnits({ units: [
      { kind: "problem", concepts, title: "Q1", quote: "Q1. Find the limit of f at 2.", solution: first },
      { kind: "problem", concepts, title: "Q2", quote: "Q2. Find the slope of g at 1.", solution: second },
    ] }, pages, ids, times, undefined, spans);
    return { kept: units.map((u) => [u.solution, u.solutionPage]), dropped };
  };
  // Whole either way, to where the next one's mark starts. The page is kept with it: it isn't the question's.
  const limit = [pages[1], 2], slope = [pages[2], 3];
  expect(solve([2, 2], [3, 3])).toEqual({ kept: [limit, slope], dropped: [] });
  expect(solve([2, 2, "Solution:", "the limit is five."], [3, 3])).toEqual({ kept: [limit, slope], dropped: [] });
  const lost = (question: string, page: number) => `${question}: solution's words not matched (kept as page ${page})`;
  expect(solve([2, 2, "Answer:", "the limit is 4."], [3, 3])).toEqual({ kept: [[undefined, 2], slope], dropped: [lost("Q1", 2)] });
  // Two known only by their page can share it, but not stand in the wrong order.
  expect(solve([2, 2, "Answer:", "nothing here"], [2, 2, "nor here", "nothing here"]).kept).toEqual([[undefined, 2], [undefined, 2]]);
  const swapped = solve([3, 3, "Answer:", "nothing here"], [2, 2, "nor here", "nothing here"]);
  expect(swapped.kept).toEqual([[undefined, undefined], [undefined, undefined]]);
  expect(swapped.dropped).toContain("Q1: solutions of Q1 and Q2 are in the wrong order (problem kept without it)");
  // A block that isn't in the file has no page, and a recording has none to show.
  expect(solve([9, 9]).kept[0]).toEqual([undefined, undefined]);
  expect(solve([2, 2, "Answer:", "the limit is 4."], undefined, [[0, 1], [2, 3], [4, 5]]).kept[0]).toEqual([undefined, undefined]);
});

it("bounds every part without cutting surrogate pairs or losing whitespace", () => {
  const source = "β ".repeat(300) + "𝛼".repeat(900) + "\n\nLast line.";
  const parts = addressedParts([source], [0], false, 231);
  expect(parts.length).toBeGreaterThan(1);
  expect(parts.every((p) => p.text.length <= 231 && p.text.includes("[1]") && !/[\uD800-\uDFFF]/u.test(p.text))).toBe(true);
  expect(parts.flatMap(p => p.spans).map(s => s.text).join("")).toEqual(source);
  expect(() => addressedParts(["a"], [0], false, 4)).toThrow();
});

it("inlines the range instructions in direct mode and preserves the figure rules", () => {
  const prompt = spanPrompt({ meta: "/tmp/source.md", text: "/tmp/source.txt", tree: "/tmp/concepts.json", video: false, part: 1, parts: 2, figurePages: [7, 9] });
  const direct = buildDirectJsonPrompt(prompt, "/tmp", { "source.md": "", "source.txt": "", "concepts.json": "" }, "units.json");
  expect(direct).toContain("[first,last]");
  expect(direct).toContain("7,9");
  expect(direct).not.toContain("out/units.json");
});
