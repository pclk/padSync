// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { clearHtmlCache, cssRules, htmlCacheStats, htmlText, isHtmlFile, MAX_HTML_CACHE_CHARS, MAX_HTML_CACHE_ENTRIES, MAX_HTML_SECTION_BYTES, parseHtmlPage, renderHtmlBody, sanitizeHtml, scopeCss } from "@/lib/html-page";
import { besidePage } from "@/lib/page-images";

// padSync HTML pages (src/lib/html-page.ts): splitting a page into concept sections, sanitising,
// scoping its CSS, maths, and where a lassoed piece of the page lands on the pad.

const page = (body: string, head = "") => `<!doctype html><html><head><title>Week 5 Reference</title>${head}</head><body>${body}</body></html>`;

describe("parseHtmlPage", () => {
  it("makes one section per top-level concept section, with the page's CSS on each", () => {
    const r = parseHtmlPage(
      page(
        `<header>ignored</header>
         <section data-concept="C3.2"><h2>Equivalence relations</h2><p>A relation…</p><section data-concept="C3.2.1"><p>nested</p></section></section>
         <section data-concept="C3.3" data-title="Partitions"><h2>Ignored heading</h2></section>`,
        "<style>h2 { color: teal }</style>",
      ),
      "w05.html",
    );
    expect(r.title).toBe("Week 5 Reference");
    expect(r.sections.map((s) => [s.title, s.html?.concept])).toEqual([
      ["Equivalence relations", "C3.2"],
      ["Partitions", "C3.3"],
    ]);
    expect(r.sections[0].html?.body).toContain("nested");
    expect(r.sections[0].html?.css).toContain("teal");
    expect(r.sections[0].blocks).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("falls back to one section for a page without concept sections, titled from the file", () => {
    const r = parseHtmlPage("<p>Just a note</p>", "notes.html");
    expect(r.title).toBe("notes");
    expect(r.sections).toHaveLength(1);
    expect(r.warnings.join(" ")).toMatch(/whole page is one section/);
  });

  it("warns about scripts and repeated concepts, and reads the page width", () => {
    const r = parseHtmlPage(page(`<script>alert(1)</script><section data-concept="A"></section><section data-concept="A"></section>`, `<meta name="padsync-width" content="0.6">`));
    expect(r.warnings.join(" ")).toMatch(/Scripts were removed/);
    expect(r.warnings.join(" ")).toMatch(/"A" has more than one section/);
    expect(r.sections[0].html?.width).toBe(0.6);
    expect(r.sections[0].html?.body).not.toContain("script");
  });
});

describe("sanitizeHtml", () => {
  it("keeps SVG, data attributes and https images; drops scripts, handlers and javascript: links", () => {
    const out = sanitizeHtml(
      `<svg viewBox="0 0 10 10"><circle cx="5" cy="5" r="4"/></svg><img src="https://x.test/a.png" onerror="alert(1)"><a href="javascript:alert(1)">x</a><span data-math>x^2</span><iframe src="https://evil.test"></iframe><style>body{}</style>`,
    );
    expect(out).toContain("<circle");
    expect(out).toContain('src="https://x.test/a.png"');
    expect(out).toContain("data-math");
    expect(out).not.toMatch(/onerror|javascript:|iframe|<style/);
  });

  it("keeps SVG geometry and drops links that would reach padSync's own origin", () => {
    const out = sanitizeHtml(`<svg viewBox="0 0 10 10" width="420"><rect x="4" y="4" width="10" height="5"/></svg><img src="/api/sync"><a href="#top">in page</a><a href="https://x.test">ok</a>`);
    expect(out).toContain('viewBox="0 0 10 10"');
    expect(out).toContain('<rect x="4" y="4" width="10" height="5">');
    expect(out).toContain('href="#top"');
    expect(out).toContain('href="https://x.test"');
    expect(out).not.toContain("/api/sync");
  });
});

describe("scopeCss", () => {
  it("scopes rules to the page, maps html/body/:root to it, and hoists fonts and keyframes", () => {
    const css = scopeCss(`@import url(https://x.test/a.css); /* c { } */ :root { --a: 1 } body, .x > html p { color: red } @media (min-width: 1px) { h2 { margin: 0 } } @keyframes k { to { opacity: 1 } } p::before { content: "}" }`);
    expect(css).not.toContain("@import");
    expect(css).toMatch(/^@keyframes k\{ to \{ opacity: 1 \} \}/);
    expect(css).toContain("@scope (.html-page) {");
    expect(css).toContain(":scope{ --a: 1 }");
    expect(css).toContain(":scope, .x > :scope p{ color: red }");
    expect(css).toContain("@media (min-width: 1px){h2{ margin: 0 }}");
    expect(css).toContain('p::before{ content: "}" }');
  });

  it("allows only data: and https: in url()", () => {
    expect(scopeCss(`.a { background: url(/api/secret) } .b { background: url("data:image/png;base64,AA") }`)).toMatch(/\.a\{ background: none \}[\s\S]*data:image/);
  });

  it("splits rules with strings and nested blocks", () => {
    expect(cssRules(`a{b:"{"} @media x { c { d: e } }`).map((r) => r.prelude)).toEqual(["a", "@media x"]);
  });
});

describe("rendering", () => {
  it("renders data-math and \\( \\) maths with KaTeX, and leaves code alone", () => {
    const out = renderHtmlBody(`<p>Let <span data-math>x \\in A</span> and \\(a < b\\).</p><div data-math="display">\\sum_i i</div><code>\\(not maths\\)</code>`);
    // Display maths is a .katex inside .katex-display, so three for two inline and one display.
    expect(out.match(/class="katex"/g)?.length).toBe(3);
    expect(out).toContain("katex-display");
    expect(out).toContain("<code>\\(not maths\\)</code>");
  });

  it("gives the AI the page's text with maths as LaTeX", () => {
    expect(htmlText(`<h2>Relations</h2><p>Let <span data-math>R \\subseteq A^2</span>.</p>`)).toBe("Relations\n\nLet $R \\subseteq A^2$.");
  });

  it("recognises page files", () => {
    expect(isHtmlFile({ name: "w05.HTML", type: "" })).toBe(true);
    expect(isHtmlFile({ name: "a.pdf", type: "application/pdf" })).toBe(false);
  });

  it("parses the sample page into concept sections", () => {
    const r = parseHtmlPage(readFileSync(resolve(__dirname, "../public/samples/cs1231s-week05.html"), "utf8"));
    expect(r.sections.length).toBeGreaterThanOrEqual(3);
    expect(r.sections.every((s) => s.html?.concept)).toBe(true);
    expect(r.warnings).toEqual([]);
  });
});

describe("besidePage", () => {
  it("puts a lassoed picture on the pad, level with where it was taken, no wider than the pad", () => {
    const at = besidePage({ src: "x", width: 2000, height: 1000 }, 688, 400);
    const w = at.picture.width / 2;
    expect(w).toBe(1376 - 688 - 64);
    expect(at.x - w / 2).toBe(688 + 32);
    expect(at.y - at.picture.height / 4).toBe(400);
  });
});

describe("pages too large to sync as one section (PS-038)", () => {
  const sizeOf = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).byteLength;

  it("splits a 3 MB-character CJK page (about 9 MB of UTF-8) into sections that each sync", () => {
    const para = `<p>${"漢字のノート".repeat(5000)}</p>`; // 30,007 chars, ~90 KB
    const body = para.repeat(100);
    expect(body.length).toBeGreaterThan(3_000_000);
    const { sections, warnings } = parseHtmlPage(`<html><head><title>Big</title></head><body>${body}</body></html>`);
    expect(sections.length).toBeGreaterThan(4);
    for (const s of sections) expect(sizeOf(s)).toBeLessThanOrEqual(MAX_HTML_SECTION_BYTES);
    expect(sections.map(s => s.html!.body).join("")).toBe(body);
    expect(warnings.join(" ")).toMatch(/too large to sync as one section/);
  });

  it("keeps a big concept section's concept on its first part, and its wrapper on every part", () => {
    const inner = `<p>${"🧪".repeat(40000)}</p>`.repeat(20); // ~3.2 MB
    const { sections } = parseHtmlPage(`<body><section data-concept="C1" data-title="Lab" class="lab">${inner}</section><section data-concept="C2"><p>small</p></section></body>`);
    const parts = sections.filter(s => s.html!.concept?.startsWith("C1"));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.map(s => s.html!.concept)).toEqual(["C1", ...parts.slice(1).map((_, i) => `C1~${i + 2}`)]);
    for (const s of parts) {
      expect(sizeOf(s)).toBeLessThanOrEqual(MAX_HTML_SECTION_BYTES);
      expect(s.html!.body).toMatch(/^<section[^>]*data-concept="C1"[^>]*class="lab"|^<section[^>]*class="lab"[^>]*data-concept="C1"/);
    }
    expect(sections.at(-1)!.html!.concept).toBe("C2");
  });

  it("refuses a single block too large to sync, before anything is stored", () => {
    expect(() => parseHtmlPage(`<body><p>${"漢".repeat(1_000_000)}</p></body>`)).toThrow(/too large to sync/);
  });
});

