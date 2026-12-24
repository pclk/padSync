// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { applyWeekTopics, weekScope } from "../bridge/topics";
import { courseKeys, writeValue } from "@/lib/course-jobs";
import { db } from "@/lib/db";
import { defaultPlan, syllabusKey } from "@/lib/source-plan";
import { createFolder, newEntity, putEntities } from "@/lib/store";
import { getStudy, studyId } from "@/lib/study";
import { approveWeekTopics, saveAssessment, topicWeeks, weekFiles } from "@/lib/week-topics";
import type { CardData, FolderEntity, SourceData, SourceEntity, StudyData } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn(), syncOnce: vi.fn(async () => false) }));

// Approving a week's topics (src/lib/week-topics.ts): nothing you made is left on a topic that went.

const TREE = [
  { id: "C1", label: "Vectors" }, { id: "C1.1", label: "Arrows", parent: "C1", week: 1 },
  { id: "C2", label: "MATLAB", week: 1 }, { id: "C2.1", label: "Desktop", parent: "C2" }, { id: "C2.2", label: "Folder", parent: "C2" },
  { id: "C3", label: "Linear systems", week: 2 },
];
const weekOf = (id: string) => ({ "C1.1": 1, C2: 1, "C2.1": 1, "C2.2": 1, C3: 2 } as Record<string, number>)[id] ?? 0;
const propose = (tree = TREE) => ({ weeks: [], ...applyWeekTopics({ topics: [
  { label: "Vectors as arrows", group: "C1", from: ["C1.1"] },
  { label: "Dot product", group: "C1", from: [] },
  { label: "Desktop and folders", group: "C2", from: ["C2.1", "C2.2"] },
] }, tree, weekScope(tree, 1, weekOf, new Set()), 1) });

const file = (id: string, path: string, over: Partial<SourceData> = {}): SourceEntity => newEntity<"source", SourceData>("source", course, "", {
  name: path.split("/").at(-1)!, path, class: "readable", origin: "folder", fingerprint: `fp-${id}`, size: 1000, modifiedAt: 1, addedAt: 1, seenAt: 1, state: "processed",
  processed: { at: 1, fingerprint: `fp-${id}` }, ...over } as SourceData, id);
const study = (concept: string, over: Partial<StudyData>) => newEntity<"study", StudyData>("study", course, "",
  { concept, questions: [], gaps: [], conversations: [], recorded: [], updatedAt: 1, ...over }, studyId(course, concept));

let course: string;
const folder = async () => (await db.entities.get(course)) as FolderEntity;
const source = async (id: string) => ((await db.entities.get(id)) as SourceEntity).data;

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  localStorage.clear();
  course = await createFolder("LinAlg");
  const f = await folder();
  await putEntities([{ ...f, data: { ...f.data, course: { code: "LinAlg", concepts: TREE, writingNotes: { "C2.1": { note: "Shorter", at: 1 }, "C2.2": { note: "More code", at: 2 } } } } },
    file("deck", "Week 1/Chapter 1.pdf"), file("next", "Week 2/Chapter 2.pdf"),
    file("book", "Week 1/Anton 9th edition.pdf", { textbook: "fp-book" })]);
});

