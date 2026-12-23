import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PipelineSource } from "../bridge/pipeline";
import { bookName, bookSections, boxesFor, checkPicks, isBook, matchSections, maybeBook, printedNumbers, type Line, type Outline } from "../bridge/textbook";
import { CourseBooks, type BookTools } from "../bridge/week-book";

// A course's textbook beside its weekly files (bridge/textbook.ts, bridge/week-book.ts): found and
// matched by code, picked from by line number, and shown as the book printed it.

/** A 200-page book: §1.1 on pages 11–14, §1.2 on 14–19, §1.3 on 20–24, answers from page 190. */
const outline: Outline = {
  pages: 200,
  toc: [
    { title: "Contents", page: 3, level: 1 },
    { title: "Chapter 1 Vectors", page: 10, level: 1 },
    { title: "Section 1.1 Vectors in Engineering", page: 11, level: 2 },
    { title: "1.2 Dot Product and Orthogonality", page: 14, level: 2 },
    { title: "Exercise Set 1.2", page: 18, level: 3 },
    { title: "1.3 Vector Equations of Lines and Planes", page: 20, level: 2 },
    { title: "Chapter 2 Linear Systems", page: 25, level: 1 },
    { title: "Answers to Odd-Numbered Exercises", page: 190, level: 1 },
  ],
};
const pages = Array.from({ length: 200 }, (_, i) => `${i + 1 - 9 > 0 ? i + 1 - 9 : ""}\nplain page of text`);
pages[10] = "Section 1.1 Vectors in Engineering 2\nBound vectors and free vectors, arrows, displacement, velocity, resultant forces.";
pages[14] = "6\nTheorem 1.2.11 (Pythagoras) orthogonal vectors lengths squared hypotenuse triangle\nTheorem 1.2.12 (Cauchy Schwarz Inequality) dot product absolute value bounded norms";
pages[20] = "12\nTheorem 1.3.1 parametric equations line parallel nonzero vector point";
pages[191] = "Exercise Set 1.1\n1. (a) 3\nExercise Set 1.2\n1. 14\nExercise Set 1.3\n1. x = t";
const book = { id: "book", name: "Contemporary linear algebra -- Anton, Busby -- 2003.pdf", pages, sections: bookSections(outline, pages), printed: printedNumbers(pages) };

describe("finding a book and its sections", () => {
  it("goes by length and name, and by the folder it's in", () => {
    expect(isBook("Contemporary linear algebra.pdf", 639)).toBe(true);
    expect(isBook("Textbooks/Short notes.pdf", 90)).toBe(true);
    expect(isBook("Notes/Short notes.pdf", 90)).toBe(false);
    expect(isBook("Chapter1 Week 1.pdf", 300)).toBe(false);
    expect(isBook("Contemporary linear algebra.docx", 639)).toBe(false);
    expect(maybeBook("Week 3/slides.pdf")).toBe(true);
    expect(maybeBook("Slides Week 3.pdf")).toBe(false);
    expect(bookName(book.name)).toBe("Contemporary linear algebra");
  });

  it("reads sections, exercises and their answers from the bookmarks", () => {
    expect(book.sections.map((s) => [s.id, s.title, s.from, s.to])).toEqual([
      ["1.1", "Vectors in Engineering", 11, 14],
      ["1.2", "Dot Product and Orthogonality", 14, 20],
      ["1.3", "Vector Equations of Lines and Planes", 20, 24],
    ]);
    expect(book.sections[1].exercises).toEqual([18, 20]);
    expect(book.sections.map((s) => s.answers)).toEqual([[192], [192], [192]]);
  });

  it("fills in a section without a bookmark from the book's running heads", () => {
    const bare = { ...outline, toc: outline.toc.filter((e) => !e.title.includes("1.1")) };
    const more = [...pages];
    more[29] = "Section 2.1 Introduction to Systems 21";
    more[34] = "Section 2.2 Solving Systems by Row Reduction 26";
    expect(bookSections(bare, more).map((s) => [s.id, s.from])).toEqual([["1.1", 11], ["1.2", 14], ["1.3", 20], ["2.1", 30], ["2.2", 35]]);
  });

  it("works out the printed page numbers", () => {
    expect(book.printed[20]).toBe(12);
    expect(book.printed[3]).toBeUndefined();
  });
});

