import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { renderMarkdownDocument } from "../../lib/markdown";

// Builds the developer guide (/doc) from docs/developer at build time:
// - every NN-*.md chapter, in file-name order, rendered as one Markdown document (so heading ids are
//   unique across chapters and links between chapters are plain #md-… anchors);
// - glossary terms: `[[key]]` or `[[shown text|key]]` in a chapter becomes a dotted-underlined term
//   whose tooltip is the key's entry in terms.json (DocTerms shows it; an entry's `label` is how a
//   plain `[[key]]` reads in running text). An unknown key fails the build, so a typo can't ship as
//   a term without an explanation;
// - a generated Glossary chapter at the end, listing every term.

const DIR = path.join(process.cwd(), "docs/developer");

export interface GuideTerm {
  /** The term as the glossary and the tooltip name it. */
  term: string;
  /** The words shown in running text for a plain `[[key]]`, when they differ from `term`. */
  label?: string;
  tip: string;
}

export interface GuideChapter {
  id: string;
  title: string;
  sections: { id: string; title: string }[];
}

const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const TERM = /\[\[([^\]|\n]+?)(?:\|([a-z0-9-]+))?\]\]/g;

/** Replaces `[[…]]` outside code (fenced blocks and inline code spans) with term markup. */
export function markTerms(src: string, terms: Record<string, GuideTerm>, where: string): string {
  // Fenced blocks are odd parts of the split; inside the rest, inline code spans are left alone too.
  return src
    .split(/(^```[\s\S]*?^```[ \t]*$)/m)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .split(/(`[^`\n]*`)/)
            .map((piece, j) =>
              j % 2
                ? piece
                : piece.replace(TERM, (_, shown: string, key?: string) => {
                    const id = (key ?? shown).trim();
                    const entry = terms[id];
                    if (!entry) throw new Error(`docs/developer/${where}: unknown term "${id}" (add it to terms.json)`);
                    const label = key ? shown : (entry.label ?? entry.term);
                    return `<span class="doc-term" tabindex="0" data-term="${escapeHtml(id)}">${escapeHtml(label)}</span>`;
                  }),
            )
            .join(""),
    )
    .join("");
}

function glossaryChapter(terms: Record<string, GuideTerm>): string {
  const rows = Object.entries(terms)
    .sort(([, a], [, b]) => a.term.localeCompare(b.term, "en", { sensitivity: "base" }))
    .map(([, t]) => `| **${t.term.replace(/\|/g, "\\|")}** | ${t.tip.replace(/\|/g, "\\|")} |`);
  return [
    "# Glossary",
    "",
    "Every term the guide underlines, in one place. Hover or tap an underlined term anywhere in the guide to see its entry.",
    "",
    "| Term | Meaning |",
    "| --- | --- |",
    ...rows,
  ].join("\n");
}

// Only standalone, bundled figures are shared with MacGuide. Reserve their space
// before lazy loading so a deep link doesn't move as the reader scrolls.
async function prepareFigures(html: string) {
  const figure = /<p><img data-src-path="(figures\/[a-z0-9-]+\.svg)" alt="([^"]+)" loading="lazy"><\/p>/g;
  for (const [tag, file, alt] of html.matchAll(figure)) {
    const svg = await readFile(path.join(DIR, file), "utf8");
    const dimensions = /<svg\b[^>]*\bwidth="(\d+)"[^>]*\bheight="(\d+)"/.exec(svg);
    if (!dimensions) throw new Error(`Missing SVG dimensions in ${file}`);
    const [, width, height] = dimensions;
    html = html.replace(tag, () =>
      `<figure><button type="button" class="doc-figure" aria-haspopup="dialog" title="Enlarge diagram">` +
      `<span class="sr-only">Enlarge diagram. </span><img data-figure="${file}" width="${width}" height="${height}" alt="${alt}" loading="lazy">` +
      `</button></figure>`);
  }
  if (html.includes("<img data-src-path=")) throw new Error("Guide images need a standalone figures/name.svg and alt text");
  return html;
}

export async function loadGuide() {
  const terms = JSON.parse(await readFile(path.join(DIR, "terms.json"), "utf8")) as Record<string, GuideTerm>;
  const files = (await readdir(DIR)).filter((f) => /^\d+-.*\.md$/.test(f)).sort();
  const texts = await Promise.all(files.map(async (f) => markTerms(await readFile(path.join(DIR, f), "utf8"), terms, f)));
  const doc = renderMarkdownDocument([...texts, glossaryChapter(terms)].join("\n\n"));
  const chapters: GuideChapter[] = [];
  for (const h of doc.headings) {
    if (h.level === 1) chapters.push({ id: h.id, title: h.text, sections: [] });
    else if (h.level === 2) chapters.at(-1)?.sections.push({ id: h.id, title: h.text });
  }
  // Each chapter in its own <section>, split where its h1 starts.
  const parts = (await prepareFigures(doc.html)).split(/(?=<h1 id=")/).filter((p) => p.trim());
  return { chapters, parts, words: doc.words, terms };
}
