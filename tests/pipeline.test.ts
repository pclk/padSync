// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { referencePage, renderReference, type PageUnit } from "../bridge/pages";
import { db } from "@/lib/db";
import { htmlLecternLinks } from "@/lib/lectern";
import { sideText } from "@/lib/html-page";
import { planCourseRefresh } from "@/lib/course-refresh";
import { activityLessons, applyPage, applyResult, applySummary, approveConcepts, approveLink, dismissLink, suggestedLinks, type PipelineResult } from "@/lib/pipeline";
import { courseNotebooks, courseSources, orphans, removeSource, saveScan } from "@/lib/sources";
import { createFolder, liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, SectionEntity, StrokeData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// The pipeline's results in padSync (src/lib/pipeline.ts): pages into notebooks matched by
// concept, ink kept, sources marked; the concept tree approved here.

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

describe("applyPage", () => {
  it("patches only a saved activity, keeps other sections, ink and Overview intact and refuses stale results", async () => {
    const lesson = page(["C5.1", "C5.2"], [unit("C5.1", "R is reflexive."), unit("C5.2", "Other topic.")]);
    await applyPage(course, { ...lesson, tools: { "C5.1": "<button>Old tool</button>" } });
    await applyPage(course, { ...lesson, doc: "cs1231s/w05/overview", kind: "overview" });
    const books = await courseNotebooks(course);
    const nb = books.find(n => n.data.doc === lesson.doc)!;
    const overview = books.find(n => n.id !== nb.id)!;
    const [section, other] = await liveSections(nb.id);
    const overviewBefore = await liveSections(overview.id);
    await ink(nb.id, section.id);
    const strokes = await db.entities.where("kind").equals("stroke").toArray();
    await putEntities([{ ...section, data: { ...section.data, solution: "Private answer", html: { ...section.data.html!,
      body: section.data.html!.body + '<details class="solution">Hidden text</details><aside data-personal>Personal feedback</aside>' } } }]);
    const [before] = await liveSections(nb.id);
    expect(await activityLessons(course, [6])).toEqual([]);
    const saved = await activityLessons(course, [5]);
    expect(saved).toHaveLength(1);
    expect(saved[0].sections[0].text).toContain("R is reflexive");
    expect(JSON.stringify(saved)).not.toMatch(/Hidden text|Private answer|Personal feedback|Old tool/);
    const tool = "<button>New tool</button>";
    const patch = { ...lesson, html: "", title: "Week 5 Activities", onlySection: "C5.1",
      activityTarget: { id: before.id, hlc: before.hlc, preview: "New exercise" }, tools: { "C5.1": tool } };
    const change = result({ step: "pages", pages: [patch] });
    const plan = await planCourseRefresh(course, "activities", change);
    expect(plan).toMatchObject({ annotations: [], cards: [], sources: [], touchesExisting: true });
    await applyResult(course, "activities", change);
    const [after, retained] = await liveSections(nb.id);
    expect(after.data).toEqual({ ...before.data, html: { ...before.data.html, tool } });
    expect(retained).toEqual(other);
    expect(await liveSections(overview.id)).toEqual(overviewBefore);
    expect(await courseNotebooks(course)).toEqual(books);
    expect(await db.entities.where("kind").equals("stroke").toArray()).toEqual(strokes);
    await expect(applyPage(course, patch)).rejects.toThrow("Lesson changed");
  });

  it("reviews all activities together and applies none if any selected section changed", async () => {
    const lesson = page(["C5.1", "C5.2", "C5.3"], [unit("C5.1", "Relations."), unit("C5.2", "Partitions."), unit("C5.3", "Classes.")]);
    await applyPage(course, { ...lesson, tools: { "C5.2": "<button>Keep this</button>" } });
    const [nb] = await courseNotebooks(course);
    const before = await liveSections(nb.id);
    const [saved] = await activityLessons(course, [5]);
    const sections = [saved.sections[0], saved.sections[2]].map(({ id, hlc, concept }) => ({ id, hlc, concept }));
    const tools = { "C5.1": "<button>Test</button>", "C5.3": "<button>Classify</button>" };
    const patch = { ...lesson, title: "Week 5 Activities", html: "", tools, onlySection: "__activities__",
      activityTarget: { sections, preview: "Two activities" } };
    const update = result({ step: "pages", pages: [patch] });
    const plan = await planCourseRefresh(course, "several", update);
    expect(plan.pages).toHaveLength(1);
    expect(plan.pages[0].sections.map(s => s.concept)).toEqual(["C5.1", "C5.3"]);
    expect(plan.pages[0].change.updated).toBe(2);
    await expect(applyPage(course, { ...patch, activityTarget: { ...patch.activityTarget,
      sections: [sections[0], { ...sections[1], hlc: "old" }] } })).rejects.toThrow("Lesson changed");
    expect(await liveSections(nb.id)).toEqual(before);
    await applyResult(course, "several", update);
    const after = await liveSections(nb.id);
    expect(after[1]).toEqual(before[1]);
    expect(after.map(s => s.data.html?.body)).toEqual(before.map(s => s.data.html?.body));
    expect(after.map(s => s.data.html?.tool)).toEqual([tools["C5.1"], "<button>Keep this</button>", tools["C5.3"]]);
  });

  it("keeps every section eligible for planning even on a long Lesson", async () => {
    const html = Array.from({ length: 30 }, (_, i) => `<section data-concept="C${i + 1}"><p>Skill ${i + 1}</p></section>`).join("");
    await applyPage(course, { ...page([], []), html });
    const [saved] = await activityLessons(course, [5]);
    expect(saved.sections).toHaveLength(30);
    expect(saved.sections.at(-1)?.text).toContain("Skill 30");
  });

  it("keeps existing code exercises when the run only updates lesson text", async () => {
    const tool = "<!--padsync-practice-v1:YWJj-->";
    const lesson = page(["C5.1"], [unit("C5.1", "A relation.")]);
    await applyPage(course, { ...lesson, tools: { "C5.1": tool } });
    const [nb] = await courseNotebooks(course);
    const next = page(["C5.1"], [unit("C5.1", "Updated text.")]);
    await applyPage(course, { ...next, keepPractice: true });
    const [section] = await liveSections(nb.id);
    expect(section.data.html?.body).toContain("Updated text.");
    expect(section.data.html?.tool).toBe(tool);
  });

  it("makes the week's notebook in the course, one section per concept, with its sources and solutions", async () => {
    const p = page(["C5.1", "C5.2"], [
      unit("C5.1", "R is reflexive, symmetric and transitive."),
      unit("C5.1", "Show congruence mod 3 is one.", "src-tut", { kind: "problem", title: "T5 Q1", solution: "Reflexive since 3 | 0." }),
      unit("C5.2", "A partition of A is a set of disjoint subsets.", "src-epp"),
    ]);
    const change = await applyPage(course, p);
    expect(change).toMatchObject({ created: true, added: 2 });
    const [nb] = await courseNotebooks(course);
    expect(nb.data).toMatchObject({ title: "CS1231S · Week 5 Reference", doc: "cs1231s/w05/reference", folderId: course });
    const secs = await liveSections(nb.id);
    expect(secs.map((s) => [s.data.title, s.data.html?.concept, s.data.sources?.map((x) => x.attachmentId)])).toEqual([
      ["C5.1 Equivalence relations", "C5.1", ["src-notes", "src-tut"]],
      ["C5.2 Partitions", "C5.2", ["src-epp"]],
    ]);
    expect(secs[0].data.solution).toContain("Reflexive since 3 | 0.");
    // Shown folded under its problem (docs/developer/10-courses-and-pipeline.md), and kept for grading too.
    expect(secs[0].data.html?.body).toMatch(/<details class="solution"><summary>Solution<\/summary><blockquote><p>Reflexive since/);
  });

  it("updates the page side in place, keeps ink, adds new concepts, and sends a concept that left (with ink) to the orphan tray", async () => {
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "First version."), unit("C5.2", "Partitions v1.")]));
    const [nb] = await courseNotebooks(course);
    const [s1, s2] = await liveSections(nb.id);
    await ink(nb.id, s1.id);
    // A section of your own, after C5.1.
    const mine = newEntity<"section", SectionEntity["data"]>("section", nb.id, "", { blocks: [{ type: "markdown", text: "My notes" }], template: "dots", minHeight: 500, order: 1.5, createdAt: 1, title: "Mine" });
    await putEntities([mine]);

    // C5.1 changes and C5.3 arrives.
    let change = await applyPage(course, page(["C5.1", "C5.2", "C5.3"], [unit("C5.1", "Second version."), unit("C5.2", "Partitions v1."), unit("C5.3", "Classes.")]));
    expect(change).toMatchObject({ created: false, added: 1, updated: 1, orphaned: 0, removed: 0 });
    let secs = await liveSections(nb.id);
    expect(secs.map((s) => s.data.title)).toEqual(["C5.1 Equivalence relations", "Mine", "C5.2 Partitions", "C5.3 Equivalence classes"]);
    expect(secs[0].id).toBe(s1.id);
    expect(secs[0].data.html?.body).toContain("Second version.");

    // C5.1 (inked) and C5.3 (no ink) leave the page.
    change = await applyPage(course, page(["C5.2"], [unit("C5.2", "Partitions v1.")]));
    expect(change).toMatchObject({ orphaned: 1, removed: 1 });
    secs = await liveSections(nb.id);
    expect(secs.map((s) => s.id)).toEqual([s2.id, mine.id]);
    expect((await orphans(course)).map((o) => [o.section.id, o.ink])).toEqual([[s1.id, 1]]);

    // C5.1 comes back: the same section, out of the tray, with its ink.
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "Third."), unit("C5.2", "Partitions v1.")]));
    secs = await liveSections(nb.id);
    expect(secs[0].id).toBe(s1.id);
    expect(await orphans(course)).toEqual([]);
  });

  it("lets a removed source empty a generated section (its headings don't count)", async () => {
    await saveScan(course, { version: 1, course: "CS1231S", folder: "/x", found: true, files: [{ path: "notes.pdf", size: 1, mtime: 1, sha256: "a", class: "readable" }], skipped: [], scannedAt: 1 });
    const [src] = await courseSources(course);
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "Only from the notes.", src.id), unit("C5.2", "From the book.", "src-epp")]));
    const [nb] = await courseNotebooks(course);
    const [s1] = await liveSections(nb.id);
    await ink(nb.id, s1.id);
    await removeSource(src);
    expect((await liveSections(nb.id)).map((s) => s.data.html?.concept)).toEqual(["C5.2"]);
    expect((await orphans(course)).map((o) => o.section.id)).toEqual([s1.id]);
  });
});

