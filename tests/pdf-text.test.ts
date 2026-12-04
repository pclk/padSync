import { describe, expect, it } from "vitest";
import { pageText } from "@/lib/pdf-revise";

// A page's text from pdf.js items: ligatures inside a word ("fi", "fl") come as items of their own
// and must not split it; real gaps and line ends still separate words.
const item = (str: string, x: number, width: number, y = 700, hasEOL = false) => ({ str, transform: [1, 0, 0, 1, x, y], width, height: 14, hasEOL });

describe("PDF page text", () => {
  it("keeps a word whole across a ligature, and spaces words apart", () => {
    expect(pageText([item("Re", 10, 14), item("fl", 24, 8), item("exive since", 32, 70), item("3", 106, 7, 700, true), item("There are", 10, 60, 680), item("fi", 74, 8, 680), item("ve", 82, 14, 680)])).toBe("Reflexive since 3\nThere are five");
  });
  it("without positions, items are spaced as before", () => {
    expect(pageText([{ str: "a", hasEOL: false }, { str: "b", hasEOL: true }, { type: "beginMarkedContent" }, { str: "c" }])).toBe("a b\nc ");
  });
});
