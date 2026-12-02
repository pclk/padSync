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

describe("pandoc's text blocks in Markdown documents", () => {
  const nb = (s: string) => s.replace(/^ +/gm, (m) => " ".repeat(m.length));

  it("keeps a calendar laid out with (non-breaking) spaces as it is", () => {
    const html = renderMarkdownDocument(nb("Calendar:\n\n      August 2026\n   Sun Mon Tue\n 1:  9  10  11\n 2: 16  17  18\n\n      October 2026\n 7:  1   2   3\n 8:  4   5   6\n\nAfter.")).html;
    expect(html).toContain('<pre class="md-pre"><code>     August 2026\n  Sun Mon Tue\n1:  9  10  11\n2: 16  17  18\n\n     October 2026\n7:  1   2   3\n8:  4   5   6</code></pre>');
    expect(html).toContain("<p>After.</p>");
  });

  it("keeps short indented lines as lines", () => {
    expect(renderMarkdownDocument("  Recess week: 19 - 27 Sep\n  Exam: 26 Nov\n\nNext").html).toContain("<p>Recess week: 19 - 27 Sep<br>Exam: 26 Nov</p>");
    // A list's own lines are still a list.
    expect(renderMarkdownDocument("- a\n  more\n- b").html).toContain("<li>a\nmore</li>");
  });

  it("reads grid tables, with cells spanning rows and columns", () => {
    const html = renderMarkdownDocument([
      "  +:------:+:----:+:----:+",
      "  | Venue  | Monday      |",
      "  |        +------+------+",
      "  |        | 8am  | 10am |",
      "  +--------+------+------+",
      "  | SR8    | T01A | T02A |",
      "  |        | Yi   | Bo   |",
      "  +--------+------+------+",
    ].join("\n")).html;
    expect(html).toContain('<td rowspan="2"><p>Venue</p>\n</td><td colspan="2"><p>Monday</p>');
    expect(html).toContain("<td><p>T01A<br>Yi</p>");
    expect(html).not.toContain("+---");
  });

  it("reads a grid table without its top border, and a table inside a cell", () => {
    const html = renderMarkdownDocument([
      "| Course Info | Weightages:                    |",
      "|             |                                |",
      "|  Staff      |   ------------------  ----     |",
      "|  CA         |     Tutorials           5%     |",
      "|             |                                |",
      "|             |     Final exam          50%    |",
      "|             |   ------------------  ----     |",
      "+-------------+--------------------------------+",
    ].join("\n")).html;
    expect(html).toContain('<table class="md-grid">');
    expect(html).toContain("<p>Staff<br>CA</p>");
    expect(html).toContain('<table class="md-simple"><tbody><tr><td>Tutorials</td><td>5%</td></tr><tr><td>Final exam</td><td>50%</td></tr></tbody></table>');
  });

  it("shows a grid whose borders don't add up as text, not a run-on paragraph", () => {
    const html = renderMarkdownDocument("+----+----+\n| a  | b\n+----+----+").html;
    expect(html).toContain('<pre class="md-pre">');
  });

  it("reads simple and multiline tables, with a header line or one that reads as one", () => {
    const simple = renderMarkdownDocument("Name    Mark\n------  ----\nAda     90\nBo      85\n\nAfter").html;
    expect(simple).toContain('<table class="md-simple"><thead><tr><th>Name</th><th>Mark</th></tr></thead><tbody><tr><td>Ada</td><td>90</td></tr><tr><td>Bo</td><td>85</td></tr></tbody></table>');
    const multi = renderMarkdownDocument([
      "    -----------------  ---------  -----------",
      "    Event              Venue      Date",
      "",
      "    Mid-term Test      MPSH2A     7 Oct",
      "    (See Term Tests.)",
      "",
      "    Exam               TBU        26 Nov",
      "    -----------------  ---------  -----------",
    ].join("\n")).html;
    expect(multi).toContain("<thead><tr><th>Event</th><th>Venue</th><th>Date</th></tr></thead>");
    expect(multi).toContain("<tr><td>Mid-term Test (See Term Tests.)</td><td>MPSH2A</td><td>7 Oct</td></tr>");
    // Not a table: a heading's underline, a rule, and GitHub tables.
    expect(renderMarkdownDocument("Title\n-----\n\n---\n\n| a | b |\n|---|---|\n| 1 | 2 |").html).toMatch(/<h2[^>]*>Title<\/h2>\n<hr>\n<table>/);
  });
});