describe("the pages' semantic tree (plan 4.7)", () => {
  const withTree = (concepts: string[], units: PageUnit[]): PipelineResult["pages"][number] => {
    const byConcept = new Map<string, PageUnit[]>();
    for (const u of units) byConcept.set(u.concepts[0], [...(byConcept.get(u.concepts[0]) ?? []), u]);
    const r = referencePage({ course: "CS1231S", week: 5, concepts: concepts.map((id) => tree.get(id)!), tree, units: byConcept, doc: "cs1231s/w05/reference", review: false });
    return { doc: "cs1231s/w05/reference", week: 5, kind: "reference", title: "CS1231S · Week 5 Reference", html: r.html, solutions: r.solutions,
      semantic: Object.fromEntries(r.sections.map((x) => [x.concept, x.semantic])) };
  };

  it("keeps each section's semantics with its page", async () => {
    await applyPage(course, withTree(["C5.1"], [unit("C5.1", "R is reflexive.")]));
    const [nb] = await courseNotebooks(course);
    const [s1] = await liveSections(nb.id);
    expect(s1.data.html?.semantic).toMatchObject({ version: 1, concept: "C5.1" });
    expect(s1.data.html?.semantic?.text).toContain("> R is reflexive.\n> — notes.pdf, p. 2");
  });

  it("uses only the text of each physical page when a large concept splits", async () => {
    const p = withTree(["C5.1","C5.2"],[unit("C5.1","Final question"),unit("C5.2","Other topic")]);
    const large = "<p>" + "x".repeat(1_100_000) + "</p>";
    p.html = p.html.replace(/(<section [^>]*data-concept="C5\.1"[^>]*>)/, "$1"+large+large);
    await applyPage(course,p);
    const [nb] = await courseNotebooks(course);
    const [first,second,other] = (await liveSections(nb.id)).map(s=>s.data.html!);
    expect([first.concept,second.concept,other.concept]).toEqual(["C5.1","C5.1~2","C5.2"]);
    expect(sideText(first)).not.toContain("Final question");
    expect(sideText(second)).toContain("Final question");
    expect(other.semantic?.text).toContain("Other topic");
  });

  it("gives an older section its semantics without a preview: nothing printed moves", async () => {
    const { planCourseRefresh } = await import("@/lib/course-refresh");
    const units = [unit("C5.1", "R is reflexive.")];
    await applyResult(course, "j1", result({ pages: [{ ...withTree(["C5.1"], units), semantic: undefined }] }));
    const plan = await planCourseRefresh(course, "j2", result({ pages: [withTree(["C5.1"], units)] }));
    expect(plan.pages[0].sections.map((x) => x.action)).toEqual(["unchanged"]);
    expect(plan.touchesExisting).toBe(false);
    await applyResult(course, "j2", result({ pages: [withTree(["C5.1"], units)] }));
    const [nb] = await courseNotebooks(course);
    expect((await liveSections(nb.id))[0].data.html?.semantic?.concept).toBe("C5.1");
  });

  it("drops what a removed source fed from the semantics too", async () => {
    await saveScan(course, { version: 1, course: "CS1231S", folder: "/x", found: true, files: [{ path: "notes.pdf", size: 1, mtime: 1, sha256: "a", class: "readable" }], skipped: [], scannedAt: 1 });
    const [src] = await courseSources(course);
    await applyPage(course, withTree(["C5.1"], [unit("C5.1", "From the notes.", src.id), unit("C5.1", "From the book, which is longer.", "src-epp")]));
    const [nb] = await courseNotebooks(course);
    await removeSource(src);
    const text = (await liveSections(nb.id))[0].data.html?.semantic?.text ?? "";
    expect(text).toContain("From the book");
    expect(text).not.toContain("From the notes");
  });
});

