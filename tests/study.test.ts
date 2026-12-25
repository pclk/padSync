// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/lib/db";
import { createFolder, createNotebook, liveSections, putEntities } from "@/lib/store";
import {
  applyUpdate, collectRecords, courseStudy, dialogueMastery, getStudy, markReopened, mergeUpdate, noteTurn, officeHours,
  parseUpdate, phaseOf, recordQuiet, setSatisfied, studyContext, studyForCards, emptyStudy, QUIET_MS,
} from "@/lib/study";
import { studyFile } from "@/lib/study-file";
import { adoptedTurn } from "@/lib/chat-handoff";
import { priorities } from "@/lib/priority";
import type { FolderEntity, NotebookEntity } from "@/lib/types";

vi.mock("@/lib/sync", () => ({ requestSync: vi.fn(), requestEditSync: vi.fn() }));

// The study record (src/lib/study.ts): what you said about each concept, read by the Mac after a
// conversation goes quiet, and given back to the AI with every turn.

const TREE = [{ id: "C5", label: "Relations", week: 5 }, { id: "C5.1", label: "Equivalence relations", parent: "C5" }];
const sec = (concept: string | null) => ({ blocks: [], template: "dots" as const, minHeight: 500, title: concept ?? "Mine", ...(concept ? { html: { body: `<p>${concept} page</p>`, css: "", concept } } : {}) });

let course: string;
let reference: string;
let overview: string;

beforeEach(async () => {
  await db.entities.clear();
  await db.events.clear();
  localStorage.clear();
  course = await createFolder("CS1231S");
  const f = (await db.entities.get(course)) as FolderEntity;
  await putEntities([{ ...f, data: { ...f.data, course: { code: "CS1231S", concepts: TREE } } }]);
  // A notebook one folder down still belongs to the course.
  const sub = await createFolder("Week 5", course);
  reference = await createNotebook("Week 5 Reference", [sec("C5.1"), sec(null), sec("review-w05")], undefined, undefined, undefined, sub);
  overview = await createNotebook("Week 5 Overview", [sec("C5.1")], undefined, undefined, undefined, sub);
  for (const [id, doc] of [[reference, "cs1231s/w05/reference"], [overview, "cs1231s/w05/overview"]]) {
    const nb = (await db.entities.get(id)) as NotebookEntity;
    await putEntities([{ ...nb, data: { ...nb.data, doc } }]);
  }
});

const sections = async (nb: string) => liveSections(nb);

describe("phases and context", () => {
  it("knows the phase from the page: Overview surveys, Reference recites, its last section reviews", async () => {
    const ref = (await db.entities.get(reference)) as NotebookEntity;
    const ov = (await db.entities.get(overview)) as NotebookEntity;
    const [c51, mine, review] = await sections(reference);
    expect(phaseOf(ref, c51)).toBe("recite");
    expect(phaseOf(ref, mine)).toBeNull();
    expect(phaseOf(ref, review)).toBe("review");
    expect(phaseOf(ov, (await sections(overview))[0])).toBe("survey");
  });

  it("sends the phase's way of talking and the record with a turn about a concept", async () => {
    const [c51, mine] = await sections(reference);
    await applyUpdate(course, "C5.1", "recite", { gaps: [{ text: "thinks symmetric means reflexive", misconception: true }], summary: "Knows the three properties by name." }, [], 1);
    const f = await studyContext(reference, c51.id);
    expect(f?.path).toBe("study.md");
    expect(f?.text).toContain("Studying C5.1 Equivalence relations: Read & Recite");
    expect(f?.text).toContain("## Concept Context");
    expect(f?.text).toContain("in their own words");
    expect(f?.text).toContain("Misconception: thinks symmetric means reflexive");
    expect(f?.text).toContain("Knows the three properties by name.");
    expect(await studyContext(reference, mine.id)).toBeNull();
  });

  it("builds the same study.md from rows in hand, as the iPad app does", async () => {
    const [c51, mine] = await sections(reference);
    await applyUpdate(course, "C5.1", "recite", { gaps: [{ text: "thinks symmetric means reflexive" }] }, [], 1);
    const nb = (await db.entities.get(reference)) as NotebookEntity;
    const folder = (await db.entities.get(course)) as FolderEntity;
    const record = (await getStudy(course, "C5.1"))!.data;
    // Only plain data crosses into the app's renderer.
    const plain = JSON.parse(JSON.stringify({ nb: { data: nb.data }, c51: { data: c51.data }, folder: { data: folder.data }, record }));
    const studies = (await courseStudy(course)).map((r) => r.data);
    expect(studyFile(plain.nb, plain.c51, plain.folder, plain.record, { studies, recall: {} })).toEqual(await studyContext(reference, c51.id));
    expect(studyFile(plain.nb, plain.c51, plain.folder, null)?.text).toContain("Read & Recite");
    expect(studyFile(plain.nb, { data: mine.data }, plain.folder, null)).toBeNull();
  });

  it("takes a turn the iPad app pinged about, not one from before the ping", () => {
    const at = Date.parse("2026-12-03T10:00:00Z");
    expect(adoptedTurn({ createdAt: "2026-12-03T10:00:02Z" }, [{ at }])).toBe(true);
    // The iPad's clock may run a little ahead of the server's.
    expect(adoptedTurn({ createdAt: "2026-12-03T09:59:30Z" }, [{ at }])).toBe(true);
    expect(adoptedTurn({ createdAt: "2026-12-03T09:50:00Z" }, [{ at }])).toBe(false);
    expect(adoptedTurn({ createdAt: "2026-12-03T10:00:02Z" }, [])).toBe(false);
  });
});

