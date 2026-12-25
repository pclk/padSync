import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classicsToAdd } from "@/lib/classics";
import { bookSections, parseEpub } from "@/lib/epub";
import type { NotebookEntity } from "@/lib/types";

// The classic novels offered on the Books shelf (public/books, made by scripts/build-classics.mjs):
// what the list says is what the importers read, on the web and in the apps that bundle the folder.
const folder = path.resolve(import.meta.dirname, "../public/books");
const classics = JSON.parse(readFileSync(path.join(folder, "classics.json"), "utf8")) as { id: string; title: string; author: string; year: number }[];

describe("classic novels", () => {
  it("lists each book in the folder once", () => {
    expect(readdirSync(folder).sort()).toEqual([...classics.flatMap((b) => [`${b.id}.epub`, `${b.id}.jpg`]), "classics.json"].sort());
  });

  it("offers only those not on the shelf", () => {
    const shelf = [{ data: { title: " jane eyre " } }] as NotebookEntity[];
    expect(classicsToAdd(classics, shelf).map((c) => c.id)).toEqual(classics.map((c) => c.id).filter((id) => id !== "jane-eyre"));
  });

  it.each(classics)("$title imports whole, under its listed name", async ({ id, title, author }) => {
    const book = await parseEpub(new Uint8Array(readFileSync(path.join(folder, `${id}.epub`))));
    expect(book).toMatchObject({ title, author });
    expect(book.cover?.mime).toBe("image/jpeg");
    expect(book.cover!.bytes.length).toBeLessThan(120_000);
    expect(book.warnings).toBeUndefined();
    expect(book.chapters.length).toBeGreaterThan(9);
    // It opens on the book's own words, not the publisher's title pages.
    expect(book.chapters.map((c) => c.title)).not.toEqual(expect.arrayContaining(["Titlepage", "Imprint", "Uncopyright"]));
    expect(bookSections(book).length).toBeGreaterThan(30);
  });
});
