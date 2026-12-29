import { describe, expect, it } from "vitest";
import {
  checklistFiles,
  defaultPlan,
  handwritingSettings,
  editPlan,
  estimateFiles,
  inferWeek,
  isTextbook,
  pickerWeeks,
  refusedFiles,
  skippedBooks,
  sourceSelection,
  syllabusKey,
  type SourcePlan,
} from "@/lib/source-plan";
import type { SourceEntity } from "@/lib/types";
import { inspectText } from "../bridge/inspect-pdf";
import { pageRanges } from "../bridge/page-ranges";
const row = (id: string, path: string, fp = id) =>
  ({
    id,
    data: { path, fingerprint: fp, state: "new", size: 50, class: path.endsWith(".mp4") ? "video" : "readable" },
  }) as SourceEntity;

describe("Source review", () => {
  const plan: SourcePlan = { ...defaultPlan, mode: "only", week: 1 };
  const course = {
    code: "MA1521",
    concepts: [
      { id: "C1", week: 1, label: "Limits" },
      { id: "C2", week: 2, label: "Derivatives" },
    ],
  };
  const files = [
    row("a", "Lectures/L2 Week 01 1st.pdf"),
    row("b", "Week 02/L1.pdf"),
    row("v", "Week 01 - 2026-08-12 Wed.mp4"),
    row("c", "Lecture01_Intro.pdf"),
    row("d", "Books/Shared.pdf"),
  ];
  it("keeps unchecked files and rereads available without selecting held or out-of-scope files", () => {
    const read = row("done", "Week 01/Worked.pdf");
    read.data.state = "processed";
    const held = row("later", "Week 01/Draft.pdf");
    const scoped = editPlan(plan, {id:"later", fingerprint:"later", choice:{role:"hold"}}, [held]);
    const all = [files[0], files[1], held, read];
    expect(checklistFiles(all, scoped, course).filter(item => !item.reason).map(item => item.id).sort()).toEqual(["a", "done"]);
    expect(sourceSelection(all, scoped, course, []).files).toEqual([]);
    expect(sourceSelection(all, scoped, course).files.map(s => s.id)).toEqual(["a"]);
  });

  it("needs no week for a textbook: it goes with every week it covers", () => {
    const week = row("w", "Week 01/Slides.pdf");
    const book = row("b", "Contemporary linear algebra.pdf");
    const pick = (p: SourcePlan, exclude = false) => {
      const { rows, files } = sourceSelection([week, book], p, course, undefined, exclude);
      const r = rows.find((x) => x.id === "b")!;
      return { reason: r.reason, assignment: r.assignment, textbook: r.textbook, files: files.map((f) => f.id) };
    };
    expect(pick(plan)).toMatchObject({ textbook: false, files: ["w"] });
    book.data.textbook = book.data.fingerprint;
    // Nothing to process: a run leaves it out of its files, unless you picked it.
    expect(pick(plan)).toMatchObject({ reason: "Textbook · joins each week’s pages without processing", assignment: "Textbook · matched to every week it covers", files: ["w"] });
    expect(sourceSelection([week, book], plan, course, ["b"]).files.map((f) => f.id)).toEqual(["b"]);
    // It isn't read as a file, so it adds nothing to the estimate's.
    expect(estimateFiles(sourceSelection([week, book], plan, course)).map((f) => f.id)).toEqual(["w"]);
    expect(skippedBooks([week, book], plan)).toEqual([]);
    // Held, or left out by the preset: off the pages.
    const held = { ...plan, files: { b: { fingerprint: "b", role: "hold" as const } } };
    expect(pick(held).reason).toBe("On hold");
    expect(skippedBooks([week, book], held)).toEqual(["b"]);
    expect(pick(plan, true).reason).toBe("Books excluded by preset");
    expect(skippedBooks([week, book], plan, true)).toEqual(["b"]);
    // Changed since, or a run that shows files as they are: an ordinary file again.
    expect(pick({ ...plan, teaching: "faithful" }).textbook).toBe(false);
    book.data.fingerprint = "b2";
    expect(isTextbook(book.data)).toBe(false);
  });
  it("never selects a file marked supplementary, whatever picks it", () => {
    const week = row("w", "Week 01/Slides.pdf"), extra = row("x", "Week 01/Formula sheet.pdf");
    const files = (picked?: string[]) => sourceSelection([week, extra], plan, course, picked).files.map((f) => f.id);
    expect(files()).toEqual(["w", "x"]);
    extra.data.supplementary = true;
    expect(files()).toEqual(["w"]);
    expect(files(["x"])).toEqual([]);
    expect(sourceSelection([week, extra], plan, course).rows.find((r) => r.id === "x")).toMatchObject({ reason: "Supplementary · kept out of the lessons", canAssign: false });
  });
  it("deduplicates only eligible copies in the same week and remembers a processed twin", () => {
    const a = row("a","Week 01/Slides.pdf","same");
    const b = row("b","Week 01/Copy.pdf","same");
    const c = row("c","Week 02/Slides.pdf","same");
    const all = { ...plan, mode:"all" as const };
    const ids = (p:SourcePlan, picked?:string[]) => sourceSelection([a,b,c],p,course,picked).files.map(f=>f.id);
    expect(ids(all)).toEqual(["a","c"]);
    expect(ids({...all,quality:{keepDuplicates:true}})).toEqual(["a","b","c"]);
    expect(ids({...all,files:{ a:{ fingerprint:"same", role:"hold" } }})).toEqual(["b","c"]);
    a.data.state = "processed";
    a.data.processed = { fingerprint:"same", at:1 };
    expect(ids(all)).toEqual(["c"]);
    expect(ids(all,["b"])).toEqual(["b"]);
  });
  it("filters lecture groups before matching, estimates and reading without narrowing shared files", () => {
    const all = [...files, row("f", "Lectures (L2 group)/Notes.pdf"), row("g", "L1/L2 Week 01.pdf"),
      row("h", "Lecture Group 1/Week 01.pdf"), row("i", "L02.pdf")];
    const first = sourceSelection(all, { ...plan, lectureGroup: 1 }, course);
    expect(first.groups).toEqual([1, 2]);
    expect(first.files.map(f => f.id)).toEqual(["v", "g", "h"]);
    expect(first.rows.find(r => r.id === "a")?.reason).toContain("lecture group");
    expect(first.candidates.map(r => r.id)).toEqual(["c", "i"]);
    expect(sourceSelection(all, { ...plan, lectureGroup: 2 }, course).files.map(f => f.id)).toEqual(["a", "v", "g"]);
    expect(sourceSelection(all, plan, course).files.map(f => f.id)).toEqual(["a", "v", "g", "h"]);
  });
  it("can plan before approval and never files later material under earlier topics", () => {
    expect(pickerWeeks({ code: "MA1521" }, files, plan)).toEqual([1, 2]);
    const selection = sourceSelection(
      files,
      { ...plan, mode: "through", week: 2 },
      { ...course, concepts: course.concepts.slice(0, 1) },
    );
    expect(selection.rows.find((row) => row.id === "b")?.reason).toBe("Awaiting Week 2 topics");
    expect(selection.files.map((f) => f.id)).toEqual(["a", "v"]);
  });
  it("only prompts for weeks where the reader would have no usable approved topic", () => {
    const next = [row("lab", "MATLAB Week 4.pdf"), row("deck", "Chapter Week 4.pdf"), row("later", "Week 5.pdf")];
    const tree = { ...course, concepts: [...course.concepts, { id: "C1.1", parent: "C1", label: "Example" }] };
    expect(sourceSelection(next, defaultPlan, tree)).toMatchObject({ allNeedTopics: true, topicWeeksNeeded: [4, 5] });
    expect(sourceSelection(next, plan, tree, ["deck", "lab"], false, true)).toMatchObject({
      allNeedTopics: true, topicWeeksNeeded: [4], scope: undefined,
    });
    expect(sourceSelection([...next, files[0]], defaultPlan, tree)).toMatchObject({ allNeedTopics: false, topicWeeksNeeded: [4, 5] });
    expect(sourceSelection(next, defaultPlan, tree, [])).toMatchObject({ allNeedTopics: false, topicWeeksNeeded: [] });
    const undated = { ...tree, concepts: [...tree.concepts, { id: "C3", label: "Vectors" }] };
    expect(sourceSelection(next, defaultPlan, undated).topicWeeksNeeded).toEqual([]);
    expect(sourceSelection(next, { ...defaultPlan, teaching: "faithful" }, tree).topicWeeksNeeded).toEqual([]);
    next[0].data.class = "admin";
    next[1].data.isBook = true;
    expect(sourceSelection(next, defaultPlan, tree, ["lab", "deck"]).topicWeeksNeeded).toEqual([]);
  });
  it("keeps uncertain files out, supports lecture numbering, and catches late arrivals", () => {
    expect(sourceSelection(files, plan, course).files.map((f) => f.id)).toEqual(["a", "v"]);
    expect(sourceSelection(files, { ...plan, lectures: true }, course, ["b", "c"]).files.map((f) => f.id)).toEqual(["c"]);
    expect(sourceSelection(files, { ...plan, mode: "through", week: 2 }, course).files.map((f) => f.id)).toEqual([
      "a",
      "b",
      "v",
    ]);
    expect(inferWeek("Weeks 1-2/book.pdf", true)).toBe(0);
    expect(inferWeek("wk1-2.pdf", true)).toBe(0);
    expect(inferWeek("Week 1/Week 3.pdf", true)).toBe(0);
    expect(inferWeek("L2 Tut01.pdf", true)).toBe(0);
    expect(inferWeek("lecture02 week 4", true)).toBe(4);
    expect(inferWeek("Week 01 - 2026-08-12 Wed", false)).toBe(1);
  });
  it("narrows a mixed lecture to the selected teaching week and subtracts previous reading", () => {
    const s = row("z", "Mixed.pdf");
    const m = {id:"z",fingerprint:"z",week:1,topic:"C1",segments:[
      {from:1,to:4,topic:"C1",week:1},{from:5,to:12,topic:"C2",week:2},
    ]};
    const p = {...plan,matches:{syllabus:syllabusKey(course),files:{z:m}}};
    expect(sourceSelection([s],p,course).pageRanges).toEqual({z:"1-4"});
    s.data.processed={at:1,fingerprint:"z",parts:["1-4"]};
    expect(sourceSelection([s],p,course).files).toEqual([]);
    expect(sourceSelection([s],{...p,week:2},course)).toMatchObject({pageRanges:{z:"5-12"},sourceWeeks:{z:2}});
    expect(sourceSelection([s],{...p,mode:"through",week:2},course).pageRanges).toEqual({z:"5-12"});
  });

  it("keeps personal choices ahead of AI and expires matches when pages, content or the syllabus change", () => {
    const filesWithMatch = {
      ...plan,
      matches: {
        syllabus: syllabusKey(course),
        files: {
          c: { id: "c", fingerprint: "c", topic: "C2", week: 2, page: 7 },
        },
      },
    };
    const selected = (p = filesWithMatch, data = course, list = files) =>
      sourceSelection(list, p, data).rows.find((r) => r.id === "c")!;
    expect(sourceSelection(files, plan, course).candidates.map((r) => r.id)).toEqual(["c"]);
    expect(sourceSelection(files, plan, course, ["a"]).candidates).toEqual([]);
    expect(selected()).toMatchObject({
      week: 2,
      assignment: "AI · Week 2 · Derivatives · p. 7",
      reason: "Outside selected weeks",
    });
    expect(selected({ ...filesWithMatch, lectures: true }).week).toBe(1);
    const invalid = { ...filesWithMatch.matches.files.c, week: 1 };
    expect(selected({ ...plan, matches: { ...filesWithMatch.matches, files: { c: invalid } } }).week).toBe(0);
    expect(selected(filesWithMatch, { ...course, concepts: course.concepts.slice(0, 1) }).week).toBe(0);
    expect(selected(filesWithMatch, course, [row("c", "Loose.pdf", "new")]).week).toBe(0);
    const change = (choice: { week?: number; pages?: string; role?: "hold" }) =>
      sourceSelection(files, editPlan(filesWithMatch, { id: "c", fingerprint: "c", choice }, files), course).rows[3];
    expect(change({ week: 1 })).toMatchObject({ week: 1, reason: "" });
    expect(change({ week: 0 })).toMatchObject({ week: 0, canAssign: false });
    expect(change({ pages: "1-2" })).toMatchObject({ week: 0, canAssign: true });
    expect(change({ role: "hold", pages: "1-2" }).canAssign).toBe(false);
    expect(change({ pages: "2-1" }).canAssign).toBe(false);
  });

  it("keeps holds across schedules, revisits replacements, and detects duplicates", () => {
    const p = editPlan(plan, { id: "a", fingerprint: "a", choice: { role: "replace" } }, files);
    expect(sourceSelection(files, p, course).files.map((f) => f.id)).toEqual(["v"]);
    const replaced = row("a", files[0].data.path, "replaced");
    const result = sourceSelection([replaced, row("copy", "W1 copy.pdf", "replaced")], p, course);
    expect(result.files[0].id).toBe("a");
    expect(result.rows[1].duplicate).toBe(true);
    expect(
      sourceSelection(files, p, course)
        .rows.find((r) => r.video)
        ?.warnings.join(),
    ).toMatch(/slides/);
  });
  it("names the files a direct run refuses, so Select all in a week can leave them out", () => {
    const read = row("read", "Week 02/Slides.pdf", "same");
    read.data.state = "processed";
    const all = [row("copy", "Week 02/Slides (1).pdf", "same"), read, row("held", "Week 02/Notes.pdf"),
      row("other", "L2/Week 02/Quiz.pdf"), row("quiz", "L1/Week 02/Quiz.pdf"), row("loose", "Formulas.pdf")];
    const p: SourcePlan = { ...plan, lectureGroup: 1, files: { held: { fingerprint: "held", role: "hold" } } };
    // The scheduled week (1) refuses nothing here: you picked these yourself. The file already read is kept over its copy.
    const refused = refusedFiles(all, p, course);
    expect(refused).toEqual({ copy: "Duplicate of Week 02/Slides.pdf", held: "On hold", other: "Outside selected lecture group · L2" });
    const rest = all.map((s) => s.id).filter((id) => !refused[id]);
    const run = sourceSelection(all, p, course, rest, false, true);
    expect(run.files.map((f) => f.id)).toEqual(["read", "quiz", "loose"]);
  });
  it("reads assigned chapters once and never silently expands the range after a file change", () => {
    const p = editPlan(plan, { id: "d", fingerprint: "d", choice: { week: 1, pages: "7, 4–6" } }, files);
    expect(sourceSelection(files, p, course, ["d"], true).pageRanges).toEqual({ d: "4-7" });
    const book = row("d", "Books/Shared.pdf");
    book.data.processed = { fingerprint: "d", parts: ["4-7"], at: 0 };
    expect(sourceSelection([book], p, course).files).toEqual([]);
    expect(sourceSelection([row("d", book.data.path, "new")], p, course).files).toEqual([]);
    expect(() => pageRanges("3-1")).toThrow();
    expect(() => pageRanges("0")).toThrow();
  });
  it("inspects only selected PDF pages and flags damaged text separately from OCR", () => {
    expect(
      inspectText({ pages: ["", "∫ x dx over the interval given on this page.", "a\ufffd"], ocr: [1, 2] }, "2-3"),
    ).toMatchObject({ total: 3, count: 2, maths: [2, 3], broken: 1, ocr: 1, sparse: 1, sample: 3 });
  });
});

it("defaults new and older plans to complete balanced working and preserves explicit overrides", () => {
  const legacy: SourcePlan = { mode: "only", week: 2, lectures: false, files: {} };
  for (const plan of [defaultPlan, legacy])
    expect(handwritingSettings(plan)).toEqual({ inkDetail: "complete", handwriting: "balanced" });
  expect(handwritingSettings({ ...legacy, inkDetail: "answers", handwriting: "economy" }))
    .toEqual({ inkDetail: "answers", handwriting: "economy" });
  const automatic = JSON.parse(JSON.stringify({ ...defaultPlan, inkDetail: null }));
  expect(handwritingSettings(automatic).inkDetail).toBeUndefined();
});
