// @vitest-environment jsdom
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SectionEntity } from "@/lib/types";
import { CORPUS } from "./helpers/corpus";

// The corpus notebooks (FT-012) through the real PDF export: PrintNotebook mounts every section
// off screen, including what Questions only folds away (PS-025), in order, and buildPdf writes one
// page each. Only the pixel capture is stubbed (jsdom draws nothing): each page's picture carries
// its section id, so the PDF's page order can be read back. scripts/corpus-check.mjs runs this
// again with CORPUS_SHOTS set: its Chromium screenshots become the pages, and the PDF is kept.

const { children, sectionsOf } = vi.hoisted(() => ({ children: new Map<string, unknown[]>(), sectionsOf: new Map<string, unknown[]>() }));
vi.mock("@/lib/store", () => ({
  pageChildren: async (sectionId: string, kind: string) => children.get(`${sectionId}/${kind}`) ?? [],
  pageFoldRows: async () => [],
  liveSections: async (notebookId: string) => sectionsOf.get(notebookId) ?? [],
}));
vi.mock("@/lib/pdf-export", async (original) => ({
  ...(await original<typeof import("@/lib/pdf-export")>()),
  sectionPage: async (s: SectionEntity, el: HTMLElement) => {
    // What was mounted for the section must be it.
    const mounted = el.closest("[data-section-id]") ?? el.querySelector("[data-section-id]");
    if (mounted?.getAttribute("data-section-id") !== s.id) throw new Error(`section ${s.id} printed as ${mounted?.getAttribute("data-section-id")}`);
    const jpeg = new TextEncoder().encode(`section:${s.id}`);
    return { jpeg, w: 2, h: 2, cssW: 1376, cssH: 900 };
  },
}));

/** The page count and each page's picture bytes, in page order, read back from a PDF buildPdf wrote. */
export function readPdf(bytes: Uint8Array) {
  const text = new TextDecoder("latin1").decode(bytes);
  const count = Number(/\/Type \/Pages \/Count (\d+)/.exec(text)?.[1]);
  const images = [...text.matchAll(/\/Subtype \/Image [^>]*\/Length (\d+) >>\nstream\n/g)].map((m) => {
    const start = m.index + m[0].length;
    return bytes.slice(start, start + Number(m[1]));
  });
  return { count, images };
}

const load = (name: string) => JSON.parse(readFileSync(join(CORPUS, name), "utf8")) as { sections: SectionEntity[]; children: { kind: string; parentId: string }[]; hidden: string[] };

beforeEach(() => {
  children.clear();
  sectionsOf.clear();
  document.body.innerHTML = "";
});

describe("corpus notebooks exported to PDF", () => {
  for (const name of ["notebook-clean.json", "notebook-degraded.json"]) {
    it(`${name}: every page, folded or not, once and in order`, async () => {
      const nb = load(name);
      for (const c of nb.children) children.set(`${c.parentId}/${c.kind}`, [...(children.get(`${c.parentId}/${c.kind}`) ?? []), c]);
      sectionsOf.set("nb-corpus", nb.sections);
      const { notebooksPdf, sectionsPdf } = await import("@/components/PrintNotebook");
      for (const pdf of [await sectionsPdf(nb.sections), await notebooksPdf(["nb-corpus"])]) {
        const { count, images } = readPdf(new Uint8Array(await pdf.arrayBuffer()));
        expect(count).toBe(nb.sections.length);
        expect(images.map((b) => new TextDecoder("latin1").decode(b).replace(/^section:/, ""))).toEqual(nb.sections.map((s) => s.id));
      }
    });
  }

  it.runIf(!!process.env.CORPUS_SHOTS)("builds the PDF from Chromium's screenshots of the corpus (scripts/corpus-check.mjs)", async () => {
    const shots = JSON.parse(readFileSync(process.env.CORPUS_SHOTS!, "utf8")) as { page: string; file: string; w: number; h: number }[];
    const { buildPdf } = await import("@/lib/pdf-export");
    const pages = shots.map((s) => ({ jpeg: new Uint8Array(readFileSync(s.file)), w: s.w, h: s.h, cssW: s.w, cssH: s.h }));
    const bytes = new Uint8Array(await buildPdf(pages).arrayBuffer());
    writeFileSync(join(process.env.CORPUS_SHOTS!, "..", "corpus.pdf"), bytes);
    const { count, images } = readPdf(bytes);
    expect(count).toBe(shots.length);
    images.forEach((img, i) => expect(Buffer.compare(Buffer.from(img), Buffer.from(pages[i].jpeg)), shots[i].page).toBe(0));
  });
});
