import { describe, expect, it } from "vitest";
import { describeEstimate, estimateRun } from "@/lib/pipeline-estimate";
import type { CourseConcept, SourceEntity } from "@/lib/types";

// What a Process run will take, before it starts (src/lib/pipeline-estimate.ts).

const src = (path: string, size: number, cls = "lecture"): SourceEntity => ({
  id: path, kind: "source", notebookId: "c", parentId: "", hlc: "1", deleted: 0, dirty: 0,
  data: { name: path.split("/").pop()!, path, class: cls, origin: "folder", fingerprint: "f", size, modifiedAt: 0, state: "new", addedAt: 0, seenAt: 0 },
} as SourceEntity);
const concepts: CourseConcept[] = [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence", parent: "C5", week: 5 }, { id: "C6", label: "Functions", week: 6 }];

describe("estimateRun", () => {
  it("ranges from no maths pages to every page read as maths, and writes the weeks after", () => {
    // Lecture 6 of CS1231S: 3.8 MB, 103 pages.
    const e = estimateRun([src("Week 6/Lecture06_Relations_full.pdf", 3_837_383)], concepts);
    expect(e.calls[0]).toBeLessThan(e.calls[1]);
    expect(e.calls[1]).toBeGreaterThan(30);
    expect(e.weeks).toBe(1);
    expect(describeEstimate(e)).toMatch(/^About \d+–\d+ AI calls, \d+–\d+ min$/);
  });

  it("reads only part of a book, and a recording by the hour", () => {
    const book = estimateRun([src("Textbooks/Hammack.pdf", 300 * 35_000, "reading")], concepts);
    const notes = estimateRun([src("Week 5/notes.pdf", 300 * 35_000, "reading")], concepts);
    expect(book.calls[1]).toBeLessThan(notes.calls[1]);
    const video = estimateRun([src("Week 5/lecture.mp4", 600_000_000, "video")], concepts);
    expect(video.calls[0]).toBe(video.calls[1]);
    expect(describeEstimate(video)).toMatch(/^About \d+ AI calls, ~\d+ min$/);
  });
});