describe("the week's review section", () => {
  it("ends the Reference, lists what to connect and try, and keeps its place when the page changes", async () => {
    await applyPage(course, page(["C5.1", "C5.2"], [unit("C5.1", "Def.", "src-notes", { concepts: ["C5.1", "C5"] }), unit("C5.2", "Partitions.", "src-epp"), unit("C5.1", "Prove R is one.", "src-tut", { kind: "problem", title: "T5 Q1", solution: "R is reflexive, symmetric and transitive." })], true));
    const [nb] = await courseNotebooks(course);
    let secs = await liveSections(nb.id);
    expect(secs.map((s) => s.data.html?.concept)).toEqual(["C5.1", "C5.2", "review-w05"]);
    const body = secs[2].data.html!.body;
    expect(secs[2].data.title).toBe("Week 5 · Relations: Consolidation & Review");
    expect(body).toContain("T5 Q1");
    expect(body).toContain("It builds on");
    await applyPage(course, page(["C5.1"], [unit("C5.1", "Def.")], true));
    secs = await liveSections(nb.id);
    expect(secs.map((s) => s.data.html?.concept)).toEqual(["C5.1", "review-w05"]);
  });
});

describe("lecture quotes", () => {
  it("keep their Lectern links through import, for the Lecture tab", async () => {
    await applyPage(course, page(["C5.1"], [unit("C5.1", "So an equivalence relation is reflexive, symmetric and transitive.", "src-vid", { t: 65.5, tEnd: 80, page: undefined, sourceName: "L09.mp4", sourcePath: "Recordings/L09.mp4", sourceClass: "video", title: "All three", watch: "/watch/CS1231S/ps-abc?t=65" })]));
    const [nb] = await courseNotebooks(course);
    const [s] = await liveSections(nb.id);
    expect(htmlLecternLinks(s.data.html!.body)).toEqual([{ path: "/watch/CS1231S/ps-abc?t=65", label: "▶ All three · 1:05", top: 0 }]);
  });
});

