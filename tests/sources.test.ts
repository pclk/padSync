// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { studyTitle, weeklyPage } from "@/lib/weekly-pages";
import { courseNotebooks, courseSources, deleteWeeklyPage, orphans, reconcile, removeSource, restoreOrphan, saveScan, sourceTrace, summary, traceSummary, type ScanReport } from "@/lib/sources";
import { createFolder, createNotebook, liveSections, newEntity, putEntities } from "@/lib/store";
import type { NotebookData, SectionEntity, SourceEntity, StrokeData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// Sources (src/lib/sources.ts): what a scan from the Mac changes, where a source was used, and
// removing one without losing ink.

const file = (path: string, sha: string, cls: ScanReport["files"][number]["class"] = "readable") => ({ path, size: 10, mtime: 1, sha256: sha, class: cls });
const scan = (files: ScanReport["files"], found = true): ScanReport => ({ version: 1, course: "CS1231S", folder: "/Users/me/padSync/Courses/CS1231S", found, files, skipped: [], scannedAt: 1 });

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
});

describe("weekly notebooks", () => {
  it("finds a padded week and only translates the generated Reference title", () => {
    const doc = "linalg/w01/reference";
    expect(weeklyPage(doc)).toEqual({ week: 1, kind: "reference", label: "Lesson" });
    expect(weeklyPage("linalg/w1/reference")).toEqual(weeklyPage(doc));
    expect(weeklyPage("linalg/w10/overview")?.week).toBe(10);
    expect(studyTitle({ doc, title: "LinAlg · Week 1 Reference · Vectors" })).toBe("LinAlg · Week 1 Lesson · Vectors");
    expect(studyTitle({ doc, title: "My Reference" })).toBe("My Reference");
    expect(weeklyPage("linalg/w01/custom-notes")).toBeUndefined();
  });

  it("deletes only the chosen published copy and leaves its sections recoverable", async () => {
    const course = await createFolder("LinAlg");
    await saveScan(course, scan([file("lecture.pdf", "a")]));
    const page = (doc: string) => newEntity<"notebook", NotebookData>("notebook", doc, "",
      { title: doc, doc, folderId: course, createdAt: 1 }, doc);
    const [lesson, overview, custom] = await putEntities(["linalg/w01/reference", "linalg/w01/overview", "linalg/w01/custom-notes"].map(page));
    const [section] = await putEntities([newEntity("section", lesson.id, "", { order: 1, blocks: [], createdAt: 1 })]);
    await expect(deleteWeeklyPage("another-course", lesson)).rejects.toThrow("changed");
    await expect(deleteWeeklyPage(course, custom)).rejects.toThrow("changed");
    await deleteWeeklyPage(course, lesson);
    expect((await courseNotebooks(course)).map(nb => nb.id).sort()).toEqual([overview.id, custom.id].sort());
    expect(await db.entities.get(lesson.id)).toMatchObject({ deleted: 1, dirty: 1 });
    expect(await db.entities.get(section.id)).toEqual(section);
    expect(await courseSources(course)).toHaveLength(1);
    await expect(deleteWeeklyPage(course, lesson)).rejects.toThrow("changed");
    await putEntities([{ ...overview, data: { ...overview.data, title: "Renamed" } }]);
    await expect(deleteWeeklyPage(course, overview)).rejects.toThrow("changed");
  });
});