describe("matching a week to the book", () => {
  it("goes by the numbered statements both have", () => {
    const week = ["Theorem 1.2.11 (Pythagoras). If u and v are orthogonal vectors, their lengths squared add.", "Theorem 1.2.12 (Cauchy Schwarz Inequality): the dot product is bounded by the norms"];
    expect(matchSections(book, week, ["Three inequalities"]).map((m) => [m.section.id, m.shared])).toEqual([["1.2", ["Theorem 1.2.11", "Theorem 1.2.12"]]]);
  });

  it("not by a number alone: another book's Theorem 1.2.12 is about something else", () => {
    const week = ["Theorem 1.2.11 continuous functions attain extreme values on closed intervals", "Theorem 1.2.12 every bounded monotone sequence converges to its supremum"];
    expect(matchSections(book, week, ["Limits"]).some((m) => m.shared.length)).toBe(false);
  });

  it("by its words when the week has no numbers", () => {
    expect(matchSections(book, ["A line through a point parallel to a nonzero vector has parametric equations."], ["Lines and planes"])[0]?.section.id).toBe("1.3");
  });
});

const line = (t: string, y: number, x0 = 0.1, x1 = 0.9): Line => ({ t, x0, y0: y, x1, y1: y + 0.02 });
const linesOf = () => Array.from({ length: 10 }, (_, i) => line(`line ${i} of the page`, 0.1 + i * 0.05));

describe("what the model picked", () => {
  const given = { concepts: new Set(["C1", "C2"]), sections: book.sections, lines: new Map([[15, linesOf()], [18, linesOf()], [192, linesOf()]]) };

  it("keeps only lines, pages and concepts it was given", () => {
    const { picks, pages: filed } = checkPicks({
      parts: [
        { concept: "C1", kind: "proof", title: "Proof of Cauchy–Schwarz", from: [{ page: 15, a: 2, b: 6 }] },
        { concept: "C1", kind: "proof", title: "The same lines", from: [{ page: 15, a: 5, b: 8 }] },
        { concept: "C1", kind: "practice", title: "Angles", from: [{ page: 18, a: 1, b: 2 }], answers: [{ page: 192, a: 0, b: 1 }] },
        { concept: "C1", kind: "definition", title: "Past the end", from: [{ page: 15, a: 2, b: 60 }] },
        { concept: "C1", kind: "definition", title: "Answers as text", from: [{ page: 192, a: 2, b: 3 }] },
        { concept: "C9", kind: "proof", title: "Another week", from: [{ page: 18, a: 5, b: 6 }] },
        { concept: "C2", kind: "poem", title: "No such kind", from: [{ page: 18, a: 5, b: 6 }] },
      ],
      pages: { C1: [15, 16, 400], C2: [16, 17], C9: [18] },
    }, given);
    expect(picks.map((p) => [p.title, p.section, p.answers])).toEqual([["Proof of Cauchy–Schwarz", "1.2", undefined], ["Angles", "1.2", [{ page: 192, a: 0, b: 1 }]]]);
    expect(filed).toEqual([{ concept: "C1", page: 15 }, { concept: "C1", page: 16 }, { concept: "C2", page: 17 }]);
    expect(checkPicks("nonsense", given)).toEqual({ picks: [], pages: [] });
  });

  it("crops whole lines, their neighbours left out", () => {
    const [b] = boxesFor({ page: 15, a: 2, b: 4 }, linesOf());
    expect(b.page).toBe(15);
    expect(b.y0).toBeLessThan(0.2); expect(b.y0).toBeGreaterThan(0.17);
    expect(b.y1).toBeGreaterThan(0.32); expect(b.y1).toBeLessThan(0.35);
    // A page set in two columns: only the one the lines are in.
    const two = [...Array.from({ length: 8 }, (_, i) => line(`l${i}`, 0.1 + i * 0.05, 0.08, 0.48)), ...Array.from({ length: 8 }, (_, i) => line(`r${i}`, 0.1 + i * 0.05, 0.52, 0.92))];
    const [right] = boxesFor({ page: 18, a: 9, b: 10 }, two);
    expect(right.x0).toBeGreaterThan(0.5);
    expect(boxesFor({ page: 18, a: 6, b: 9 }, two)).toHaveLength(2);
  });
});

