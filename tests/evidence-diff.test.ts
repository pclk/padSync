import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { changedPassages } from "../bridge/evidence";
import { db } from "@/lib/db";
import { applyCourseRefresh, planCourseRefresh } from "@/lib/course-refresh";
import { courseNotes, setFlagStatus, substantive, traceChangedEvidence, wordDiff, type Note } from "@/lib/evidence-diff";
import type { PipelineResult } from "@/lib/pipeline";
import { createFolder, createNotebook, liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SectionEntity, TextBoxData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// FT-030: a theorem's hypothesis changes in a revised handout; the claim in your note resting on
// it is flagged with both versions, and your wording is kept until you change it.

const V1 = "Theorem 4.2. If R is an equivalence relation on a set A, then the equivalence classes of R partition A.";
const V2 = "Theorem 4.2. If R is an equivalence relation on a finite set A, then the equivalence classes of R partition A.";
const unit = (id: string, quote: string, page = 3) => ({ id, kind: "passage", concepts: ["C5.3"], quote, page, title: "Theorem 4.2" });
const NOTE = "My summary. The equivalence classes of any equivalence relation partition the set A, so every element is in exactly one class. Remember the picture.";

describe("changed passages", () => {
  it("keeps changed word boundaries in prose", () => {
    const before = unit("before", "The given system is not able to support this.");
    const after = unit("after", "The given system is notable to support this.");
    expect(changedPassages({ id: "source", name: "Handout" }, [before], [after])).toHaveLength(1);
  });

  it("pairs a reworded passage with its successor, and skips unchanged and spacing-only ones", () => {
    const before = [unit("u1", V1), unit("u2", "A partition is a set of disjoint non-empty subsets."), unit("u3", "Spacing  only ,here."), unit("u4", "booleancontains(Point[]arr, Pointpt)")];
    const after = [unit("v1", V2, 4), unit("v2", "A partition is a set of disjoint non-empty subsets."), unit("v3", "Spacing only, here."), unit("v4", "boolean contains(Point[] arr, Point pt)")];
    const out = changedPassages({ id: "src-notes", name: "Handout 4.pdf" }, before, after);
    expect(out).toEqual([{ sourceId: "src-notes", concept: "C5.3", oldQuote: V1, newQuote: V2, oldCite: "Handout 4.pdf, p. 3 (Theorem 4.2)", newCite: "Handout 4.pdf, p. 4 (Theorem 4.2)" }]);
    expect(substantive({ ...out[0], newQuote: V1.toUpperCase() })).toBe(false);
  });

  it("traces the change to the sentence of the note that rests on it, only on that concept or source", () => {
    const change = changedPassages({ id: "src-notes", name: "Handout 4.pdf" }, [unit("u1", V1)], [unit("v1", V2)]);
    const notes: Note[] = [
      { kind: "textbox", id: "t1", text: NOTE, sectionId: "s3", concepts: ["C5.3"], sourceIds: [] },
      { kind: "textbox", id: "t2", text: NOTE, sectionId: "s9", concepts: ["C9.1"], sourceIds: [] },
      { kind: "study", id: "st", text: "Classes are where elements live.", concepts: ["C5.3"], sourceIds: [] },
    ];
    const flags = traceChangedEvidence(change, notes, 1000);
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({
      targetKind: "textbox", targetId: "t1", sectionId: "s3", status: "open",
      affectedClaim: "The equivalence classes of any equivalence relation partition the set A, so every element is in exactly one class.",
      oldPassage: V1, newPassage: V2, summary: "now also: finite",
    });
  });

  it("diffs word by word for the side-by-side view", () => {
    const d = wordDiff("on a set A", "on a finite set A");
    expect(d.filter((x) => x.op === "added").map((x) => x.text.trim()).filter(Boolean)).toEqual(["finite"]);
    expect(d.filter((x) => x.op === "removed")).toEqual([]);
  });
});

describe("through a course refresh", () => {
  beforeEach(async () => { await db.entities.clear(); await db.events.clear(); });

  it("flags the note in the preview, records it on apply, never changes the note, and marks it reviewed", async () => {
    const course = await createFolder("CS1231S");
    const f = (await db.entities.get(course)) as FolderEntity;
    await putEntities([{ ...f, data: { ...f.data, course: { code: "CS1231S", concepts: [{ id: "C5.3", label: "Equivalence classes" }] } } }]);
    const nb = await createNotebook("Week 5", [{ blocks: [], template: "dots", minHeight: 900, title: "C5.3", html: { body: "<p>Classes</p>", css: "", concept: "C5.3" } }], undefined, undefined, undefined, course);
    const [section] = (await liveSections(nb)) as SectionEntity[];
    const [box] = await putEntities([newEntity<"textbox", TextBoxData>("textbox", nb, section.id, { x: 900, y: 100, w: 300, text: NOTE, fontSize: 16, color: "#000" })]);
    expect((await courseNotes(course)).map((n) => n.id)).toEqual([box.id]);

    const r: PipelineResult = { version: 1, step: "process", course: "CS1231S", processed: [], failed: [], skipped: [], pages: [], deferredWeeks: [], touched: [], warnings: [],
      changedPassages: changedPassages({ id: "src-notes", name: "Handout 4.pdf" }, [unit("u1", V1)], [unit("v1", V2)]) };
    const plan = await planCourseRefresh(course, "job-e", r);
    expect(plan.evidence.map((e) => e.targetId)).toEqual([box.id]);
    expect(plan.touchesExisting).toBe(true);
    expect(((await db.entities.get(course)) as FolderEntity).data.course?.evidence).toBeUndefined(); // previewing writes nothing

    await applyCourseRefresh(plan, r);
    const flags = ((await db.entities.get(course)) as FolderEntity).data.course!.evidence!;
    expect(flags).toHaveLength(1);
    expect(flags[0]).toMatchObject({ sectionId: section.id, oldPassage: V1, newPassage: V2, status: "open" });
    // The note, byte for byte as written.
    expect(((await db.entities.get(box.id))?.data as TextBoxData).text).toBe(NOTE);

    await setFlagStatus(course, flags[0].id, "reviewed");
    expect(((await db.entities.get(course)) as FolderEntity).data.course!.evidence![0].status).toBe("reviewed");
    expect(((await db.entities.get(box.id))?.data as TextBoxData).text).toBe(NOTE);
  });
});