describe("reconcile", () => {
  it("adds new files, then sees changes, moves and files gone from the folder", async () => {
    const course = await createFolder("CS1231S");
    let r = await saveScan(course, scan([file("L09.pdf", "a"), file("T5.pdf", "b", "problem"), file("Syllabus.pdf", "c", "admin")]));
    expect(summary(r)).toBe("3 new");
    let all = await courseSources(course);
    expect(all.map((s) => [s.data.name, s.data.class, s.data.state])).toEqual([
      ["L09.pdf", "readable", "new"], ["Syllabus.pdf", "admin", "new"], ["T5.pdf", "problem", "new"],
    ]);
    // The pipeline processes L09 and the syllabus.
    await putEntities(all.filter((s) => s.data.name !== "T5.pdf").map((s) => ({ ...s, data: { ...s.data, state: "processed" as const, processed: { fingerprint: s.data.fingerprint, at: 5 } } })));

    // L09 changes, T5 moves into a folder, the syllabus is gone, a recording arrives.
    r = await saveScan(course, scan([file("L09.pdf", "a2"), file("Tutorials/T5.pdf", "b", "problem"), file("L10.mp4", "d", "video")]));
    expect(r).toMatchObject({ added: ["L10.mp4"], changed: ["L09.pdf"], moved: ["T5.pdf → Tutorials/T5.pdf"], deleted: ["Syllabus.pdf"] });
    all = await courseSources(course);
    const by = Object.fromEntries(all.map((s) => [s.data.path, s.data.state]));
    expect(by).toEqual({ "L09.pdf": "changed", "L10.mp4": "new", "Syllabus.pdf": "deleted", "Tutorials/T5.pdf": "new" });

    // The syllabus comes back unchanged: processed again, nothing to redo.
    r = await saveScan(course, scan([file("L09.pdf", "a2"), file("Tutorials/T5.pdf", "b"), file("L10.mp4", "d"), file("Syllabus.pdf", "c")]));
    expect(r.added).toEqual(["Syllabus.pdf"]);
    expect((await courseSources(course)).find((s) => s.data.path === "Syllabus.pdf")?.data.state).toBe("processed");
    expect(summary(r)).toBe("1 new · 3 as before");
  });

  describe("a partial scan (PS-031)", () => {
    const src = (path: string, sha: string) => newEntity<"source", SourceEntity["data"]>("source", "c", "", { name: path, path, class: "readable", origin: "folder", fingerprint: sha, size: 10, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1 });
    const known = [src("a/1.pdf", "x"), src("b/2.pdf", "y"), src("a/deep/3.pdf", "z")];

    it("never marks files gone under a folder it couldn't read, but does elsewhere", () => {
      const r = reconcile("c", known, { ...scan([]), complete: false, unreadableDirs: ["a"] });
      expect(r.deleted).toEqual(["b/2.pdf"]);
    });

    it("marks nothing gone when the course folder itself couldn't be read", () => {
      expect(reconcile("c", known, { ...scan([]), complete: false, unreadableDirs: [""] }).deleted).toEqual([]);
    });

    it("marks nothing gone when the file limit was reached", () => {
      expect(reconcile("c", known, { ...scan([]), complete: false, truncated: true }).deleted).toEqual([]);
    });

    it("keeps a file it found but couldn't read, and doesn't take it for a move", () => {
      const r = reconcile("c", known, { ...scan([file("b/2.pdf", "y"), file("new/1.pdf", "x")]), complete: false, unreadableFiles: ["a/1.pdf"] });
      expect(r.deleted).toEqual(["a/deep/3.pdf"]);
      expect(r.moved).toEqual([]);
      expect(r.added).toEqual(["new/1.pdf"]);
    });

    it("reads an older bridge's skipped list the same way", () => {
      expect(reconcile("c", known, { ...scan([file("b/2.pdf", "y")]), skipped: ["a/1.pdf (EACCES: permission denied)"] }).deleted).toEqual(["a/deep/3.pdf"]);
      expect(reconcile("c", known, { ...scan([]), skipped: ["zz.pdf (over 1000 files)"] }).deleted).toEqual([]);
    });
  });

  it("changes nothing when the course folder isn't on the Mac", () => {
    const s = newEntity<"source", SourceEntity["data"]>("source", "c", "", { name: "x", path: "x", class: "readable", origin: "folder", fingerprint: "a", size: 1, modifiedAt: 1, state: "new", addedAt: 1, seenAt: 1 });
    expect(reconcile("c", [s], scan([], false)).rows).toEqual([]);
  });
});

describe("removing a source", () => {
  async function setUp() {
    const course = await createFolder("CS1231S");
    await saveScan(course, scan([file("Epp ch8.pdf", "a")]));
    const [src] = await courseSources(course);
    const nb = await createNotebook("Week 5 Reference", [
      // Only this source's quote: emptied by removing it.
      { blocks: [], template: "dots", minHeight: 1032, title: "C5.1 Equivalence", sources: [{ attachmentId: src.id }], html: { body: `<blockquote data-source="${src.id}">An equivalence relation is…</blockquote>`, css: "" } },
      // A quote from it and the page's own text: keeps the text.
      { blocks: [], template: "dots", minHeight: 1032, title: "C5.2 Partitions", html: { body: `<p>Partitions.</p><figure data-source="${src.id}"><svg></svg></figure>`, css: "" } },
      { blocks: [{ type: "markdown", text: "Unrelated" }], template: "dots", minHeight: 1032, title: "C5.3" },
    ], undefined, undefined, undefined, course);
    const [s1, s2] = await liveSections(nb);
    await putEntities([newEntity<"stroke", StrokeData>("stroke", nb, s1.id, { tool: "pen", color: "#000", size: 2, pts: [0, 0, 0.5, 0, 0, 0], t0: 0, input: "pen", device: "x" })]);
    return { course, src, nb, s1, s2 };
  }

  it("shows where it was used before removing anything", async () => {
    const { src } = await setUp();
    const trace = await sourceTrace(src);
    expect(trace.map((t) => [t.sectionTitle, t.pieces, t.listed, t.empties])).toEqual([
      ["C5.1 Equivalence", 1, true, true],
      ["C5.2 Partitions", 1, false, false],
    ]);
    expect(traceSummary(trace)).toBe("Removes 2 pieces from 2 sections; 1 section left empty goes to the orphan tray with its ink.");
  });

  it("removes its pieces, sends an emptied section to the orphan tray with its ink, and puts it back", async () => {
    const { course, src, nb, s1, s2 } = await setUp();
    expect(await removeSource(src)).toBe(2);
    expect(await courseSources(course)).toEqual([]);
    // The emptied section leaves the notebook; the other keeps its own text.
    const left = await liveSections(nb);
    expect(left.map((s) => s.data.title)).toEqual(["C5.2 Partitions", "C5.3"]);
    expect(left[0].data.html?.body).toBe("<p>Partitions.</p>");
    const tray = await orphans(course);
    expect(tray.map((o) => [o.section.id, o.ink, o.section.data.orphaned?.sourceName])).toEqual([[s1.id, 1, "Epp ch8.pdf"]]);
    expect(((await db.entities.get(s1.id)) as SectionEntity).data.sources).toEqual([]);

    await restoreOrphan(tray[0].section);
    expect((await liveSections(nb)).map((s) => s.id)).toEqual([s1.id, s2.id, left[1].id]);
    expect(await orphans(course)).toEqual([]);
  });
});
