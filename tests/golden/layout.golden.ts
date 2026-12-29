import { readFileSync } from "node:fs";
import path from "node:path";
import { it } from "vitest";
import { canonicalJson, hasPrintedContent, layoutInputs, layoutRevision } from "@/lib/layout-revision";
import type { SectionData } from "@/lib/types";
import { writeGolden } from "./write";

// Layout revisions (src/lib/layout-revision.ts), ported in
// ios/Packages/PadModel/Sources/PadModel/LayoutRevision.swift: both runtimes must name the same
// artifact for the same section, byte for byte.

it("writes layout goldens", async () => {
  const corpus = JSON.parse(readFileSync(path.resolve(__dirname, "../fixtures/corpus/notebook-clean.json"), "utf8")) as { sections: { data: SectionData }[] };
  const base = { order: 0, template: "lines", createdAt: 1, minHeight: 900 } as unknown as SectionData;
  const sections: { name: string; data: Partial<SectionData>; index: number }[] = [
    ...corpus.sections.map((s, i) => ({ name: `corpus-${i}`, data: s.data, index: i })),
    { name: "untitled-header", data: { ...base, kind: "problem", marks: 4, blocks: [] }, index: 6 },
    { name: "untitled-no-header", data: { ...base, blocks: [{ type: "markdown", text: "Hello" }] }, index: 6 },
    { name: "titled-index-ignored", data: { ...base, title: "Q", blocks: [] }, index: 9 },
    { name: "pdf-page", data: { ...base, pdf: { documentId: "d", page: 3 } as never, blocks: [] }, index: 2 },
    { name: "pdf-with-margin", data: { ...base, pdf: { documentId: "d", page: 3 } as never, blocks: [], margin: { side: "right", width: 0.3, prompts: ["Why?"] } as never }, index: 2 },
    { name: "html", data: { ...base, blocks: [], html: { body: "<h1>Ünïcødé — “quotes” 漢字 😀</h1><p>a\tb\nc</p>", css: "h1{color:red}", width: 0.62 } as never }, index: 0 },
    { name: "book", data: { ...base, chapter: "ch1", part: 2, blocks: [{ type: "markdown", text: "Prose." }] }, index: 4 },
    { name: "numbers", data: { ...base, blocks: [{ type: "space", size: 120 }, { type: "image", src: "data:x", width: 0.35, alt: "" }, { type: "space", size: "md" } as never] }, index: 0 },
    { name: "study-blocks", data: { ...base, title: "Steps", sources: [{ attachmentId: "a", name: "L1.pdf", pages: [1, 2] }] as never, objectives: ["Know $x$"], blocks: [{ type: "steps", steps: [{ text: "A", reason: "because" }] } as never, { type: "cloze", text: "The {{c1::answer}}" } as never] }, index: 1 },
    { name: "matrix-fractions", data: { ...base, blocks: [], html: { body: "<p>\\[\\begin{bmatrix} 1 & \\tfrac72 \\\\ 0 & 1 \\end{bmatrix}\\]</p>", width: 0.55 } as never }, index: 0 },
    { name: "matrix-fraction-outside", data: { ...base, blocks: [], html: { body: "<p>\\(\\begin{pmatrix} 1 \\\\ 2 \\end{pmatrix} = \\frac12\\), \\begin{cases} \\frac12 \\end{cases}</p>", width: 0.55 } as never }, index: 0 },
    { name: "matrix-fractions-in-blocks", data: { ...base, blocks: [{ type: "steps", steps: [{ text: "$$\\left(\\begin{array}{cc|c} 1 & \\dfrac{1}{2} & 0 \\end{array}\\right)$$" }] } as never] }, index: 0 },
    { name: "drop-downs", data: { ...base, blocks: [], html: { body: "<details><summary>Hint</summary><p>x</p></details>", width: 0.55 } as never }, index: 0 },
    { name: "drop-downs-compact", data: { ...base, compactRows: true, blocks: [], html: { body: "<details><summary>Hint</summary><p>x</p></details>", width: 0.55 } as never }, index: 0 },
    { name: "nested-null", data: { ...base, blocks: [{ type: "glossary", terms: [{ term: "x", definition: null }] } as never] }, index: 0 },
  ];
  const cases = [];
  for (const s of sections) {
    cases.push({
      name: s.name,
      input: { data: s.data, index: s.index },
      output: { canonical: canonicalJson(layoutInputs(s.data, s.index)), revision: await layoutRevision(s.data, s.index), printed: hasPrintedContent(s.data) },
    });
  }
  writeGolden("layout", { source: "src/lib/layout-revision.ts" }, cases);
});
