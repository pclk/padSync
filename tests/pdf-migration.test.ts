// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { pdfSections } from "@/lib/pdf-meta";
import { applyPdfRevision, keepStagedSection, matchPdfPages, placeStagedAnnotations, planPdfRevision, stagedSections } from "@/lib/pdf-migration";
import { createNotebook, liveSections, newEntity, putEntities } from "@/lib/store";
import type { SectionEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// A revised PDF for an annotated notebook (FT-034): two slides inserted at the front and one
// rewritten. Unchanged pages keep their ink (the same stroke rows, on the shifted pages); the
// rewritten page's ink waits to be placed; placing it moves exactly those rows.

const slide = (n: number, extra = "") => ({ width: 960, height: 540, text: `Lecture 5 slide ${n}. ${extra}` });
const OLD = [
  slide(1, "Relations on a set A are subsets of A times A."),
  slide(2, "A relation is reflexive when every element relates to itself, for all x in A, xRx holds."),
  slide(3, "Symmetric relations: whenever xRy then yRx, for all elements x and y of the set."),
  slide(4, "Transitive relations: if xRy and yRz then xRz, for all x y z in the set A."),
  slide(5, "Equivalence relations are reflexive, symmetric and transitive at the same time."),
];
const NEW = [
  { width: 960, height: 540, text: "Housekeeping: the midterm is in week 7, bring a calculator and your student card." },
  { width: 960, height: 540, text: "Recap of last week: functions, injections, surjections and bijections between sets." },
  OLD[0],
  OLD[1],
  { width: 960, height: 540, text: "Antisymmetric relations: xRy and yRx together force x equals y, unlike symmetry." }, // old 3, rewritten
  OLD[3],
  OLD[4],
];

let nb: string;
const ink = (id: string, section: string) => newEntity("stroke", nb, section, { tool: "pen", color: "#111", size: 2, pts: [10, 10, 0.5, 1, 0, 0, 40, 30, 0.5, 1, 0, 8], t0: 0, input: "pen", device: "d" }, id);

beforeEach(async () => {
  await db.entities.clear();
  nb = await createNotebook("Lecture 5", pdfSections("doc-v1", "L05.pdf", OLD));
  const s = await liveSections(nb);
  await putEntities([ink("on2a", s[1].id), ink("on2b", s[1].id), ink("on3", s[2].id), ink("on4", s[3].id)]);
});

describe("matching pages", () => {
  it("keeps order, matches unchanged pages through an insertion, and won't guess a rewrite", () => {
    const m = matchPdfPages(OLD, NEW);
    expect(m.map((x) => [x.oldPage, x.status, x.newPage])).toEqual([[1, "matched", 3], [2, "matched", 4], [3, "ambiguous", undefined], [4, "matched", 6], [5, "matched", 7]]);
    // The rewritten slide is offered as where its ink probably goes, not attached to it.
    expect(m[2].candidates[0]).toBe(5);
    // Image-only pages (no text) are never matched by guess.
    expect(matchPdfPages([{ text: "" }], [{ text: "" }])[0].status).toBe("unmatched");
    // A near copy is unsure, with the likely page offered.
    const near = matchPdfPages([{ text: "Transitive relations: if xRy and yRz then xRz for all x y z in A" }], [{ text: "Transitive relations: if xRy and yRz then xRz holds for every x, y and z in the set A always" }]);
    expect(near[0]).toMatchObject({ status: "ambiguous", candidates: [1] });
  });
});

describe("replacing the PDF", () => {
  it("keeps unchanged pages' ink on their new pages, stages the rewritten page's, and places it", async () => {
    const before = await liveSections(nb);
    const plan = await planPdfRevision(nb, "doc-v2", "L05 v2.pdf", NEW);
    expect(plan.added).toEqual([1, 2, 5]);
    // Planning wrote nothing.
    expect((await liveSections(nb)).map((s) => s.data.pdf!.documentId)).toEqual(Array(5).fill("doc-v1"));
    await applyPdfRevision(plan);

    const after = await liveSections(nb);
    expect(after.map((s) => [s.data.pdf!.documentId, s.data.pdf!.page])).toEqual(NEW.map((_, i) => ["doc-v2", i + 1]));
    // Old pages 2 and 4 are the same sections, now on new pages 4 and 6, with exactly their strokes.
    expect(after[3].id).toBe(before[1].id);
    expect(after[5].id).toBe(before[3].id);
    const strokesOn = async (id: string) => (await db.entities.where("[parentId+kind+deleted]").equals([id, "stroke", 0]).toArray()).map((r) => r.id).sort();
    expect(await strokesOn(after[3].id)).toEqual(["on2a", "on2b"]);
    expect(await strokesOn(after[5].id)).toEqual(["on4"]);
    // Old page 3 (rewritten) isn't on the new page 5: its section waits with its ink, out of the notebook.
    expect(await strokesOn(after[4].id)).toEqual([]);
    const staged = await stagedSections(nb);
    expect(staged.map((s) => [s.id, s.data.migrationPending!.fromPage])).toEqual([[before[2].id, 3]]);
    expect(await strokesOn(before[2].id)).toEqual(["on3"]);
    // Page 1 had nothing on it and matched: kept. Nothing was deleted with ink on it.
    expect((await db.entities.where("kind").equals("stroke").toArray()).every((r) => !r.deleted)).toBe(true);

    // Replanning against the same revision changes nothing.
    expect((await planPdfRevision(nb, "doc-v2", "L05 v2.pdf", NEW)).writes.filter((w) => (w as SectionEntity).data?.pdf?.documentId !== "doc-v2" || w.deleted)).toEqual([]);

    // Placing the staged ink on new page 5 moves exactly its strokes there, and the staged section goes.
    expect(await placeStagedAnnotations(before[2].id, after[4].id)).toBe(1);
    expect(await strokesOn(after[4].id)).toEqual(["on3"]);
    expect(await stagedSections(nb)).toEqual([]);
    expect((await db.entities.get(before[2].id))!.deleted).toBe(1);
  });

  it("can keep a staged page as a page of its own instead", async () => {
    const before = await liveSections(nb);
    await applyPdfRevision(await planPdfRevision(nb, "doc-v2", "L05 v2.pdf", NEW));
    await keepStagedSection(before[2].id);
    expect((await liveSections(nb)).some((s) => s.id === before[2].id && s.data.pdf!.documentId === "doc-v1")).toBe(true);
    expect(await stagedSections(nb)).toEqual([]);
  });
});