describe("the rendered-page cache (PS-101)", () => {
  const body = (i: number, pad = "") => `<section data-concept="c${i}"><h2>Page ${i}</h2><p>Let <span data-math>x_{${i}} \\in A</span>.</p>${pad}</section>`;

  it("keeps the last pages of a 250-page notebook when scrolling back", () => {
    clearHtmlCache();
    for (let i = 0; i < 250; i++) renderHtmlBody(body(i));
    expect(htmlCacheStats.misses).toBe(250);
    for (let i = 249; i >= 200; i--) renderHtmlBody(body(i));
    expect(htmlCacheStats).toEqual({ hits: 50, misses: 250 });
  });

  it("forgets the least recently used page one at a time, keeping pages in use", () => {
    clearHtmlCache();
    for (let i = 0; i < MAX_HTML_CACHE_ENTRIES; i++) {
      renderHtmlBody(body(i));
      renderHtmlBody(body(0)); // page 0 stays in use
    }
    renderHtmlBody(body(MAX_HTML_CACHE_ENTRIES)); // full: one page goes
    const misses = htmlCacheStats.misses;
    renderHtmlBody(body(0));
    renderHtmlBody(body(2));
    expect(htmlCacheStats.misses).toBe(misses); // the hot page and a recent one are kept
    renderHtmlBody(body(1)); // the oldest, gone
    expect(htmlCacheStats.misses).toBe(misses + 1);
  });

  it("bounds the characters kept however big the pages", () => {
    clearHtmlCache();
    const big = "<p>" + "a".repeat(1_000_000) + "</p>";
    for (let i = 0; i < 40; i++) renderHtmlBody(body(i, big));
    const misses = htmlCacheStats.misses;
    // About 2 MB per page (input and output): only the newest fit under the cap.
    const kept = Math.floor(MAX_HTML_CACHE_CHARS / 2_000_100);
    for (let i = 39; i > 39 - kept; i--) renderHtmlBody(body(i, big));
    expect(htmlCacheStats.misses).toBe(misses);
    renderHtmlBody(body(0, big));
    expect(htmlCacheStats.misses).toBe(misses + 1);
  });

  it("returns the same HTML from the cache as a first render", () => {
    clearHtmlCache();
    const first = Array.from({ length: 5 }, (_, i) => renderHtmlBody(body(i)));
    clearHtmlCache();
    for (let i = 4; i >= 0; i--) expect(renderHtmlBody(body(i))).toBe(first[i]);
    for (let i = 0; i < 5; i++) expect(renderHtmlBody(body(i))).toBe(first[i]);
    expect(first[0]).toContain('data-concept="c0"');
    expect(first[0]).toContain('class="katex"');
  });
});

it("renders LaTeX arrays with intercolumn spacing and preserves meaningful material", () => {
  const formula = "\\[\\begin{array}{c@{\\qquad}c}1&2\\\\3&4\\end{array}\\]";
  const html = renderHtmlBody(formula);
  expect(html).toContain("katex-display");
  expect(html).not.toContain("katex-error");
  expect(renderHtmlBody(formula.replace("\\qquad","="))).toContain("katex-error");
});