describe("recording", () => {
  it("merges what changed, closes what was answered, and never applies a reading twice", () => {
    let d = mergeUpdate(emptyStudy("C5.1"), { questions: ["Why does symmetry not imply reflexivity?"], gaps: [{ text: "Can't define a partition" }] }, "survey", [{ jobId: "j1", threadId: "t", notebookId: "n", sectionId: "s", at: 5 }], 10);
    expect(d.questions).toEqual([{ id: "q1", text: "Why does symmetry not imply reflexivity?", at: 10, phase: "survey" }]);
    // The Survey never decides satisfaction.
    d = mergeUpdate(d, { satisfied: true }, "survey", [{ jobId: "j2", threadId: "t", notebookId: "n", sectionId: "s", at: 6 }], 11);
    expect(d.satisfied).toBeUndefined();
    d = mergeUpdate(d, { answered: ["q1"], resolved: ["g1"], questions: ["why does symmetry NOT imply reflexivity"], satisfied: false, summary: "Gets it now." }, "recite", [{ jobId: "j3", threadId: "t", notebookId: "n", sectionId: "s", at: 7 }], 12);
    expect(d.questions).toHaveLength(1);
    expect(d.questions[0].closedAt).toBe(12);
    expect(d.gaps[0].closedAt).toBe(12);
    expect(d.satisfied).toEqual({ ai: false, aiAt: 12 });
    expect(d.conversations).toEqual([expect.objectContaining({ threadId: "t", turns: 2, phase: "survey" }), expect.objectContaining({ threadId: "t", turns: 1, phase: "recite" })]);
    expect(mergeUpdate(d, { questions: ["Another"] }, "recite", [{ jobId: "j3", threadId: "t", notebookId: "n", sectionId: "s", at: 7 }], 13)).toEqual(d);
  });

  it("reads only what the AI was asked for, whatever else it wrote", () => {
    expect(parseUpdate('```json\n{"questions": ["Q?", 3], "gaps": ["plain", {"text": "mis", "misconception": true}], "satisfied": "yes", "summary": "  S  ", "links": ["C2.3 Properties of relations", "junk"]}\n```')).toEqual({
      questions: ["Q?"], answered: [], gaps: [{ text: "plain" }, { text: "mis", misconception: true }], resolved: [], recurred: [], satisfied: null, interpretation: null, summary: "S", links: ["C2.3"],
    });
  });

  it("sends a concept's conversation once it's quiet, and applies the Mac's reading", async () => {
    const [c51, mine] = await sections(reference);
    const t0 = 1_000_000;
    noteTurn({ jobId: "a", threadId: "t1", notebookId: reference, sectionId: c51.id, question: "So it's reflexive, symmetric and transitive?", output: "Why those three?", at: t0 });
    noteTurn({ jobId: "a", threadId: "t1", notebookId: reference, sectionId: c51.id, question: "dup", output: "dup", at: t0 });
    noteTurn({ jobId: "b", threadId: "t1", notebookId: reference, sectionId: mine.id, question: "Not a concept", output: "ok", at: t0 });
    const send = vi.fn(async () => {});
    expect(await recordQuiet(t0 + 1000, false, send)).toBe(0);
    expect(await recordQuiet(t0 + QUIET_MS, false, send)).toBe(1);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: course }), expect.objectContaining({ id: c51.id }), "recite", [expect.objectContaining({ jobId: "a" })]);
    expect(await recordQuiet(t0 + 2 * QUIET_MS, true, send)).toBe(0);

    // The Mac's reading comes back as out/study.json.
    localStorage.setItem("padsync.study.jobs", JSON.stringify([{ id: "job1", courseId: course, concept: "C5.1", phase: "recite", turns: [{ jobId: "a", threadId: "t1", notebookId: reference, sectionId: c51.id, at: t0 }], at: Date.now() }]));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ job: { status: "done", resultFiles: [{ path: "study.json", text: JSON.stringify({ gaps: ["Can't say why transitivity matters"], satisfied: false }) }] } })));
    await collectRecords();
    vi.unstubAllGlobals();
    const row = await getStudy(course, "C5.1");
    expect(row?.data.gaps.map((g) => g.text)).toEqual(["Can't say why transitivity matters"]);
    expect(localStorage.getItem("padsync.study.jobs")).toBe("[]");
  });
});