describe("applyResult", () => {
  it("marks what the Mac processed (if still that content), records failures, and applies once", async () => {
    await saveScan(course, { version: 1, course: "CS1231S", folder: "/x", found: true, files: [
      { path: "a.pdf", size: 1, mtime: 1, sha256: "a", class: "readable" },
      { path: "b.pdf", size: 1, mtime: 1, sha256: "b", class: "readable" },
      { path: "c.pdf", size: 1, mtime: 1, sha256: "c", class: "readable" },
    ], skipped: [], scannedAt: 1 });
    const [a, b, c] = await courseSources(course);
    const r = result({
      processed: [{ id: a.id, fingerprint: "a", units: 3, dropped: 0, events: 0 }, { id: b.id, fingerprint: "old", units: 1, dropped: 0, events: 0 }],
      failed: [{ id: c.id, error: "no text in this PDF (a scan?)" }],
      pages: [page(["C5.1"], [unit("C5.1", "Q.", a.id)])],
    });
    const applied = await applyResult(course, "job1", r);
    expect(applySummary(applied, r)).toBe("1 processed, 1 failed · Week 5 Reference: new");
    const by = Object.fromEntries((await courseSources(course)).map((s) => [s.data.path, [s.data.state, s.data.error]]));
    expect(by).toEqual({ "a.pdf": ["processed", undefined], "b.pdf": ["new", undefined], "c.pdf": ["failed", "no text in this PDF (a scan?)"] });
    expect((await applyResult(course, "job1", r)).alreadyApplied).toBe(true);
    expect((await courseNotebooks(course)).length).toBe(1);
  });
});