describe("approving a week's topics", () => {
  it("offers a new week that only has files, and gives it topics of its own", async () => {
    const all = async () => (await db.entities.where("kind").equals("source").toArray()) as SourceEntity[];
    expect(topicWeeks(await folder(), await all())).toEqual([1, 2]);
    await putEntities([file("new", "Chapter 3 Week 3.pdf", { state: "new", processed: undefined }), file("extra", "Week 4 formulas.pdf", { supplementary: true })]);
    expect(topicWeeks(await folder(), await all())).toEqual([1, 2, 3]);
    const scope = weekScope(TREE, 3, weekOf, new Set());
    expect(scope).toEqual([]);
    await approveWeekTopics(course, { weeks: [], ...applyWeekTopics({ topics: [{ label: "Matrix products", group: "Matrices", from: [] }, { label: "Inverses", group: "Matrices", from: [] }] }, TREE, scope, 3) });
    const concepts = (await folder()).data.course!.concepts!;
    expect(concepts.filter((c) => c.id.startsWith("C4"))).toMatchObject([{ id: "C4", label: "Matrices", week: 3 }, { id: "C4.1", label: "Matrix products" }, { id: "C4.2", label: "Inverses" }]);
    expect(concepts).toHaveLength(TREE.length + 3);
  });

  it("puts them in the tree and moves cards, dialogue records and notes to the topics that took over", async () => {
    await putEntities([
      newEntity<"card", CardData>("card", course, "", { concept: "C2.2", front: "q", back: "a" } as unknown as CardData, "card"),
      newEntity<"card", CardData>("card", course, "", { concept: "C3", front: "q", back: "a" } as unknown as CardData, "other"),
      study("C2.1", { questions: [{ id: "q1", text: "Where is it saved?", at: 1, phase: "after" as never }], updatedAt: 5 }),
      study("C2.2", { gaps: [{ id: "g1", text: "Mixes up the paths", at: 1 }], satisfied: { user: 4 }, updatedAt: 9 }),
    ]);
    await approveWeekTopics(course, propose());
    const c = (await folder()).data.course!;
    expect(c.concepts!.map((x) => x.id)).toEqual(["C1", "C1.2", "C1.3", "C2", "C2.3", "C3"]);
    expect(c.retired).toEqual({ "C1.1": ["C1.2"], "C2.1": ["C2.3"], "C2.2": ["C2.3"] });
    expect(c.writingNotes).toEqual({ "C2.3": { note: "Shorter\nMore code", at: 2 } });
    expect(((await db.entities.get("card")) as { data: CardData }).data.concept).toBe("C2.3");
    expect(((await db.entities.get("other")) as { data: CardData }).data.concept).toBe("C3");
    // Two records join into one: both kept, but being satisfied was about something else.
    const joined = (await getStudy(course, "C2.3"))!.data;
    expect(joined.questions.map((q) => q.text)).toEqual(["Where is it saved?"]);
    expect(joined.gaps.map((g) => g.text)).toEqual(["Mixes up the paths"]);
    expect(joined.satisfied).toBeUndefined();
    expect(await getStudy(course, "C2.1")).toBeNull();
  });

  it("marks the week's own files to be read again, and nothing else", async () => {
    await approveWeekTopics(course, propose());
    expect(await source("deck")).toMatchObject({ state: "changed", processed: { stale: true } });
    expect(await source("next")).toMatchObject({ state: "processed", processed: { fingerprint: "fp-next" } });
    expect((await source("next")).processed?.stale).toBeUndefined();
    // A textbook joins every week it covers by itself: it is no one week's file.
    expect((await weekFiles(await folder(), 1)).map((s) => s.id)).toEqual(["deck"]);
    expect((await source("book")).processed?.stale).toBeUndefined();
  });

  it("follows topics through a second change, and keeps the weeks the AI gave files", async () => {
    const f = await folder();
    writeValue(courseKeys(course).sourcePlan, { ...defaultPlan, matches: { syllabus: syllabusKey(f.data.course!), files: { deck: { id: "deck", fingerprint: "fp-deck", week: 1, topic: "C2.1" } } } });
    await approveWeekTopics(course, propose());
    const now = (await folder()).data.course!;
    const plan = JSON.parse(localStorage.getItem(courseKeys(course).sourcePlan)!);
    expect(plan.matches.syllabus).toBe(syllabusKey(now));
    expect(plan.matches.files.deck.topic).toBe("C2.3");
    const again = applyWeekTopics({ topics: [{ label: "Everything", group: "C1", from: ["C1.2", "C1.3", "C2.3"] }] }, now.concepts!,
      weekScope(now.concepts!, 1, (id) => (id === "C3" ? 2 : 1), new Set()), 1, Object.keys(now.retired!));
    await approveWeekTopics(course, { weeks: [], ...again });
    const last = (await folder()).data.course!;
    const [only] = again.reorganised.topics;
    expect(last.concepts!.some((x) => x.id === only.id)).toBe(true);
    // What was read under the first topics still finds its place.
    expect(last.retired!["C2.1"]).toEqual([only.id]);
  });

  it("refuses when topics were approved while it waited", async () => {
    const waiting = propose();
    const f = await folder();
    await putEntities([{ ...f, data: { ...f.data, course: { ...f.data.course!, concepts: [...TREE, { id: "C4", label: "New" }] } } }]);
    await expect(approveWeekTopics(course, waiting)).rejects.toThrow(/changed since/);
    expect((await source("deck")).state).toBe("processed");
  });
});

it("keeps how you're assessed with the course, and forgets it when it's emptied", async () => {
  await saveAssessment(course, "Finals on paper");
  expect((await folder()).data.course!.assessment).toBe("Finals on paper");
  await saveAssessment(course, "");
  expect((await folder()).data.course).not.toHaveProperty("assessment");
});
