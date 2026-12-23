import { readdir, readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { loadGuide } from "@/components/doc/guide";

const guide = loadGuide();

it("keeps the bundled Mac chapter titles and the web guide's navigation in sync", async () => {
  const files = (await readdir("docs/developer")).filter((file) => file.endsWith(".md")).sort();
  const titles: string[] = [];
  for (const file of files) {
    // MacGuide reads the first line of every Markdown file, including the vocabulary.
    const [heading] = (await readFile(`docs/developer/${file}`, "utf8")).split("\n", 1);
    expect(heading, file).toMatch(/^# \S/);
    if (/^\d+-/.test(file)) titles.push(heading.slice(2));
  }

  const { chapters, parts } = await guide;
  expect(chapters.map((c) => c.title)).toEqual([...titles, "Glossary"]);
  expect(parts).toHaveLength(chapters.length);
  for (const [index, chapter] of chapters.entries()) {
    expect(parts[index]).toContain(`<h1 id="${chapter.id}">`);
    for (const section of chapter.sections) expect(parts[index]).toContain(`<h2 id="${section.id}">`);
  }
});

it("resolves internal guide links in both the web and Mac readers", async () => {
  const { chapters, parts } = await guide;
  const html = parts.join("\n");
  // MacGuide handles chapter fragments only, deriving them from the bundled titles.
  // The web glossary is generated, so it has no corresponding Mac chapter.
  const targets = new Set(chapters.slice(0, -1).map(({ title }) =>
    "md-" + title.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean).join("-"),
  ));
  expect([...targets]).toEqual(chapters.slice(0, -1).map((chapter) => chapter.id));
  // Relative files turn into data-path links, which only the course reader handles.
  expect(Array.from(html.matchAll(/ data-path="([^"]+)"/g), (m) => m[1])).toEqual([]);
  const links = Array.from(html.matchAll(/href="#([^"]*)"/g), (m) => m[1]);
  expect(links.filter((id) => !targets.has(id))).toEqual([]);
});

it("ships every guide illustration with a description, dimensions and a resolved asset URL", async () => {
  const { resolveFigures } = await import("@/components/doc/DocFigures");
  const { parts } = await guide;
  const html = parts.join("\n");
  const files = (await readdir("docs/developer/figures")).filter((name) => name.endsWith(".svg"));
  const referenced = Array.from(html.matchAll(/data-figure="figures\/([^"]+)"/g), (match) => match[1]);
  expect([...new Set(referenced)].sort()).toEqual(files.sort());
  const rendered = resolveFigures(html);
  const images = rendered.match(/<img src="[^"]+" width="\d+" height="\d+" alt="[^"]+" loading="lazy">/g) ?? [];
  expect(images.length).toBeGreaterThan(0);
  expect(images).toHaveLength(referenced.length);
  expect(rendered.includes("data-src-path=")).toBe(false);
  expect(rendered.includes("data-figure=")).toBe(false);
});