describe("what the check took out of a source (plan 1.3)", () => {
  it("keeps each processed source's units and drop reasons on its row", async () => {
    await saveScan(course, { version: 1, course: "CS1231S", folder: "/x", found: true, files: [{ path: "a.pdf", size: 1, mtime: 1, sha256: "a", class: "readable" }], skipped: [], scannedAt: 1 });
    const [a] = await courseSources(course);
    const dropped = Array.from({ length: 45 }, (_, i) => `Def ${i}: quote not found in the file`);
    const r = result({
      processed: [{ id: a.id, fingerprint: "a", units: 3, dropped: 45, events: 0 }],
      pages: [page(["C5.1"], [unit("C5.1", "Q.", a.id)])],
      report: { version: 1, weeks: [], sources: [{ id: a.id, units: 3, dropped: dropped.slice(0, 40), droppedCount: 45, mathsPictures: [4, 9], ocrPages: 0, skippedPages: 0 }] },
    });
    await applyResult(course, "job2", r);
    const [row] = await courseSources(course);
    expect(row.data.processed).toMatchObject({ fingerprint: "a", units: 3, droppedCount: 45, mathsPictures: [4, 9] });
    expect(row.data.processed!.dropped).toHaveLength(40);
    expect(row.data.processed).not.toHaveProperty("ocrPages");
  });
});

describe("For you (plan 2.3)", () => {
  const withForYou = (text: string) => {
    const p = page(["C5.1"], [unit("C5.1", "Def.")]);
    return { ...p, html: p.html.replace("</section>", `<aside class="for-you" data-personal data-frame><p>${text}</p></aside>\n</section>`) };
  };

  it("applies a page whose only change is its For-you block without a preview, as a personal update", async () => {
    const { planCourseRefresh } = await import("@/lib/course-refresh");
    await applyResult(course, "j1", result({ pages: [withForYou("first")] }));
    const plan = await planCourseRefresh(course, "j2", result({ pages: [withForYou("second")] }));
    expect(plan.pages[0].sections.map((x) => x.action)).toEqual(["personal"]);
    expect(plan.pages[0].change).toMatchObject({ updated: 0, personal: 1 });
    expect(plan.touchesExisting).toBe(false);
    // Any other change still waits for the preview.
    const other = withForYou("second");
    const changed = await planCourseRefresh(course, "j3", result({ pages: [{ ...other, html: other.html.replace("Def.", "Definition.") }] }));
    expect(changed.pages[0].sections.map((x) => x.action)).toEqual(["update"]);
  });

  it("sends what's open per studied concept, and finds the rendered weeks whose block is out of date", async () => {
    const { studyOpen, staleWeeks } = await import("@/lib/for-you");
    const row = (concept: string, gaps: { text: string; closedAt?: number; misconception?: boolean }[], questions: { text: string; closedAt?: number }[] = []) =>
      ({ id: `study-x-${concept}`, kind: "study", deleted: 0, data: { concept, gaps: gaps.map((g, i) => ({ id: `g${i}`, at: i, ...g })), questions: questions.map((q, i) => ({ id: `q${i}`, at: i, phase: "survey", ...q })), conversations: [], recorded: [], updatedAt: 0 } }) as never;
    const open = studyOpen([row("C5.1", [{ text: "a" }, { text: "b", closedAt: 1 }, { text: "c", misconception: true }]), row("C5.2", [{ text: "done", closedAt: 1 }])]);
    expect(open).toEqual({ "C5.1": { gaps: [{ text: "a", at: 0 }, { text: "c", misconception: true, at: 2 }], questions: [] } });
    const folder = { data: { course: { concepts: [{ id: "C5", label: "R", week: 5 }, { id: "C5.1", label: "E", parent: "C5" }, { id: "C6.1", label: "F", week: 6 }] } } } as never;
    // C5.1 takes its parent's week; week 6 has no rendered pages.
    expect(staleWeeks(folder, open, { at: 0, concepts: {} }, new Set([5]))).toEqual([5]);
    expect(staleWeeks(folder, open, { at: 0, concepts: { "C5.1": JSON.stringify([[["a", false], ["c", true]], []]) } }, new Set([5]))).toEqual([]);
    // A concept whose gaps all closed goes stale too (its block should go).
    expect(staleWeeks(folder, {}, { at: 0, concepts: { "C6.1": "x" } }, new Set([5, 6]))).toEqual([6]);
  });
});

