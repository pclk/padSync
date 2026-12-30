import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { AgentTask, PipelineSource } from "../bridge/pipeline";
import { bookName, bookSections, boxesFor, checkPicks, featuredPicks, figuresOf, isBook, matchSections, maybeBook, partBoxes, printedNumbers, type BookPick, type Line, type Outline, type Rect } from "../bridge/textbook";
import { keptWriting } from "../bridge/kept";
import { referencePage } from "../bridge/pages";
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
    expect(book.printed[20]).toBe("12");
    expect(book.printed[3]).toBeUndefined();
  });

  it("reads the back of the book's own numbers, not the exercise numbers its pages start and end with", () => {
    // Body pages 1–20 numbered plainly, then answers numbered A1, A2, … as Anton & Busby's are.
    const body = Array.from({ length: 20 }, (_, i) => `${i + 1} Chapter 1 Vectors\nthe matrices A1 and A2 act on R3 \ntext`);
    const ends = [9, 21, 5, 13, 29, 3, 17, 7, 25, 11];
    const back = Array.from({ length: 10 }, (_, i) => `${ends[i]}. (a) x = 3\n${i % 2 ? `A${i + 1} Answers to Odd-Numbered Exercises` : `Answers to Odd-Numbered Exercises A ${i + 1}`}\nA2 R4\n${ends[9 - i]}. x = 4\n${ends[(i + 3) % 10]}`);
    const got = printedNumbers([...body, ...back]);
    expect(got.slice(0, 20)).toEqual(Array.from({ length: 20 }, (_, i) => String(i + 1)));
    expect(got.slice(20)).toEqual(Array.from({ length: 10 }, (_, i) => `A${i + 1}`));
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
  it("limits the merged 4 + 2 + 3 picks and gives a later answered exercise a place", () => {
    const batches = [4,2,3].flatMap((n,i)=>Array.from({length:n},(_,j):BookPick=>({
      concept:"C3.5",kind:"explanation",title:"Part "+j,section:"2."+i,from:[{page:i,a:j,b:j}],
    })));
    const last = batches.at(-1)!;
    last.kind="practice";
    last.answers=[{page:99,a:1,b:2}];
    const other = {...last,concept:"C3.8"};
    expect(featuredPicks([...batches,other])).toEqual([...batches.slice(0,3),last,other]);
    expect(featuredPicks(batches,new Map([["C3.5",{length:3}]]))).toEqual([last]);
  });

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

// Pages of Anton & Busby, with the lines where they are in the scan.
describe("a part that runs over a page break", () => {
  const head = line("42 Chapter 2 Systems of Linear Equations", 0.036, 0.05, 0.4);
  const cut = (spans: { page: number; a: number; b: number }[], of: Record<number, Line[]>) => partBoxes(spans, new Map(Object.entries(of).map(([p, l]) => [Number(p), l])));

  it("keeps what's left at the foot of the page and the head of the next, though the lines given leave it out", () => {
    // Example 3 (p. 41): the simplified system under "This yields". Example 6 (p. 220): an equation the scan's text doesn't have at all.
    const foot = [head, line("Solve the linear system", 0.8), line("to the second equation. This yields the simplified system", 0.89), line("x+y = 4", 0.921, 0.22, 0.3), line("0 = - 6", 0.943, 0.25, 0.3)];
    const top = [head, line("0 0 1", 0.075, 0.3, 0.4), line("The second equation is contradictory, so there is no solution.", 0.12), line("Another matter.", 0.2)];
    const [a, b] = cut([{ page: 53, a: 1, b: 2 }, { page: 54, a: 2, b: 2 }], { 53: foot, 54: top });
    expect(a.y1).toBe(1);
    expect(b.y0).toBeGreaterThan(0.056); expect(b.y0).toBeLessThan(0.075);
    expect(b.y1).toBeLessThan(0.2);
    // The same lines on their own stop where they did.
    expect(cut([{ page: 53, a: 1, b: 2 }], { 53: foot })[0].y1).toBeLessThan(0.93);
    expect(cut([{ page: 53, a: 1, b: 2 }, { page: 60, a: 2, b: 2 }], { 53: foot, 60: top })[0].y1).toBeLessThan(0.93);
  });

  it("but not a sentence, another exercise or a page number that was left out", () => {
    const of = (last: Line) => cut([{ page: 53, a: 1, b: 1 }, { page: 54, a: 1, b: 1 }], { 53: [head, line("the end of it.", 0.8), last], 54: [head, line("Then this.", 0.1)] })[0].y1;
    expect(of(line("A new paragraph begins", 0.86))).toBeLessThan(0.84);
    expect(of(line("8. x + y = 4", 0.86))).toBeLessThan(0.84);
    expect(of(line("41", 0.95, 0.8, 0.85))).toBeCloseTo(0.946, 2);
    // A heading above the lines on the next page isn't theirs either.
    const next = cut([{ page: 53, a: 1, b: 1 }, { page: 54, a: 2, b: 2 }], { 53: [head, line("the end of it.", 0.8)], 54: [head, line("Section summary", 0.1), line("Then this.", 0.2)] })[1];
    expect(next.y0).toBeGreaterThan(0.18);
  });

  it("goes on from the foot of one column to the head of the next", () => {
    const two = [head, ...Array.from({ length: 8 }, (_, i) => line(`left ${i} words`, 0.1 + i * 0.05, 0.08, 0.48)), ...Array.from({ length: 8 }, (_, i) => line(`right ${i} words`, 0.2 + i * 0.05, 0.52, 0.92))];
    const [l, r] = cut([{ page: 18, a: 7, b: 10 }], { 18: two });
    expect(l.y1).toBe(1);
    expect(r.y0).toBeLessThan(0.07);
    expect(cut([{ page: 18, a: 7, b: 8 }], { 18: two })[0].y1).toBeLessThan(0.5);
  });

  it("brings the drawing above a caption", () => {
    // Figure 3.4.5 (p. 130): three planes with a letter here and there, then the caption under them.
    const figure = [head, line("v3", 0.12, 0.4, 0.42), line("Figure 3.4.5", 0.235, 0.1, 0.2), line("Linearly dependent", 0.235, 0.25, 0.35), line("LINEAR INDEPENDENCE We will now show", 0.27)];
    expect(cut([{ page: 141, a: 2, b: 3 }], { 141: figure })[0].y0).toBeLessThan(0.07);
    // Not the paragraph over the drawing, and not beside a margin figure.
    const under = [head, line("This is what it looks like.", 0.1), ...figure.slice(2)];
    const [b] = cut([{ page: 141, a: 2, b: 3 }], { 141: under });
    expect(b.y0).toBeGreaterThan(0.12); expect(b.y0).toBeLessThan(0.13);
  });
});

// Page 21 (PDF 33) of Anton & Busby: the scan's text has no caption for the cube, and one label on it.
describe("pieces of one page", () => {
  const boxes = (page: Line[], ...spans: [number, number][]) => partBoxes(spans.map(([a, b]) => ({ page: 7, a, b })), new Map([[7, page]]));

  // Cauchy–Schwarz on p. 24 of Anton & Busby: the margin's captions and the proof beside them.
  it("are one picture when they overlap or adjoin, and never come twice", () => {
    const page = [line("Figure 1.2.9", 0.4, 0.07, 0.15), line("The proof begins with a triangle.", 0.1, 0.28), line("It ends with a square root.", 0.7, 0.28), line("Something else follows it here.", 0.75, 0.28)];
    expect(boxes(page, [0, 0], [1, 2])).toEqual([expect.objectContaining({ page: 7 })]);
    const [b] = boxes(page, [0, 0], [1, 2]);
    expect(b.x0).toBeLessThan(0.07);
    expect(b.y0).toBeLessThan(0.1);
    expect(b.y1).toBeLessThan(0.75);
    // With another question between them they stay two, in the order of the page.
    expect(boxes(page, [3, 3], [1, 1]).map((x) => x.y0 < 0.2)).toEqual([true, false]);
  });

  it("stop at the words beside them: the text next to a sidebar, and the other column of a page of matrices", () => {
    const side = [line("A history box with its own words", 0.3, 0.06, 0.35), line("The text that runs beside the box here", 0.3, 0.38, 0.95)];
    expect(boxes(side, [0, 0])[0].x1).toBeLessThan(0.38);
    // p. 59: too few lines of words to tell by the page, but nothing here runs across it.
    const matrices = [line("A sentence over the whole width of the page.", 0.1, 0.1, 0.95), line("In Exercises 5 and 6, decide the form.", 0.5, 0.07, 0.47), line("[1 0", 0.56, 0.1, 0.2), line("In Exercises 9 and 10, solve the system.", 0.5, 0.54, 0.93), line("9. [1", 0.56, 0.53, 0.6), line("0 -3]", 0.56, 0.7, 0.76)];
    const [right] = boxes(matrices, [3, 5]);
    expect(right.x0).toBeGreaterThan(0.5);
    expect(boxes(matrices, [1, 5]).map((b) => b.x0 > 0.5)).toEqual([false, true]);
    // The heading in the margin is the text's own.
    const margin = [line("VECTOR EQUATIONS OF LINES", 0.2, 0.07, 0.26), line("Recall that a line has an equation of its own.", 0.2, 0.29, 0.95)];
    expect(boxes(margin, [1, 1])[0].x0).toBeLessThan(0.07);
  });
});

describe("a drawing a box would cut", () => {
  const cube: Rect = { x0: 0.357, y0: 0.626, x1: 0.557, y1: 0.785 };
  const axes: Rect = { x0: 0.69, y0: 0.598, x1: 0.887, y1: 0.783 };
  const triangle: Rect = { x0: 0.093, y0: 0.076, x1: 0.243, y1: 0.152 };
  const page = [
    line("Figure 1.2.5", 0.155, 0.09, 0.18), line("nonzero vectors are perpendicular if and only if their dot product is zero.", 0.24, 0.29, 0.95),
    line("Solution Assume that the cube has side a, and introduce a coordinate system as shown in", 0.34, 0.29, 0.95), line("Figure 1 . 2 . 6 . In this coordinate system the vector", 0.36, 0.29, 0.64),
    line("Thus, with the help of a calculating utility,", 0.52, 0.29, 0.59), line("(0, 0, a)", 0.63, 0.41, 0.46),
    line("Figure 1 . 2 . 7", 0.785, 0.69, 0.77), line("Find a nonzero vector that is perpendicular to v (Figure 1.2.7).", 0.82, 0.29, 0.86),
  ];
  const drawings = [triangle, axes, cube];
  const cut = (a: number, b: number, more: [number, Line[], Rect[]][] = []) =>
    partBoxes([{ page: 33, a, b }], new Map([[33, page], ...more.map(([p, l]) => [p, l] as const)]), new Map([[33, drawings], ...more.map(([p, , d]) => [p, d] as const)]));

  it("knows each figure by its caption, and the one whose caption the scan's text lacks", () => {
    expect(figuresOf({ lines: page, drawings }).map((f) => f.n).sort()).toEqual(["1.2.5", "1.2.6", "1.2.7"]);
    // Figure 1.1.8 (p. 4): one caption at the left of a row. Figure 1.3.5 (p. 32): one under two drawings.
    const row: Rect[] = [0.27, 0.5, 0.75].map((x) => ({ x0: x, y0: 0.35, x1: x + 0.18, y1: 0.45 }));
    expect(figuresOf({ lines: [line("Figure 1. 1.8", 0.46, 0.16, 0.25)], drawings: row })).toEqual([{ n: "1.1.8", rects: [...row, expect.anything()] }]);
    const over: Rect[] = [{ x0: 0.05, y0: 0.4, x1: 0.24, y1: 0.56 }, { x0: 0.05, y0: 0.58, x1: 0.21, y1: 0.69 }];
    const [stacked] = figuresOf({ lines: [line("Figure 1.3.5", 0.695, 0.05, 0.13)], drawings: over });
    expect(stacked.rects[0]).toEqual(over[0]);
    expect(stacked.rects[1].y1).toBeCloseTo(0.715);
    // Exercises are in two columns: the next column's circuit isn't Figure Ex-3.
    expect(figuresOf({ lines: [line("Figure Ex-3", 0.5, 0.1, 0.2)], drawings: [{ x0: 0.1, y0: 0.4, x1: 0.4, y1: 0.49 }, { x0: 0.55, y0: 0.4, x1: 0.9, y1: 0.49 }] }).map((f) => f.n)).toEqual([undefined, "Ex-3"]);
  });

  it("shows it whole, and leaves out the drawing of the next example", () => {
    const [b] = cut(2, 5);
    expect(b.y1).toBeLessThan(0.67);
    expect(b.also).toEqual([cube]);
    expect(b.without).toHaveLength(1);
    expect(b.without![0]).toMatchObject({ x0: axes.x0, y0: axes.y0 });
  });

  it("brings the figure the lines speak of, though the box ends before it", () => {
    const [b, ...more] = cut(2, 4);
    expect(more).toEqual([]);
    expect(b).toMatchObject({ also: [cube] });
    expect(b.without).toBeUndefined();
    expect(cut(4, 4)[0].also).toBeUndefined();
  });

  it("brings one from another page as its own picture, but never a second time", () => {
    const text = [line("The solution space is a line through the origin (see Figure 1.2.7, for example).", 0.3), line("Its span has the same shape (Figure 1.2.7).", 0.33)];
    const [own, figure, ...more] = partBoxes([{ page: 40, a: 0, b: 0 }, { page: 40, a: 1, b: 1 }], new Map([[33, page], [40, text]]), new Map([[33, drawings], [40, []]]));
    expect(own.page).toBe(40);
    expect(figure.page).toBe(33);
    expect(figure.y0).toBeLessThan(axes.y0);
    // The two lines are one picture.
    expect(more).toEqual([]);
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

  const inventory = { complete: true, exercises: ["19"], answers: ["19"] };
  async function setup(agent: () => Promise<unknown>, checked = false) {
    const work = await mkdtemp(join(tmpdir(), "padsync-books-"));
    const file = join(work, "a.pdf");
    await writeFile(file, Buffer.alloc(500_000));
    const tools = {
      ...(checked ? { sheets: async (parts: unknown[]) => parts.map(() => Buffer.from("sheet")), ruled: async () => [] } : {}),
      outline: vi.fn(async () => outline),
      text: vi.fn(async () => pages),
      lines: vi.fn(async (_: string, wanted: number[]) => Object.fromEntries(wanted.map((p) => [p, { lines: linesOf(), drawings: [] as Rect[] }]))),
      clips: vi.fn(async (_: string, specs: string[]) => specs.map((s) => Buffer.from(s))),
    } satisfies BookTools;
    const warnings: string[] = [];
    const run = vi.fn(agent);
    const check: AgentTask = async task => task.outFile === "looked.json"
      ? { parts: { p1: {}, p2: inventory } } : (run as AgentTask)(task);
    const open = async (skip: string[] = []) => {
      const books = new CourseBooks(tools, work, (s) => warnings.push(s));
      await books.find(sources, { fileOf: async () => file, pageCount: async (s) => (s.id === "book" ? 200 : s.id === "deck" ? 60 : 25), skip });
      return books;
    };
    const get = (books: CourseBooks, more = {}) => books.week({
      week: 1, label: "Week 1", concepts: [{ id: "C1", label: "Inequalities", missing: ["No proof"] }, { id: "C2", label: "Matrices" }], texts: week, agent: checked ? check : run as AgentTask,
      add: (data, mime) => `${mime}:${Buffer.from(data).toString()}`, ...more,
    });
    return { tools, warnings, run, open, get };
  }

  it("shows the picked lines, their answers and every page of the section under its concept", async () => {
    const t = await setup(async () => picked, true);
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

  it("reuses the reviewed solution with its own crop and keeps it out of printed-only lessons", async () => {
    const t = await setup(async () => picked, true);
    const exercises = ["19", "20"];
    const agent = vi.fn<AgentTask>(async task => {
      if (task.outFile === "book.json") return picked;
      if (task.outFile === "looked.json") return { parts: { p1: {}, p2: { ...inventory, exercises } } };
      if (task.outFile === "answers.json") return { parts: { p2: [{ id: "20", text: "The operands are both vectors, so the dot product exists." }] } };
      if (task.outFile === "review.json") return { parts: { p2: { exercises, accept: ["20"] } }, reject: [] };
      throw new Error("Unexpected task " + task.outFile);
    });
    const options = { derive: true, agent, add: () => "data:image/jpeg;base64,AA" };
    const first = (await t.get(await t.open(), options))!;
    const again = (await t.get(await t.open(), { ...options, cacheOnly: true }))!;
    expect(again.parts).toEqual(first.parts);
    expect(again.parts.get("C1")![1].practice).toMatchObject({ exercises, supplied: ["19"], derived: [{ id: "20" }] });
    const topic = { id: "C1", label: "Inequalities" };
    const page = referencePage({ course: "M", week: 1, concepts: [topic], tree: new Map([["C1", topic]]), units: new Map(), book: again });
    expect(page.html).toContain("Printed answers for 19");
    expect(page.html).toContain("AI solution for 20");
    expect(page.solutions).toEqual({});
    const faithful = (await t.get(await t.open(), { ...options, cacheOnly: true, derive: false }))!;
    expect(faithful.parts.get("C1")?.map(p => p.kind)).toEqual(["proof"]);
    expect(agent.mock.calls.map(([task]) => task.outFile)).toEqual(["book.json", "looked.json", "answers.json", "review.json"]);
  });

  it("shows the model every line with a letter or number in it, and says where answers are as the book does", async () => {
    const maths = ["x + y = 4", "0 = - 6", "1 0 - 2", "5", ".", "-"].map((t, i) => line(t, 0.1 + i * 0.05));
    const t = await setup(async () => picked, true);
    t.tools.lines.mockImplementation(async (_: string, wanted: number[]) => Object.fromEntries(wanted.map((p) => [p, { lines: p === 16 ? maths : linesOf(), drawings: [] }])));
    t.tools.text.mockResolvedValue(pages.map((x, i) => (i >= 185 ? `19. x = 3\nA${i - 184} Answers\n${x}` : x)));
    const files: Record<string, string>[] = [];
    t.run.mockImplementation((async (task: { files: Record<string, string> }) => { files.push(task.files); return picked; }) as never);
    const got = (await t.get(await t.open()))!;
    const given = JSON.parse(files[0]["book-sections.json"]) as { sections: { pages: { page: number; lines: string }[] }[] };
    expect(given.sections[0].pages.find((p) => p.page === 16)!.lines.split("\n")).toEqual(["0: x + y = 4", "1: 0 = - 6", "2: 1 0 - 2", "3: 5"]);
    expect(got.parts.get("C1")![1].answers!.where).toBe("Contemporary linear algebra, p. A7");
  });

  it("asks and draws nothing again when the week is rendered again", async () => {
    const t = await setup(async () => picked, true);
    await t.get(await t.open());
    for (const f of [t.tools.outline, t.tools.text, t.tools.lines, t.tools.clips]) f.mockClear();
    const again = (await t.get(await t.open(), { cacheOnly: true }))!;
    expect(t.run).toHaveBeenCalledTimes(1);
    for (const f of [t.tools.outline, t.tools.text, t.tools.lines, t.tools.clips]) expect(f).not.toHaveBeenCalled();
    expect(again.parts.get("C1")).toHaveLength(2);
  });

  it("keeps its parts for a revised lesson, and chooses them again for a rewrite only when told to", async () => {
    const t = await setup(async () => picked, true);
    await t.get(await t.open());
    // The lesson now says what it lacks in other words.
    const revised = { concepts: [{ id: "C1", label: "Inequalities", missing: ["No worked example"] }, { id: "C2", label: "Matrices" }] };
    expect((await t.get(await t.open(), { ...revised, parts: "keep" }))!.parts.get("C1")).toHaveLength(2);
    expect((await t.get(await t.open(), revised))!.parts.get("C1")).toHaveLength(2);
    expect(t.run).toHaveBeenCalledTimes(1);
    const one = { parts: picked.parts.slice(0, 1), pages: picked.pages };
    t.run.mockResolvedValueOnce(one);
    expect((await t.get(await t.open(), { ...revised, parts: "again", kept: keptWriting(["job"], "job") }))!.parts.get("C1")).toHaveLength(1);
    expect((await t.get(await t.open(), { ...revised, kept: keptWriting(["job"]) }))!.parts.get("C1")).toHaveLength(2);
    t.run.mockRejectedValueOnce(new Error("no model"));
    expect((await t.get(await t.open(), { ...revised, parts: "again" }))!.parts.get("C1")).toHaveLength(1);
    expect(t.run).toHaveBeenCalledTimes(3);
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

  it("asks about long sections side by side, reads the answers back in the book's order, and stops at a failure", async () => {
    // Three sections the week shares a theorem with, each too long to share a call.
    const long = [...pages];
    long[11] = "Theorem 1.1.1 resultant forces displacement velocity arrows";
    const texts = [...week, "Theorem 1.1.1 resultant forces displacement velocity arrows", "Theorem 1.3.1 parametric equations line parallel nonzero vector point"];
    const start = async (answer: (section: string) => Promise<unknown>) => {
      const t = await setup(async () => picked);
      t.tools.text.mockResolvedValue(long);
      t.tools.lines.mockImplementation(async (_: string, wanted: number[]) => Object.fromEntries(wanted.map((p) => [p, { lines: Array.from({ length: 180 }, (_, i) => line(`${p}.${i} ${"vectors and lines ".repeat(8)}`, 0.05 + i * 0.005)), drawings: [] }])));
      let now = 0, most = 0;
      const asked: string[] = [];
      t.run.mockImplementation((async (task: { files: Record<string, string> }) => {
        const { sections } = JSON.parse(task.files["book-sections.json"]) as { sections: { section: string; pages: { page: number }[] }[] };
        const id = sections.map((s) => s.section).join();
        asked.push(id);
        most = Math.max(most, ++now);
        try { return await answer(id); } finally { now--; }
      }) as never);
      return { ...t, asked, most: () => most };
    };
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const part = (page: number) => ({ parts: [{ concept: "C1", kind: "example", title: `Page ${page}`, from: [{ page, a: 1, b: 2 }] }], pages: { C1: [page] } });
    // The first section answers last, and pages 14 and 20 are offered by two sections each.
    const answer = async (id: string) => { await wait(id === "1.1" ? 40 : 5); return part(id === "1.1" ? 14 : id === "1.2" ? 14 : 21); };
    const pair = await start(answer), alone = await start(answer);
    const both = (await pair.get(await pair.open(), { texts, writers: 2 }))!, one = (await alone.get(await alone.open(), { texts }))!;
    expect(pair.asked).toEqual(["1.1", "1.2", "1.3"]);
    expect([pair.most(), alone.most()]).toEqual([2, 1]);
    expect([...both.parts]).toEqual([...one.parts]);
    expect(both.parts.get("C1")!.map((p) => [p.title, p.cite])).toEqual([["Page 14", expect.stringContaining("§1.1")], ["Page 21", expect.stringContaining("§1.3")]]);

    const failing = await start(async (id) => { await wait(id === "1.1" ? 5 : 30); if (id === "1.1") throw new Error("no model"); return part(15); });
    const got = (await failing.get(await failing.open(), { texts, writers: 2 }))!;
    expect(got.parts.size).toBe(0);
    expect(failing.warnings.join()).toContain("without choosing from them (no model)");
    // The one under way was waited for and kept; no other was started.
    expect(failing.asked).toEqual(["1.1", "1.2"]);
    failing.run.mockResolvedValue({ parts: [], pages: {} });
    failing.run.mockClear();
    await failing.get(await failing.open(), { texts, writers: 2 });
    expect(failing.run).toHaveBeenCalledTimes(2);
  });

  it("takes your word for what is a textbook, however short, and for what isn't", async () => {
    const t = await setup(async () => ({ parts: [], pages: { C1: [1, 2] } }));
    const file = join(await mkdtemp(join(tmpdir(), "padsync-books-")), "a.pdf");
    await writeFile(file, Buffer.alloc(1_000));
    t.tools.outline.mockResolvedValue({ pages: 12, wide: true, toc: [] });
    t.tools.text.mockResolvedValue(Array.from({ length: 12 }, (_, i) => (i < 8 ? pages[14] : "Nothing about it.")));
    const find = async (book?: boolean) => {
      const books = new CourseBooks(t.tools, await mkdtemp(join(tmpdir(), "padsync-books-")), () => {});
      const notes = { ...sources.find((s) => s.id === "book")!, id: "notes", path: "Tutorial 1 notes.pdf", ...(book === undefined ? {} : { book }) };
      await books.find([...sources.filter((s) => s.id !== "book"), notes], { fileOf: async () => file, pageCount: async () => 12 });
      return books;
    };
    expect((await find()).ids()).toEqual([]);
    const books = await find(true);
    expect(books.ids()).toEqual(["notes"]);
    // Without sections of its own, it is matched a few pages at a time.
    expect((await t.get(books))!.used[0].sections).toEqual(["PDF pages 1–8"]);
    const not = new CourseBooks(t.tools, await mkdtemp(join(tmpdir(), "padsync-books-")), () => {});
    t.tools.outline.mockResolvedValue(outline);
    await not.find(sources.map((s) => (s.id === "book" ? { ...s, book: false } : s)), { fileOf: async () => file, pageCount: async () => 200 });
    expect(not.has("book")).toBe(false);
  });

  it("distinguishes pending textbook checks from saved ones without cutting or asking a model", async () => {
    const t = await setup(async () => picked);
    await t.get(await t.open());
    Object.assign(t.tools, { sheets: async (p: unknown[]) => p.map(() => Buffer.from("s")), ruled: async () => [] });
    const estimate = { missing: [], checked: 0, unchecked: 0, pick: false, unknown: false };
    const clips = t.tools.clips.mock.calls.length;
    await t.get(await t.open(), { estimate, cacheOnly: true });
    expect(estimate).toMatchObject({ checked: 0, unchecked: 2, pick: false });
    expect(t.run).toHaveBeenCalledTimes(1);
    expect(t.tools.clips.mock.calls).toHaveLength(clips);
    t.run.mockImplementation((async () => ({ parts: { p1: {}, p2: inventory } })) as never);
    await t.get(await t.open());
    const after = { ...estimate, unchecked: 0 };
    await t.get(await t.open(), { estimate: after, cacheOnly: true });
    expect(after).toMatchObject({ checked: 2, unchecked: 0, pick: false });
    expect(t.run).toHaveBeenCalledTimes(2);
  });

  it("shows the cuttings as they were left by the look-over, asks once, and says what it left out", async () => {
    let bad = true;
    const t = await setup(async () => picked);
    const looks: string[] = [];
    Object.assign(t.tools, { sheets: async (p: unknown[]) => p.map(() => Buffer.from("s")), ruled: async (_: string, p: unknown[]) => p.map(() => Buffer.from("r")) });
    t.run.mockImplementation((async (task: { outFile: string }) => {
      if (task.outFile === "book.json") return picked;
      looks.push(task.outFile);
      if (task.outFile === "recut.json") return { parts: {}, reject: [{ key: "p1", why: "the proof isn't here" }] };
      return { parts: { p1: bad ? { problems: [{ picture: "1", kind: "cut", what: "half a proof" }] } : {}, p2: { ...inventory, beyond: true } }, reject: [] };
    }) as never);
    const got = (await t.get(await t.open()))!;
    expect(got.parts.get("C1")!.map((p) => [p.title, p.beyond])).toEqual([["Angles", true]]);
    expect(got.parts.get("C1")![0].images[0]).toMatch(/^image\/webp/);
    expect(t.warnings).toEqual([expect.stringMatching(/^Week 1 · C1 · source note · “Proof of Cauchy–Schwarz” from the textbook \(p\. 6\) is only under Book pages: the proof isn't here$/)]);
    expect(looks).toEqual(["looked.json", "recut.json"]);
    bad = false;
    await t.get(await t.open(), { cacheOnly: true });
    expect(looks).toHaveLength(2);
    // No model for it: the proof can stay, but practice needs verified coverage.
    const none = await setup(async () => picked);
    Object.assign(none.tools, { sheets: async () => { throw new Error("no pictures"); }, ruled: async () => [] });
    expect((await none.get(await none.open()))!.parts.get("C1")?.map(p => p.kind)).toEqual(["proof"]);
    expect(none.warnings.join()).toContain("weren't looked over (no pictures)");
  });

  it("folds practice on something the lesson doesn't teach, and names it as extra", () => {
    const part = (id: string, more = {}) => ({ id, kind: "practice" as const, title: id, cite: "Anton, p. 75", where: "p. 75", page: 87, sourceId: "book", images: ["data:image/jpeg;base64,AA"],
      answers: { where: "A10", images: ["data:image/jpeg;base64,AQ"] },
      practice: {exercises:["19"], supplied:["19"], derived:[]}, ...more });
    const concepts = [{ id: "C1", label: "Row reduction" }];
    const { html } = referencePage({ week: 1, course: "LinAlg", doc: "linalg/w01/reference", concepts, tree: new Map(concepts.map((c) => [c.id, c])), units: new Map(),
      book: { parts: new Map([["C1", [part("Systems"), part("Traffic", { beyond: true })]]]), pages: new Map(), rest: [] } });
    expect(html).toContain("<summary>Beyond your slides · Practice · Traffic (p. 75)</summary>");
    expect(html).not.toMatch(/<summary>[^<]*Systems/);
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

it("keeps explicit section headings alongside strong theorem matches", () => {
  const week = [pages[14], "1.3 Vector Equations of\nLines and Planes", "1.1 Unrelated heading"];
  expect(matchSections(book,week,[]).map(m=>m.section.id)).toEqual(["1.2","1.3"]);
});

it("does not file a chapter with an unrelated subject just for shared background vocabulary", () => {
  const text = "A population sample has a mean and variance. Random sample variance.";
  const matches = matchSections({pages:[text,text], sections:[
    {id:"1",title:"Sample variance",from:1,to:1}, {id:"2",title:"Bayesian priors",from:2,to:2},
  ]}, [text], ["Sample variance"]);
  expect(matches.map(m=>m.section.id)).toEqual(["1"]);
});
