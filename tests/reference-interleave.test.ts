// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderReference, type PageUnit } from "../bridge/pages";
import { conceptPractice } from "../bridge/practice";
import { db } from "@/lib/db";
import { applyPage } from "@/lib/pipeline";
import { pageTapTarget, isTap } from "@/lib/page-taps";
import { readPosition } from "@/lib/position";
import { pairQuestionSolutions, scratchpadSections, splitProblemSheet } from "@/lib/problem-sheet";
import { courseSheetProblems, matchOrigins, openOrigin, readReferenceProblems } from "@/lib/reference-practice";
import { courseNotebooks } from "@/lib/sources";
import { courseOf } from "@/lib/study";
import { createFolder, createNotebook, liveChildren, liveSections, newEntity, putEntities } from "@/lib/store";
import type { FolderEntity, StrokeData, StrokeEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// FT-036: each concept on the weekly Reference with practice from across the course — tutorial,
// then past paper, solutions hidden — and a problem that is on an imported sheet worked on that
// sheet's page, so its ink is in one place.

const TREE = [
  { id: "C4", label: "Sets", week: 4 },
  { id: "C4.1", label: "Set operations", parent: "C4" },
  { id: "C5", label: "Relations", week: 5 },
  { id: "C5.1", label: "Equivalence relations", parent: "C5", related: ["C7.1"] },
  { id: "C6", label: "Functions", week: 6 },
  { id: "C6.2", label: "Composition", parent: "C6" },
  { id: "C7", label: "Counting", week: 7 },
  { id: "C7.1", label: "Partitions and Bell numbers", parent: "C7" },
];
const tree = new Map(TREE.map((c) => [c.id, c]));
const weekOf = (id: string) => { for (let c = tree.get(id); c; c = c.parent ? tree.get(c.parent) : undefined) if ("week" in c && c.week !== undefined) return c.week as number; return undefined; };

const TUTORIAL_Q = "Show that congruence modulo 3 is an equivalence relation on the integers and describe its classes.";
const u = (id: string, concepts: string[], quote: string, over: Partial<PageUnit> = {}): PageUnit => ({
  id, kind: "problem", concepts, quote, sourceId: `src-${id}`, sourceName: `${id}.pdf`, sourcePath: `${id}.pdf`, sourceClass: "problem", ...over,
});
const UNITS: PageUnit[] = [
  u("own", ["C5.1"], "Is the empty relation on a nonempty set reflexive?", { title: "T5 Q2", solution: "No." }),
  // Week 6's tutorial needs C5.1.
  u("tut6", ["C6.2", "C5.1"], TUTORIAL_Q, { title: "Tutorial 6 Q1", solution: "Reflexive since 3 divides 0; symmetric; transitive. Three classes." }),
  // A past-paper question on the linked concept (week 7).
  u("pyp", ["C7.1"], "How many equivalence relations are there on a set of four elements? Justify.", { title: "PYP 2024 Q3", pastYear: true, marks: 6, solution: "Fifteen: the Bell number B4." }),
  // An earlier week's problem on what C5.1 builds on.
  u("old", ["C4.1"], "Prove that A minus (B union C) equals (A minus B) intersect (A minus C).", { title: "T4 Q5", solution: "Element chase." }),
  u("pas", ["C5.1"], "An equivalence relation is reflexive, symmetric and transitive.", { kind: "passage" }),
];
const byConcept = new Map<string, PageUnit[]>();
for (const x of UNITS) for (const c of x.concepts) byConcept.set(c, [...(byConcept.get(c) ?? []), x]);
const units = (id: string) => byConcept.get(id) ?? [];

describe("practice from across the course", () => {
  it("ranks problems needing the concept, then on linked concepts, then on what it builds on; tutorials before past papers; never its own", () => {
    const items = conceptPractice("C5.1", { units, related: ["C7.1"], earlier: ["C4.1"], weekOf });
    expect(items.map((p) => [p.unit.id, p.via, p.week])).toEqual([["tut6", "concept", 6], ["old", "earlier", 4], ["pyp", "related", 7]]);
    expect(conceptPractice("C5.1", { units, related: ["C7.1"], earlier: ["C4.1"], weekOf, perKind: 1 }).map((p) => p.unit.id)).toEqual(["tut6", "pyp"]);
  });

  it("interleaves them in the concept's Reference section, each with its source, week and a hidden solution", () => {
    const practice = { "C5.1": conceptPractice("C5.1", { units, related: ["C7.1"], earlier: [], weekOf }) };
    const { html, solutions } = renderReference({ course: "CS1231S", week: 5, concepts: [tree.get("C5.1")!], tree, units: byConcept, review: false, extras: { buildsOn: [], interleave: [], pastPapers: [], practice } });
    const doc = new DOMParser().parseFromString(html, "text/html");
    const section = doc.querySelector('section[data-concept="C5.1"]')!;
    const shown = [...section.querySelectorAll<HTMLElement>(".problem[data-practice]")].map((e) => [e.dataset.unit, e.dataset.kind, e.dataset.week]);
    expect(shown).toEqual([["tut6", "tutorial", "6"], ["pyp", "past-paper", "7"]]);
    expect(section.textContent).toContain("Practice from across the course");
    expect(section.textContent).toContain("Past paper · Week 7 · linked concept");
    // Solutions folded and closed.
    const sols = [...section.querySelectorAll<HTMLDetailsElement>(".problem[data-practice] details.solution")];
    expect(sols).toHaveLength(2);
    expect(sols.every((d) => !d.open)).toBe(true);
    // The AI's hidden solution for the section knows them too.
    expect(solutions["C5.1"]).toContain("Bell number B4");
  });

  it("says which practice is from a lecture, a textbook or a recitation, not a tutorial", () => {
    const from = (sourcePath: string, over: Partial<PageUnit> = {}) => {
      const unit = u("x", ["C6.2", "C5.1"], TUTORIAL_Q, { sourcePath, sourceClass: "readable", solution: "Three equivalence classes.", ...over });
      const { html } = renderReference({ course: "CS2030S", week: 5, concepts: [tree.get("C5.1")!], tree, units: new Map(), review: false, extras: { buildsOn: [], interleave: [], pastPapers: [], practice: { "C5.1": [{ unit, via: "concept", week: 6 }] } } });
      const doc = new DOMParser().parseFromString(html, "text/html");
      return [doc.querySelector(".practice-from")!.textContent, doc.querySelector<HTMLElement>("[data-practice]")!.dataset.kind];
    };
    expect(from("Lectures/L03.pdf")).toEqual(["Lecture · Week 6 · uses this", "lecture"]);
    expect(from("Textbooks/Epp 8.3.pdf")).toEqual(["Textbook · Week 6 · uses this", "textbook"]);
    expect(from("Recitations/R04.pdf")).toEqual(["Recitation · Week 6 · uses this", "recitation"]);
    expect(from("Recitations/R04.pdf", { sourceClass: "problem" })).toEqual(["Recitation · Week 6 · uses this", "recitation"]);
    expect(from("Lectures/L03.mp4", { sourceClass: "video", t: 60 })).toEqual(["Lecture · Week 6 · uses this", "lecture"]);
    expect(from("Tutorials/T06.pdf", { sourceClass: "problem" })).toEqual(["Tutorial · Week 6 · uses this", "tutorial"]);
    expect(from("Lectures/L03.pdf", { pastYear: true })).toEqual(["Past paper · Week 6 · uses this", "past-paper"]);
  });
});

describe("revealing solutions on the page", () => {
  const dom = () => {
    const root = document.createElement("div");
    root.innerHTML = `<div class="problem" data-unit="a"><p class="qtitle">A</p><blockquote><p>Q a</p></blockquote><details class="solution"><summary>Solution</summary><blockquote>Sa</blockquote></details></div>
<div class="problem" data-unit="b"><p class="qtitle">B</p><details class="solution"><summary>Solution</summary><blockquote>Sb</blockquote></details></div>`;
    document.body.append(root);
    return root;
  };

  it("a finger or mouse tap on a summary is that solution's; the Pencil writes instead", () => {
    const root = dom();
    const [sa] = [...root.querySelectorAll<HTMLElement>("summary")];
    const under = (el: Element) => [document.createElement("canvas"), el.firstChild?.nodeType === 1 ? (el.firstChild as Element) : el, el];
    expect(pageTapTarget("pen", under(sa), root)).toBeNull();
    expect(pageTapTarget("touch", under(sa), root)).toEqual({ kind: "summary", el: sa });
    expect(pageTapTarget("mouse", under(sa.nextElementSibling!), root)).toBeNull(); // the answer itself isn't a control
    // A drag is a stroke, not a tap.
    expect(isTap({ x: 10, y: 10 }, { x: 13, y: 14 })).toBe(true);
    expect(isTap({ x: 10, y: 10 }, { x: 40, y: 10 })).toBe(false);
    root.remove();
  });

  it("only controls on this page count", () => {
    const root = dom(), other = dom();
    expect(pageTapTarget("touch", [other.querySelector("summary")!], root)).toBeNull();
    root.remove(); other.remove();
  });
});

describe("a problem's ink on its sheet", () => {
  let course: string;
  beforeEach(async () => {
    await db.entities.clear();
    await db.events.clear();
    localStorage.clear();
    course = await createFolder("CS1231S");
    const f = (await db.entities.get(course)) as FolderEntity;
    await putEntities([{ ...f, data: { ...f.data, course: { code: "CS1231S", concepts: TREE } } }]);
  });

  it("finds the Reference's tutorial problem on the imported sheet, and writing there is visible from both", async () => {
    // The week 6 tutorial, imported as a problem sheet into the course (FT-035).
    const sheet = splitProblemSheet([{ text: `Tutorial 6\nQ1. ${TUTORIAL_Q}\nQ2. Compose f(x) = x + 1 with g(x) = 2x.` }]);
    const sheetNb = await createNotebook("Tutorial 6", scratchpadSections(pairQuestionSolutions(sheet, [])), undefined, undefined, undefined, course);
    const [q1] = await liveSections(sheetNb);

    // The week 5 Reference, with the tutorial and past paper interleaved.
    const practice = { "C5.1": conceptPractice("C5.1", { units, related: ["C7.1"], earlier: [], weekOf }) };
    const r = renderReference({ course: "CS1231S", week: 5, concepts: [tree.get("C5.1")!], tree, units: byConcept, review: false, extras: { buildsOn: [], interleave: [], pastPapers: [], practice }, doc: "cs1231s/w05/reference" });
    await applyPage(course, { doc: "cs1231s/w05/reference", week: 5, kind: "reference", title: "Week 5 Reference", html: r.html, solutions: r.solutions });
    const refNb = (await courseNotebooks(course)).find((n) => n.id !== sheetNb)!;
    expect((await courseOf(refNb.id))?.id).toBe(course);
    const [refSection] = await liveSections(refNb.id);

    // The page as shown: its problems matched to the course's sheets.
    const root = document.createElement("div");
    root.innerHTML = refSection.data.html!.body;
    const sheets = (await courseSheetProblems(course)).filter((s) => s.notebookId !== refNb.id);
    const origins = matchOrigins(readReferenceProblems(root), sheets);
    expect([...origins.entries()]).toEqual([["tut6", { notebookId: sheetNb, sectionId: q1.id, unitId: "tut6" }]]);
    // The past-paper question has no sheet: it's annotated on the Reference itself.
    expect(origins.has("pyp")).toBe(false);

    // "Work on it on its sheet" opens the tutorial's own page.
    const go = vi.fn();
    openOrigin(origins.get("tut6")!, refNb.id, go);
    expect(go).toHaveBeenCalledWith(`/notebook?id=${sheetNb}`);
    expect(readPosition(sheetNb)).toEqual({ sectionId: q1.id, offsetY: 0 });

    // What's written there is the sheet page's: one row, seen from the sheet and from the Reference's link.
    await putEntities([newEntity<"stroke", StrokeData>("stroke", sheetNb, q1.id, { tool: "pen", color: "#000", size: 2, pts: [10, 10, 0.5, 20, 20, 0.5], t0: 0, input: "pen", device: "x" })]);
    const onSheet = await liveChildren<StrokeEntity>(q1.id, "stroke");
    expect(onSheet).toHaveLength(1);
    expect(await liveChildren<StrokeEntity>(origins.get("tut6")!.sectionId, "stroke")).toEqual(onSheet);
    expect(await liveChildren<StrokeEntity>(refSection.id, "stroke")).toHaveLength(0);

    // Regenerating the Reference keeps the binding (it's worked out from the page each time).
    await applyPage(course, { doc: "cs1231s/w05/reference", week: 5, kind: "reference", title: "Week 5 Reference", html: r.html.replace("Practice from across the course", "Practice from across the course "), solutions: r.solutions });
    const [again] = await liveSections(refNb.id);
    expect(again.id).toBe(refSection.id);
    root.innerHTML = again.data.html!.body;
    expect(matchOrigins(readReferenceProblems(root), sheets).get("tut6")?.sectionId).toBe(q1.id);
  });
});