describe("links between concepts", () => {
  it("suggests what the dialogues keep connecting, not tree neighbours or dismissed ones, and adds approved links", async () => {
    const rows = [
      { data: { concept: "C5.2", links: ["C5.1", "C5"] } },
      { data: { concept: "C5.1", links: ["C5.2", "C9"] } },
    ];
    const read = async () => ((await db.entities.get(course)) as FolderEntity).data.course!;
    // C5 is C5.2's parent; C9 isn't in the tree.
    expect(suggestedLinks(await read(), rows)).toEqual([{ from: "C5.2", to: "C5.1", count: 2 }]);
    await dismissLink(course, "C5.1", "C5.2");
    expect(suggestedLinks(await read(), rows)).toEqual([]);
    await approveLink(course, "C5.2", "C5.1");
    expect((await read()).concepts?.find((c) => c.id === "C5.2")?.related).toEqual(["C5.1"]);
    // On the pages, the link shows on both concepts.
    const p = page(["C5.1", "C5.2"], [unit("C5.1", "Def."), unit("C5.2", "Partitions.")]);
    const html = renderReference({ course: "CS1231S", week: 5, concepts: [tree.get("C5.1")!], tree: new Map([...tree].map(([k, v]) => [k, k === "C5.2" ? { ...v, related: ["C5.1"] } : v])), units: new Map([["C5.1", [unit("C5.1", "Def.")]]]) }).html;
    expect(html).toContain("Related: C5.2 Partitions");
    expect(html).toContain("It builds on");
    expect(p.html).not.toContain("Related:");
  });
});

describe("approveConcepts", () => {
  it("adds the ticked new concepts (not the children of unticked ones) and never changes approved ones", async () => {
    await approveConcepts(course, {
      concepts: [{ id: "C5", label: "Renamed", week: 9 }, ...TREE.slice(1, 3), { id: "C6", label: "Functions", week: 6 }, { id: "C6.1", label: "Injective", parent: "C6" }, { id: "C7", label: "Graphs" }],
      weeks: [{ n: 6, from: "2026-09-15" }],
    }, new Set(["C6.1", "C7"]));
    const f = (await db.entities.get(course)) as FolderEntity;
    expect(f.data.course?.concepts?.map((c) => [c.id, c.label])).toEqual([["C5", "Relations"], ["C5.1", "Equivalence relations"], ["C5.2", "Partitions"], ["C7", "Graphs"]]);
    expect(f.data.course?.weeks).toEqual([{ n: 6, from: "2026-09-15" }]);
    expect(f.data.course?.code).toBe("CS1231S");
  });
});

it("applies one checked activity to its original section without changing its siblings, order or ink", async () => {
  const p = page(["C5.1","C5.2"],[unit("C5.1","First."),unit("C5.2","Second.")]);
  await applyPage(course,p);
  const [nb] = await courseNotebooks(course);
  const [first,second] = await liveSections(nb.id);
  await ink(nb.id,second.id);
  const patch = {...p,onlySection:"C5.2",html:'<section data-concept="C5.2"><h2>Practice</h2><p>Try this</p></section>',tools:{"C5.2":"<button>Check</button>"}};
  await applyPage(course,patch);
  const after = await liveSections(nb.id);
  expect(after[0]).toEqual(first);
  expect(after[1].id).toBe(second.id);
  expect(after[1].data.html?.tool).toBe(patch.tools["C5.2"]);
  expect(await db.entities.where("parentId").equals(second.id).count()).toBe(1);
  await expect(applyPage(course,{...patch,onlySection:"C5.1"})).rejects.toThrow("published notebook");
  expect(await liveSections(nb.id)).toEqual(after);
});