// PS-021: a turn noted while an earlier batch is sending is kept, and nothing is sent twice.
describe("recording while turns arrive", () => {
  const pendingIds = () => (JSON.parse(localStorage.getItem("padsync.study.pending") ?? "[]") as { jobId: string }[]).map((t) => t.jobId);
  const deferred = () => {
    let resolve!: () => void, reject!: (e: Error) => void;
    const promise = new Promise<void>((a, b) => ((resolve = a), (reject = b)));
    return { promise, resolve, reject };
  };
  const turn = (jobId: string, sectionId: string, at: number) => ({ jobId, threadId: "t1", notebookId: reference, sectionId, question: `Q ${jobId}`, output: `A ${jobId}`, at });

  it("keeps a turn noted mid-send and sends it once, later", async () => {
    const [c51] = await sections(reference);
    const t0 = 2_000_000;
    noteTurn(turn("one", c51.id, t0));
    const gate = deferred();
    const send = vi.fn(async () => gate.promise);
    const first = recordQuiet(t0 + QUIET_MS, false, send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    noteTurn(turn("two", c51.id, t0 + QUIET_MS + 1));
    gate.resolve();
    expect(await first).toBe(1);
    expect(pendingIds()).toEqual(["two"]);
    const later = vi.fn(async () => {});
    expect(await recordQuiet(t0 + 3 * QUIET_MS, false, later)).toBe(1);
    expect(later).toHaveBeenCalledTimes(1);
    expect((later.mock.calls[0] as unknown[])[3]).toEqual([expect.objectContaining({ jobId: "two" })]);
    expect(pendingIds()).toEqual([]);
  });

  it("keeps a group whose send failed, and the turn noted meanwhile", async () => {
    const [c51] = await sections(reference);
    const t0 = 3_000_000;
    noteTurn(turn("x", c51.id, t0));
    const gate = deferred();
    const send = vi.fn(async () => gate.promise);
    const run = recordQuiet(t0 + QUIET_MS, false, send);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    noteTurn(turn("y", c51.id, t0 + QUIET_MS));
    gate.reject(new Error("offline"));
    expect(await run).toBe(0);
    expect(pendingIds()).toEqual(["x", "y"]);
  });

  it("sends each group once when two runs overlap", async () => {
    const [c51] = await sections(reference);
    const t0 = 4_000_000;
    noteTurn(turn("p", c51.id, t0));
    const send = vi.fn(async () => new Promise<void>((r) => setTimeout(r, 20)));
    const [a, b] = await Promise.all([recordQuiet(t0 + QUIET_MS, false, send), recordQuiet(t0 + QUIET_MS, true, send)]);
    expect(a + b).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("what the record feeds", () => {
  it("mastery, priority, office hours, cards and the catch-up after new material", async () => {
    expect(dialogueMastery(undefined)).toBeNull();
    await applyUpdate(course, "C5.1", "recite", { gaps: [{ text: "No example", misconception: false }], questions: ["What's an equivalence class?"], satisfied: true }, [{ jobId: "x", threadId: "t", notebookId: reference, sectionId: "s", at: 1 }]);
    await setSatisfied(course, "C5.1", true);
    const [row] = await courseStudy(course);
    expect(dialogueMastery(row.data)).toBeCloseTo(0.75);

    const f = (await db.entities.get(course)) as FolderEntity;
    const list = await priorities(f.data.course!, [], new Map(), Date.now(), [row]);
    expect(list.find((p) => p.id === "C5.1")).toMatchObject({ open: 2, cards: 0 });
    expect(list.find((p) => p.id === "C5.1")!.mastery).toBeCloseTo(0.75);

    expect(officeHours([row], f)).toContain("## C5.1 Equivalence relations (week 5)\n- Question: What's an equivalence class?\n- Not sure: No example");
    expect(studyForCards([row], f)).toContain("- Gap: No example");

    await markReopened(course, ["C5.1", "C5"], "L10 notes.pdf");
    expect((await getStudy(course, "C5.1"))?.data.reopened?.what).toBe("L10 notes.pdf");
    expect(await getStudy(course, "C5")).toBeNull();
    await applyUpdate(course, "C5.1", "recite", {}, [{ jobId: "y", threadId: "t", notebookId: reference, sectionId: "s", at: 2 }]);
    expect((await getStudy(course, "C5.1"))?.data.reopened).toBeUndefined();
  });
});