describe("the book's part of a week", () => {
  const src = (id: string, path: string, more: Partial<PipelineSource> = {}): PipelineSource =>
    ({ id, path, name: path.split("/").pop()!, class: "readable", state: "new", fingerprint: `${id}-print`, ...more }) as PipelineSource;
  const sources = [src("book", book.name), src("w1", "Chapter1 Week 1.pdf"), src("deck", "Big deck.pdf")];
  const week = ["Theorem 1.2.11 (Pythagoras). If u and v are orthogonal vectors, their lengths squared add.", "Theorem 1.2.12 (Cauchy Schwarz Inequality): the dot product is bounded by the norms"];
  const picked = {
    parts: [
      { concept: "C1", kind: "proof", title: "Proof of Cauchy–Schwarz", why: "The slides only state it.", from: [{ page: 15, a: 2, b: 6 }] },
      { concept: "C1", kind: "practice", title: "Angles", from: [{ page: 18, a: 1, b: 2 }], answers: [{ page: 192, a: 0, b: 1 }] },
    ],
    pages: { C1: [14, 15, 16] },
  };

  async function setup(agent: () => Promise<unknown>) {
    const work = await mkdtemp(join(tmpdir(), "padsync-books-"));
    const file = join(work, "a.pdf");
    await writeFile(file, Buffer.alloc(500_000));
    const tools = {
      outline: vi.fn(async () => outline),
      text: vi.fn(async () => pages),
      lines: vi.fn(async (_: string, wanted: number[]) => Object.fromEntries(wanted.map((p) => [p, linesOf()]))),
      clips: vi.fn(async (_: string, specs: string[]) => specs.map((s) => Buffer.from(s))),
    } satisfies BookTools;
    const warnings: string[] = [];
    const run = vi.fn(agent);
    const open = async (skip: string[] = []) => {
      const books = new CourseBooks(tools, work, (s) => warnings.push(s));
      await books.find(sources, { fileOf: async () => file, pageCount: async (s) => (s.id === "book" ? 200 : s.id === "deck" ? 60 : 25), skip });
      return books;
    };
    const get = (books: CourseBooks, more = {}) => books.week({
      week: 1, label: "Week 1", concepts: [{ id: "C1", label: "Inequalities", missing: ["No proof"] }, { id: "C2", label: "Matrices" }], texts: week, agent: run as never,
      add: (data, mime) => `${mime}:${Buffer.from(data).toString()}`, ...more,
    });
    return { tools, warnings, run, open, get };
  }

  it("shows the picked lines, their answers and every page of the section under its concept", async () => {
    const t = await setup(async () => picked);
    const books = await t.open();
    expect(books.ids()).toEqual(["book"]);
    const got = (await t.get(books))!;
    expect(t.run).toHaveBeenCalledTimes(1);
    const [proof, practice] = got.parts.get("C1")!;
    expect(proof).toMatchObject({ kind: "proof", title: "Proof of Cauchy–Schwarz", where: "p. 6", cite: "Contemporary linear algebra, §1.2, p. 6", sourceId: "book" });
    // A proof starts folded, so it's the small format; an exercise is in sight, its answers folded.
    expect(proof.images[0]).toMatch(/^image\/webp:15:/);
    expect(practice.images[0]).toMatch(/^image\/jpeg:18:/);
    expect(practice.answers!.images[0]).toMatch(/^image\/webp:192:/);
    expect(got.pages.get("C1")![0].pages.map((p) => p.page)).toEqual([14, 15, 16]);
    // Pages it filed under nothing still come, at the end of the week.
    expect(got.rest.flatMap((r) => r.pages.map((p) => p.page))).toEqual([17, 18, 19, 20]);
    expect(got.used).toEqual([{ id: "book", name: "Contemporary linear algebra", sections: ["§1.2"], pages: 7, parts: 2 }]);
    expect(got.waiting).toBe(false);
  });

  it("asks and draws nothing again when the week is rendered again", async () => {
    const t = await setup(async () => picked);
    await t.get(await t.open());
    for (const f of [t.tools.outline, t.tools.text, t.tools.lines, t.tools.clips]) f.mockClear();
    const again = (await t.get(await t.open(), { cacheOnly: true }))!;
    expect(t.run).toHaveBeenCalledTimes(1);
    for (const f of [t.tools.outline, t.tools.text, t.tools.lines, t.tools.clips]) expect(f).not.toHaveBeenCalled();
    expect(again.parts.get("C1")).toHaveLength(2);
  });

  it("still has the book's pages when picking fails or has to wait", async () => {
    const failed = await setup(async () => { throw new Error("no model"); });
    const got = (await failed.get(await failed.open()))!;
    expect(got.parts.size).toBe(0);
    expect(got.rest.flatMap((r) => r.pages)).toHaveLength(7);
    expect(failed.warnings.join()).toContain("without choosing from them (no model)");
    const later = await setup(async () => picked);
    expect((await later.get(await later.open(), { cacheOnly: true }))!.waiting).toBe(true);
    expect(later.run).not.toHaveBeenCalled();
  });

  it("keeps a book you set aside off the page, and reads books as files when there's nothing else", async () => {
    const t = await setup(async () => picked);
    const held = await t.open(["book"]);
    expect(held.has("book")).toBe(true);
    expect(await t.get(held)).toBeUndefined();
    const alone = new CourseBooks(t.tools, await mkdtemp(join(tmpdir(), "padsync-books-")), () => {});
    await alone.find([sources[0]], { fileOf: async () => "/x", pageCount: async () => 200 });
    expect(alone.size).toBe(0);
  });
});
