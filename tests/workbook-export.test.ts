// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { saveStudy } from "@/lib/study";
import { newEntity, putEntities } from "@/lib/store";
import { MIN_WRITING_PX, paginateWorkbook, selectWorkbookQuestions, workbookSheets, DEFAULT_WORKBOOK, exportWorkbook } from "@/lib/workbook-export";
import type { FolderEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// A printable self-test workbook (FT-038): weak areas first, no earlier ink or solutions on the
// question pages, the answer key after them under the same numbers, A4/Letter pages.

const problem = (id: string, concept: string, order: number, extra = {}) => newEntity("section", "sheet", "", { order, kind: "problem", title: `Problem ${id}`, tags: [concept], blocks: [{ type: "markdown", text: `Question ${id}: integrate it.` }, { type: "space", size: "l" }], solution: `SOLUTION-${id}`, template: "plain", createdAt: 0, ...extra }, id);

beforeEach(async () => {
  await db.entities.clear();
  await putEntities([
    newEntity("folder", "C", "", { name: "MA1521", createdAt: 0, course: { code: "MA1521" } }, "C"),
    newEntity("notebook", "sheet", "", { title: "Tutorial", createdAt: 0, folderId: "C" }, "sheet"),
    problem("p1", "C1.1", 0), problem("p2", "C3.1", 1), problem("p3", "C2.1", 2),
    newEntity("section", "sheet", "", { order: 3, kind: "problem", title: "HTML one", tags: ["C3.1"], blocks: [], template: "plain", createdAt: 0, solution: "x", html: { body: '<p>Find the limit.</p><details class="solution"><summary>Solution</summary>HTML-SECRET</details>', css: "" } }, "p4"),
    newEntity("stroke", "sheet", "p1", { tool: "pen", color: "#111", size: 2, pts: [1, 1, 0.5, 1, 0, 0], t0: 0, input: "pen", device: "d" }, "ink-on-p1"),
  ]);
  await saveStudy("C", "C3.1", (d) => ({ ...d, gaps: [{ id: "g", text: "limits of integration", at: 1 }] }));
});

describe("the workbook", () => {
  it("puts weak areas first, with no solution or earlier ink on the question pages", async () => {
    const { questions, weakFound } = await selectWorkbookQuestions("C", { maxQuestions: 10 });
    expect(weakFound).toBe(true);
    expect(questions.slice(0, 2).map((q) => q.conceptId)).toEqual(["C3.1", "C3.1"]);
    expect(questions.map((q) => q.number)).toEqual([1, 2, 3, 4]);
    const pages = paginateWorkbook(questions, "a4");
    const sheets = workbookSheets("Self-test", pages, DEFAULT_WORKBOOK);
    const questionHtml = sheets.slice(0, pages.questionPages.length).join("");
    for (const s of ["SOLUTION-", "HTML-SECRET", "ink-on-p1"]) expect(questionHtml).not.toContain(s);
    expect(questionHtml).toContain("Find the limit.");
    expect(questions.find((q) => q.title === "HTML one")!.solutionMd).toContain("HTML-SECRET");
    for (const q of questions) expect(q.writingSpacePx).toBeGreaterThanOrEqual(MIN_WRITING_PX);
    // The key: after every question page, the same numbers.
    const keyHtml = sheets.slice(pages.questionPages.length).join("");
    expect(keyHtml).toMatch(/^<h1>Answer key<\/h1>/);
    expect([...keyHtml.matchAll(/data-a="(\d+)"/g)].map((m) => Number(m[1]))).toEqual([...questionHtml.matchAll(/data-q="(\d+)"/g)].map((m) => Number(m[1])));
  });

  it("is a PDF of question pages then answer pages, at A4 or Letter size", async () => {
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
    const capture = vi.fn(async (_el: HTMLElement, paper: "a4" | "letter") => ({ jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), w: 10, h: 14, cssW: paper === "a4" ? 595.28 / 0.75 : 612 / 0.75, cssH: paper === "a4" ? 841.89 / 0.75 : 792 / 0.75 }));
    for (const paper of ["a4", "letter"] as const) {
      const course = (await db.entities.get("C")) as FolderEntity;
      const r = await exportWorkbook(course, { ...DEFAULT_WORKBOOK, paper }, capture);
      const text = new TextDecoder("latin1").decode(new Uint8Array(await r.pdf.arrayBuffer()));
      expect(text.startsWith("%PDF-1.4")).toBe(true);
      expect(Number(/\/Count (\d+)/.exec(text)![1])).toBe(r.pages.questionPages.length + r.pages.answerPages.length);
      expect(text).toContain(paper === "a4" ? "/MediaBox [0 0 595.28 841.89]" : "/MediaBox [0 0 612.00 792.00]");
    }
    vi.unstubAllGlobals();
  });

  it("says each page as it's drawn, and stops between pages when cancelled (performance plan 2.4)", async () => {
    vi.stubGlobal("requestAnimationFrame", (f: () => void) => setTimeout(f, 0));
    const ctl = new AbortController();
    const seen: string[] = [];
    const capture = vi.fn(async () => ({ jpeg: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), w: 10, h: 14, cssW: 100, cssH: 140 }));
    const course = (await db.entities.get("C")) as FolderEntity;
    const done = await exportWorkbook(course, DEFAULT_WORKBOOK, capture, { onProgress: (d, n) => seen.push(`${d}/${n}`) });
    const total = done.pages.questionPages.length + done.pages.answerPages.length;
    expect(seen.at(-1)).toBe(`${total}/${total}`);
    expect(total).toBeGreaterThan(1);
    capture.mockClear();
    await expect(exportWorkbook(course, DEFAULT_WORKBOOK, capture, { signal: ctl.signal, onProgress: () => ctl.abort() })).rejects.toThrow();
    expect(capture).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
