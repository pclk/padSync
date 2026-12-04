// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderReference, type PageUnit } from "../bridge/pages";
import { db } from "@/lib/db";
import { applyPage, type PipelineResult } from "@/lib/pipeline";
import { applyCourseRefresh, planCourseRefresh, StalePlan } from "@/lib/course-refresh";
import { courseNotebooks } from "@/lib/sources";
import { createFolder, liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SectionEntity, StrokeData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));


const TREE = [
  { id: "C5", label: "Relations", week: 5 },
  { id: "C5.1", label: "Equivalence relations", parent: "C5" },
  { id: "C5.2", label: "Partitions", parent: "C5" },
  { id: "C5.3", label: "Equivalence classes", parent: "C5" },
];
const tree = new Map(TREE.map((c) => [c.id, c]));

const unit = (concept: string, quote: string, sourceId = "src-notes", over: Partial<PageUnit> = {}): PageUnit => ({
  id: `u-${quote.length}`, kind: "passage", concepts: [concept], quote, sourceId, sourceName: "notes.pdf", sourcePath: "notes.pdf", sourceClass: "readable", page: 2, ...over,
});

function page(concepts: string[], units: PageUnit[], review = false): PipelineResult["pages"][number] {
  const byConcept = new Map<string, PageUnit[]>();
  for (const u of units) byConcept.set(u.concepts[0], [...(byConcept.get(u.concepts[0]) ?? []), u]);
  const r = renderReference({ course: "CS1231S", week: 5, concepts: concepts.map((id) => tree.get(id)!), tree, units: byConcept, doc: "cs1231s/w05/reference", review });
  return { doc: "cs1231s/w05/reference", week: 5, kind: "reference", title: "CS1231S · Week 5 Reference", html: r.html, solutions: r.solutions };
}

const result = (over: Partial<PipelineResult> = {}): PipelineResult => ({ version: 1, step: "process", course: "CS1231S", processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [], ...over });

let course: string;

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  course = await createFolder("CS1231S");
  const f = (await db.entities.get(course)) as FolderEntity;
  await putEntities([{ ...f, data: { ...f.data, course: { code: "CS1231S", concepts: TREE.slice(0, 3) } } }]);
});

const ink = (nb: string, section: string) =>
  putEntities([newEntity<"stroke", StrokeData>("stroke", nb, section, { tool: "pen", color: "#000", size: 2, pts: [0, 0, 0.5, 0, 0, 0], t0: 0, input: "pen", device: "x" })]);


// FT-022: a refresh shown before it changes an annotated course. Cancel (planning alone) writes
// nothing; Apply writes exactly what the preview listed.

const snapshot = async () => JSON.stringify((await db.entities.toArray()).map((e) => [e.id, e.hlc, e.dirty, e.deleted, JSON.stringify(e.data)]).sort());

describe("previewing a course refresh", () => {
  it("lists changed pages, where their ink goes and the cards resting on them, writes nothing to preview, and applies exactly that", async () => {
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "First version."), unit("C5.2", "Partitions v1.")]));
    const [nb] = await courseNotebooks(course);
    const [s1, s2] = await liveSections(nb.id);
    await ink(nb.id, s1.id);
    await ink(nb.id, s2.id);
    await putEntities([
      newEntity("card", nb.id, s1.id, { type: "basic", front: "What is an equivalence relation?", back: "R, S, T", concept: "C5.1" } as never, "card-c51"),
      newEntity("card", nb.id, s2.id, { type: "basic", front: "What is a partition?", back: "…", concept: "C5.2" } as never, "card-c52"),
    ]);
    // The Mac's new run: C5.1 rewritten, C5.2 gone from the page (it has ink: to the orphan tray), C5.3 new.
    const r = result({ pages: [page(["C5.1", "C5.3"], [unit("C5.1", "Second version."), unit("C5.3", "Classes.")])], warnings: ["2 folders couldn't be read: files there were kept"] });

    const before = await snapshot();
    const events = await db.events.count();
    const plan = await planCourseRefresh(course, "job-1", r);
    expect(await snapshot()).toBe(before); // previewing (and cancelling) writes nothing
    expect(await db.events.count()).toBe(events);

    const actions = plan.pages[0].sections.map((s) => [s.concept, s.action]).sort();
    expect(actions).toEqual([["C5.1", "update"], ["C5.2", "orphan"], ["C5.3", "add"]]);
    expect(plan.annotations.map((a) => [a.sectionId, a.destination]).sort()).toEqual([[s1.id, "stays"], [s2.id, "orphan-tray"]].sort());
    expect(plan.cards.map((c) => c.id).sort()).toEqual(["card-c51", "card-c52"]);
    expect(plan.scanWarnings).toEqual(["2 folders couldn't be read: files there were kept"]);
    expect(plan.touchesExisting).toBe(true);

    const summary = await applyCourseRefresh(plan, r);
    expect(summary.alreadyApplied).toBe(false);
    const after = await liveSections(nb.id);
    expect(after.map((s) => s.data.html?.concept)).toEqual(["C5.1", "C5.3"]);
    expect(after[0].id).toBe(s1.id); // updated in place: its ink stays
    expect(((await db.entities.get(s2.id)) as SectionEntity).data.orphaned).toBeTruthy();
    expect((await db.entities.where("[parentId+kind]").equals([s1.id, "stroke"]).count())).toBe(1);
    expect((await db.entities.where("[parentId+kind]").equals([s2.id, "stroke"]).count())).toBe(1);
    // The cards stay, for review: nothing deletes them.
    expect((await db.entities.get("card-c51"))?.deleted).toBe(0);
    // Applying again does nothing.
    expect((await applyCourseRefresh(plan, r)).alreadyApplied).toBe(true);
  });

  it("refuses to apply a preview the course has moved on from, handing back the new plan", async () => {
    await applyPage(course, page(["C5.1"], [unit("C5.1", "First.")]));
    const r = result({ pages: [page(["C5.1", "C5.2"], [unit("C5.1", "First."), unit("C5.2", "New.")])] });
    const shown = await planCourseRefresh(course, "job-2", r);
    // Meanwhile another device's run added C5.2 already.
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "First."), unit("C5.2", "Other.")]));
    await expect(applyCourseRefresh(shown, r)).rejects.toBeInstanceOf(StalePlan);
  });

  it("says when nothing existing changes", async () => {
    await applyPage(course, page(["C5.1"], [unit("C5.1", "Same.")]));
    const plan = await planCourseRefresh(course, "job-3", result({ pages: [page(["C5.1"], [unit("C5.1", "Same.")])] }));
    expect(plan.touchesExisting).toBe(false);
    expect(plan.annotations).toEqual([]);
    expect(plan.cards).toEqual([]);
  });
});
