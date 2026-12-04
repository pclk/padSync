// @vitest-environment jsdom
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkFixture, convert, CORPUS, loadManifest, Manifest, matchesExpectedMissing, renderedCorpus, type Converted, type CorpusFixture, type StructuralReport } from "./helpers/corpus";

// The reference corpus (FT-012): each fixture through the code that converts it in production,
// checked against the approved pages. Clean fixtures lose nothing; degraded ones report exactly what
// was planted, at its page. For scripts/corpus-check.mjs, CORPUS_REPORT=<file> writes the reports
// and CORPUS_RENDER=<file> every page as padSync draws it.

const manifest = loadManifest();
const reports: StructuralReport[] = [];
const drawn: { fixture: CorpusFixture; got: Converted }[] = [];
afterAll(() => {
  if (process.env.CORPUS_REPORT) writeFileSync(process.env.CORPUS_REPORT, JSON.stringify(reports, null, 2));
  if (process.env.CORPUS_RENDER) writeFileSync(process.env.CORPUS_RENDER, renderedCorpus(drawn, pathToFileURL(join(CORPUS, "../../../node_modules/katex/dist/katex.min.css")).href));
});

describe("the corpus manifest", () => {
  it("is valid, and each fixture's input is here", () => {
    expect(() => Manifest.parse(manifest)).not.toThrow();
    for (const f of manifest.fixtures) expect(existsSync(join(CORPUS, f.input)), f.input).toBe(true);
    expect(new Set(manifest.fixtures.map((f) => f.id)).size).toBe(manifest.fixtures.length);
  });

  it("covers every issue it was made for, each format, and clean and degraded cases", () => {
    const covered = new Set(manifest.fixtures.flatMap((f) => f.issues));
    for (const id of ["PS-006", "PS-025", "PS-026", "PS-027", "PS-028", "PS-029", "PS-037"]) expect(covered, id).toContain(id);
    expect(new Set(manifest.fixtures.map((f) => f.format))).toEqual(new Set(["epub", "html", "pptx", "study-page", "notebook", "generated"]));
    expect(manifest.fixtures.some((f) => f.degraded)).toBe(true);
    expect(manifest.fixtures.some((f) => f.rubric)).toBe(true);
    // A degraded fixture says what it must find; a clean one finds nothing.
    for (const f of manifest.fixtures) expect(f.degraded ? f.expectedMissing.length > 0 : f.expectedMissing.length === 0, f.id).toBe(true);
  });
});

describe("structural checks", () => {
  for (const f of manifest.fixtures) {
    it(`${f.id}: ${f.degraded ? "reports what was planted, at its page" : "comes through whole, in order"}`, async () => {
      const got = await convert(f);
      const r = checkFixture(f, got);
      reports.push(r);
      drawn.push({ fixture: f, got });
      expect(r.pageOrderMismatch).toBeUndefined();
      if (f.degraded) {
        expect(r.passed).toBe(false);
        const m = matchesExpectedMissing(f, r);
        expect(m.found).toEqual(m.want);
        for (const miss of r.missingByPage) expect(miss.detail).toBeTruthy();
      } else {
        expect(r.missingByPage).toEqual([]);
        expect(r.passed).toBe(true);
      }
    });
  }
});

describe("the checker itself", () => {
  const clean = manifest.fixtures.find((f) => f.id === "pptx-reordered")!;

  it("reports slides out of order, with both orders", async () => {
    const swapped = { ...clean, expected: { ...clean.expected, perPage: clean.expected.perPage.map((p, i) => ({ ...p, pageIndex: [1, 0, 2][i] })) } };
    const r = checkFixture(swapped, await convert(clean));
    expect(r.passed).toBe(false);
    expect(r.missingByPage.map((m) => [m.pageIndex, m.kind])).toEqual([[0, "text"], [1, "text"]]);
    const reordered = { ...clean, expected: { ...clean.expected, pageOrder: ["Slide 2", "Slide 1"] } };
    expect(checkFixture(reordered, await convert(clean)).pageOrderMismatch).toEqual({ expected: ["Slide 2", "Slide 1"], actual: ["Slide 1", "Slide 2", "Slide 3"] });
  });

  it("reports a page that's gone, and each kind of element at its page", async () => {
    const f = manifest.fixtures.find((x) => x.id === "html-clean")!;
    const got = await convert(f);
    const r = checkFixture({ ...f, expected: { ...f.expected, perPage: [...f.expected.perPage, { pageIndex: 5, requiredText: ["x"], requiredMath: [], requiredIllustrations: [], requiredCitations: [] }, { pageIndex: 1, requiredText: ["nope"], requiredMath: ["\\nope"], requiredIllustrations: ["nope"], requiredCitations: ["[nope]"] }] } }, got);
    expect(r.missingByPage.map((m) => `${m.pageIndex}:${m.kind}:${m.expected}`)).toEqual(["1:text:nope", "1:math:\\nope", "1:illustration:nope", "1:citation:[nope]", "5:text:page 6"]);
  });
});
