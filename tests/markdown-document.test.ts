import { describe, expect, it } from "vitest";
import { frontMatter, headingId, renderMarkdownDocument } from "@/lib/markdown";
import { resolveCoursePath } from "@/lib/source-files";

describe("Markdown files as documents", () => {
  it("gives headings unique ids and an outline", () => {
    const doc = renderMarkdownDocument("# Week 5\n\n## Sorting *fast*\n\ntext\n\n## Sorting fast\n");
    expect(doc.headings).toEqual([
      { level: 1, text: "Week 5", id: "md-week-5" },
      { level: 2, text: "Sorting fast", id: "md-sorting-fast" },
      { level: 2, text: "Sorting fast", id: "md-sorting-fast-2" },
    ]);
    expect(doc.html).toContain('<h2 id="md-sorting-fast">Sorting <em>fast</em></h2>');
    expect(headingId("Café & Crème!")).toBe("md-cafe-creme");
  });

  it("reads front matter and leaves it out of the page", () => {
    const doc = renderMarkdownDocument('---\ntitle: "Lecture 9"\ntags:\n  - graphs\n  - BFS\n---\n# Body');
    expect(doc.meta).toEqual([["title", "Lecture 9"], ["tags", "graphs, BFS"]]);
    expect(doc.html).not.toContain("title:");
    expect(frontMatter("no front matter").meta).toEqual([]);
  });

  it("names relative pictures and links by path for the caller to resolve", () => {
    const doc = renderMarkdownDocument("![tree](img/tree.png) [next](../Week%206/notes.md) [web](https://x.org) [top](#intro)");
    expect(doc.html).toContain('<img data-src-path="img/tree.png" alt="tree" loading="lazy">');
    expect(doc.html).toContain('<a href="#" data-path="../Week%206/notes.md">next</a>');
    expect(doc.html).toContain('<a href="https://x.org" target="_blank" rel="noreferrer">web</a>');
    expect(doc.html).toContain('<a href="#intro">top</a>');
  });

  it("keeps raw HTML for the caller to sanitise, with relative pictures named by path", () => {
    const doc = renderMarkdownDocument('<details><summary>Hint</summary>\n\n<img src="fig 1.png" width="200">\n\n</details>');
    expect(doc.html).toContain("<details><summary>Hint</summary>");
    expect(doc.html).toContain('<img data-src-path="fig 1.png" width="200">');
  });

  it("still renders maths, colours and callouts", () => {
    const html = renderMarkdownDocument(":::tip\n$x^2$ is [big]{.red}\n:::").html;
    expect(html).toContain("md-callout-tip");
    expect(html).toContain("katex");
    expect(html).toContain('class="md-c-red"');
  });

  it("counts words outside code", () => {
    expect(renderMarkdownDocument("one two three\n\n```\nnot counted at all\n```\n").words).toBe(3);
  });
});

describe("resolveCoursePath", () => {
  it("resolves from the file's folder, or the course folder with a leading slash", () => {
    expect(resolveCoursePath("Week 5/notes.md", "img/a.png")).toBe("Week 5/img/a.png");
    expect(resolveCoursePath("Week 5/notes.md", "../Week%206/b.md#part")).toBe("Week 6/b.md");
    expect(resolveCoursePath("Week 5/notes.md", "./c.md")).toBe("Week 5/c.md");
    expect(resolveCoursePath("Week 5/notes.md", "/Admin/Syllabus.pdf")).toBe("Admin/Syllabus.pdf");
  });
  it("refuses paths that leave the course folder", () => {
    expect(resolveCoursePath("notes.md", "../secret.txt")).toBeNull();
    expect(resolveCoursePath("Week 5/notes.md", "../../x")).toBeNull();
  });
});
